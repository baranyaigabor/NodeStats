//! The Linux reader of the listener inventory.
//!
//! The kernel socket tables in `/proc/net` give the listening sockets with their inode. The owners
//! come from the inode to PID map built out of `/proc/<pid>/fd`. A process is read between two
//! identity checks, so when the PID was reused while its descriptors were being read, nothing is
//! attributed to it. A process whose descriptors cannot be read, and a process of another network
//! namespace, are noted as reasons for a partial picture instead of being skipped silently.

use super::{Collected, Family, Listener, Owner, PartialReason, Protocol, Unavailable};
use crate::section_wire::SourceStatus;
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{self, Read},
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    path::Path,
    time::{Duration, Instant},
};

const TCP_LISTEN_STATE: &str = "0A";
const UDP_BOUND_STATE: &str = "07";
const UNCONNECTED_REMOTE_PORT: u16 = 0;
const SOCKET_LINK_PREFIX: &str = "socket:[";
const MAX_TABLE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_FDS_PER_PROCESS: usize = 1 << 17;
const SCAN_BUDGET: Duration = Duration::from_secs(10);
const INODE_COLUMN: usize = 9;
const STATE_COLUMN: usize = 3;
const LOCAL_COLUMN: usize = 1;
const REMOTE_COLUMN: usize = 2;
const IPV4_HEX_CHARS: usize = 8;
const IPV6_HEX_CHARS: usize = 32;

/// A socket row of a kernel table.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Row {
    pub listener: Listener,
    pub inode: u64,
}

/// The tables read, with the transport and family each one holds.
const TABLES: [(&str, Protocol, Family); 4] = [
    ("net/tcp", Protocol::Tcp, Family::Ipv4),
    ("net/tcp6", Protocol::Tcp, Family::Ipv6),
    ("net/udp", Protocol::Udp, Family::Ipv4),
    ("net/udp6", Protocol::Udp, Family::Ipv6),
];

/// Reads the tables and the process directories under `root`. `identity` returns the start
/// identity of a process, or `None` when it is gone.
pub(super) fn collect(
    root: &Path,
    identity: &dyn Fn(u32) -> Option<u64>,
) -> Result<Collected, Unavailable> {
    let rows = read_tables(root)?;
    let wanted: HashSet<u64> = rows.iter().map(|row| row.inode).collect();
    let scan = scan_owners(root, &wanted, identity);
    let mut collected = Collected::default();
    for row in rows {
        let mut listener = row.listener;
        if let Some(owners) = scan.owners.get(&row.inode) {
            listener.owners = owners.clone();
        }
        collected.listeners.push(listener);
    }
    if scan.denied {
        collected.reasons.insert(PartialReason::Permission);
    }
    collected.uninspectable = Some(scan.denied_processes);
    if scan.other_namespace {
        collected.reasons.insert(PartialReason::OtherNamespace);
    }
    if scan.exhausted {
        collected.reasons.insert(PartialReason::Truncated);
    }
    Ok(collected)
}

fn read_tables(root: &Path) -> Result<Vec<Row>, Unavailable> {
    let mut rows = Vec::new();
    for (file, protocol, family) in TABLES {
        match read_bounded(&root.join(file)) {
            Ok(text) => rows.extend(parse_table(&text, protocol, family)),
            Err(error) if file == TABLES[0].0 => return Err(unavailable(&error)),
            Err(_) => {}
        }
    }
    Ok(rows)
}

fn unavailable(error: &io::Error) -> Unavailable {
    Unavailable(match error.kind() {
        io::ErrorKind::PermissionDenied => SourceStatus::Denied,
        io::ErrorKind::NotFound => SourceStatus::Unsupported,
        _ => SourceStatus::Unknown,
    })
}

fn read_bounded(path: &Path) -> io::Result<String> {
    let mut text = String::new();
    fs::File::open(path)?
        .take(MAX_TABLE_BYTES)
        .read_to_string(&mut text)?;
    Ok(text)
}

/// Parses one `/proc/net/{tcp,tcp6,udp,udp6}` table into its listening sockets.
///
/// A TCP socket listens in state `0A`. A UDP socket counts when it is bound and not connected.
/// Malformed rows are skipped, so one odd line never hides the rest.
pub(super) fn parse_table(text: &str, protocol: Protocol, family: Family) -> Vec<Row> {
    text.lines()
        .skip(1)
        .filter_map(|line| parse_row(line, protocol, family))
        .collect()
}

fn parse_row(line: &str, protocol: Protocol, family: Family) -> Option<Row> {
    let columns: Vec<&str> = line.split_ascii_whitespace().collect();
    let state = *columns.get(STATE_COLUMN)?;
    let (address, port) = parse_endpoint(columns.get(LOCAL_COLUMN)?, family)?;
    let (remote_address, remote_port) = parse_endpoint(columns.get(REMOTE_COLUMN)?, family)?;
    let accepts = match protocol {
        Protocol::Tcp => state == TCP_LISTEN_STATE,
        Protocol::Udp => {
            state == UDP_BOUND_STATE
                && remote_port == UNCONNECTED_REMOTE_PORT
                && remote_address.is_unspecified()
        }
    };
    if !accepts || port == 0 {
        return None;
    }
    let inode = columns.get(INODE_COLUMN)?.parse().ok()?;
    Some(Row {
        listener: Listener::new(protocol, address, port),
        inode,
    })
}

fn parse_endpoint(text: &str, family: Family) -> Option<(IpAddr, u16)> {
    let (address, port) = text.split_once(':')?;
    let port = u16::from_str_radix(port, 16).ok()?;
    let address = match family {
        Family::Ipv4 => IpAddr::V4(parse_ipv4(address)?),
        Family::Ipv6 => IpAddr::V6(parse_ipv6(address)?),
    };
    Some((address, port))
}

fn parse_ipv4(hex: &str) -> Option<Ipv4Addr> {
    (hex.len() == IPV4_HEX_CHARS).then_some(())?;
    Some(Ipv4Addr::from(
        u32::from_str_radix(hex, 16).ok()?.to_ne_bytes(),
    ))
}

fn parse_ipv6(hex: &str) -> Option<Ipv6Addr> {
    (hex.len() == IPV6_HEX_CHARS && hex.is_ascii()).then_some(())?;
    let mut words = [[0u8; 4]; 4];
    for (index, word) in words.iter_mut().enumerate() {
        let part = u32::from_str_radix(&hex[index * 8..index * 8 + 8], 16).ok()?;
        *word = part.to_ne_bytes();
    }
    Some(Ipv6Addr::from(<[u8; 16]>::try_from(words.concat()).ok()?))
}

#[derive(Default)]
struct Scan {
    owners: HashMap<u64, Vec<Owner>>,
    denied: bool,
    denied_processes: u32,
    other_namespace: bool,
    exhausted: bool,
}

enum ProcessRead {
    Sockets(Vec<u64>),
    Denied,
    Gone,
    Oversized,
}

fn scan_owners(root: &Path, wanted: &HashSet<u64>, identity: &dyn Fn(u32) -> Option<u64>) -> Scan {
    let mut scan = Scan::default();
    let Ok(entries) = fs::read_dir(root) else {
        scan.denied = true;
        return scan;
    };
    let own_namespace = fs::read_link(root.join("self/ns/net")).ok();
    let started = Instant::now();
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse().ok())
        else {
            continue;
        };
        if started.elapsed() > SCAN_BUDGET {
            scan.exhausted = true;
            break;
        }
        scan_process(
            root,
            pid,
            wanted,
            identity,
            own_namespace.as_deref(),
            &mut scan,
        );
    }
    scan
}

fn scan_process(
    root: &Path,
    pid: u32,
    wanted: &HashSet<u64>,
    identity: &dyn Fn(u32) -> Option<u64>,
    own_namespace: Option<&Path>,
    scan: &mut Scan,
) {
    let Some(before) = identity(pid) else {
        return;
    };
    let inodes = match read_process_sockets(root, pid, wanted) {
        ProcessRead::Sockets(inodes) => inodes,
        ProcessRead::Denied => {
            scan.denied = true;
            scan.denied_processes = scan.denied_processes.saturating_add(1);
            return;
        }
        ProcessRead::Oversized => {
            scan.exhausted = true;
            return;
        }
        ProcessRead::Gone => return,
    };
    if identity(pid) != Some(before) {
        return;
    }
    if let (Some(own), Ok(theirs)) = (
        own_namespace,
        fs::read_link(root.join(format!("{pid}/ns/net"))),
    ) && own != theirs
    {
        scan.other_namespace = true;
    }
    if inodes.is_empty() {
        return;
    }
    let name = process_name(root, pid);
    for inode in inodes {
        scan.owners
            .entry(inode)
            .or_default()
            .push(Owner::new(pid, before, &name));
    }
}

fn read_process_sockets(root: &Path, pid: u32, wanted: &HashSet<u64>) -> ProcessRead {
    let descriptors = match fs::read_dir(root.join(format!("{pid}/fd"))) {
        Ok(descriptors) => descriptors,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            return ProcessRead::Denied;
        }
        Err(_) => return ProcessRead::Gone,
    };
    let mut inodes = Vec::new();
    for (index, descriptor) in descriptors.flatten().enumerate() {
        if index >= MAX_FDS_PER_PROCESS {
            return ProcessRead::Oversized;
        }
        if let Some(inode) = socket_inode(&descriptor.path())
            && wanted.contains(&inode)
        {
            inodes.push(inode);
        }
    }
    ProcessRead::Sockets(inodes)
}

fn socket_inode(descriptor: &Path) -> Option<u64> {
    let target = fs::read_link(descriptor).ok()?;
    target
        .to_str()?
        .strip_prefix(SOCKET_LINK_PREFIX)?
        .strip_suffix(']')?
        .parse()
        .ok()
}

fn process_name(root: &Path, pid: u32) -> String {
    fs::read_to_string(root.join(format!("{pid}/comm"))).unwrap_or_default()
}

#[cfg(test)]
mod tests;
