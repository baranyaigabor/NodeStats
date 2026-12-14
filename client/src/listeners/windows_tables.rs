//! The Windows reader of the listener inventory.
//!
//! `GetExtendedTcpTable` with the listener class and `GetExtendedUdpTable` return the bound sockets
//! together with the owning PID, so no process needs to be opened to find an owner. The raw tables
//! are decoded by pure functions over bytes, which keeps the layout testable on any platform. The
//! process start time is a creation FILETIME, which converts to the wall clock, so a process that
//! started after the tables were read cannot be a reused PID of a listed socket.

#[cfg(windows)]
use super::Unavailable;
use super::{Collected, Family, Listener, Owner, PartialReason, Protocol};
#[cfg(windows)]
use crate::{section_wire::SourceStatus, tasks};
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
};
#[cfg(windows)]
use std::{
    ffi::c_void,
    time::{SystemTime, UNIX_EPOCH},
};
#[cfg(windows)]
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{ERROR_INSUFFICIENT_BUFFER, NO_ERROR},
    NetworkManagement::IpHelper::{
        GetExtendedTcpTable, GetExtendedUdpTable, TCP_TABLE_OWNER_PID_LISTENER, UDP_TABLE_OWNER_PID,
    },
};

const WORD: usize = 4;
const IPV4_BYTES: usize = 4;
const IPV6_BYTES: usize = 16;
const TCP4_ROW_BYTES: usize = 6 * WORD;
const TCP6_ROW_BYTES: usize = IPV6_BYTES + 2 * WORD + IPV6_BYTES + 2 * WORD + 2 * WORD;
const UDP4_ROW_BYTES: usize = 3 * WORD;
const UDP6_ROW_BYTES: usize = IPV6_BYTES + 3 * WORD;
const FILETIME_TICKS_PER_MICRO: u64 = 10;
const FILETIME_UNIX_EPOCH_MICROS: u64 = 11_644_473_600_000_000;
#[cfg(windows)]
const AF_INET: u32 = 2;
#[cfg(windows)]
const AF_INET6: u32 = 23;
#[cfg(windows)]
const MAX_TABLE_ATTEMPTS: usize = 5;
#[cfg(windows)]
const MAX_TABLE_BYTES: u32 = 16 * 1024 * 1024;

/// A socket row with its owning PID.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Row {
    pub listener: Listener,
    pub pid: u32,
}

/// The row layout of one owner table.
#[derive(Clone, Copy)]
pub(super) struct Layout {
    pub protocol: Protocol,
    pub family: Family,
}

fn word(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_ne_bytes(
        bytes.get(at..at + WORD)?.try_into().ok()?,
    ))
}

fn port(bytes: &[u8], at: usize) -> Option<u16> {
    let raw = bytes.get(at..at + 2)?;
    Some(u16::from_be_bytes([raw[0], raw[1]]))
}

fn ipv4(bytes: &[u8], at: usize) -> Option<IpAddr> {
    let octets: [u8; IPV4_BYTES] = bytes.get(at..at + IPV4_BYTES)?.try_into().ok()?;
    Some(IpAddr::V4(Ipv4Addr::from(octets)))
}

fn ipv6(bytes: &[u8], at: usize) -> Option<IpAddr> {
    let octets: [u8; IPV6_BYTES] = bytes.get(at..at + IPV6_BYTES)?.try_into().ok()?;
    Some(IpAddr::V6(Ipv6Addr::from(octets)))
}

fn row(layout: Layout, bytes: &[u8]) -> Option<Row> {
    let (address, port, pid) = match (layout.protocol, layout.family) {
        (Protocol::Tcp, Family::Ipv4) => (
            ipv4(bytes, WORD)?,
            port(bytes, 2 * WORD)?,
            word(bytes, 5 * WORD)?,
        ),
        (Protocol::Tcp, Family::Ipv6) => (
            ipv6(bytes, 0)?,
            port(bytes, IPV6_BYTES + WORD)?,
            word(bytes, TCP6_ROW_BYTES - WORD)?,
        ),
        (Protocol::Udp, Family::Ipv4) => {
            (ipv4(bytes, 0)?, port(bytes, WORD)?, word(bytes, 2 * WORD)?)
        }
        (Protocol::Udp, Family::Ipv6) => (
            ipv6(bytes, 0)?,
            port(bytes, IPV6_BYTES + WORD)?,
            word(bytes, IPV6_BYTES + 2 * WORD)?,
        ),
    };
    (port != 0).then_some(Row {
        listener: Listener::new(layout.protocol, address, port),
        pid,
    })
}

const fn row_bytes(layout: Layout) -> usize {
    match (layout.protocol, layout.family) {
        (Protocol::Tcp, Family::Ipv4) => TCP4_ROW_BYTES,
        (Protocol::Tcp, Family::Ipv6) => TCP6_ROW_BYTES,
        (Protocol::Udp, Family::Ipv4) => UDP4_ROW_BYTES,
        (Protocol::Udp, Family::Ipv6) => UDP6_ROW_BYTES,
    }
}

/// Decodes an owner table: a row count followed by that many fixed size rows. A count that does
/// not fit the buffer is cut to the rows that do.
pub(super) fn parse_table(bytes: &[u8], layout: Layout) -> Vec<Row> {
    let Some(count) = word(bytes, 0) else {
        return Vec::new();
    };
    let size = row_bytes(layout);
    bytes
        .get(WORD..)
        .unwrap_or_default()
        .chunks_exact(size)
        .take(count as usize)
        .filter_map(|chunk| row(layout, chunk))
        .collect()
}

/// Converts a process creation FILETIME to microseconds since the Unix epoch.
pub(super) fn filetime_to_unix_micros(filetime: u64) -> u64 {
    (filetime / FILETIME_TICKS_PER_MICRO).saturating_sub(FILETIME_UNIX_EPOCH_MICROS)
}

/// Attributes owners to the rows.
///
/// `identity` returns the creation FILETIME of a process, or `None` when it cannot be read.
/// `name` returns its executable name. A process that cannot be read, or that started after the
/// tables were read at `snapshot_micros`, owns nothing, and an unreadable process marks the picture
/// partial.
pub(super) fn attribute(
    rows: Vec<Row>,
    snapshot_micros: u64,
    identity: &dyn Fn(u32) -> Option<u64>,
    names: &HashMap<u32, String>,
) -> Collected {
    let mut collected = Collected::default();
    let mut started: HashMap<u32, Option<u64>> = HashMap::new();
    for row in rows {
        let mut listener = row.listener;
        let identity = *started.entry(row.pid).or_insert_with(|| identity(row.pid));
        match identity {
            Some(filetime) if filetime_to_unix_micros(filetime) <= snapshot_micros => {
                let name = names.get(&row.pid).map_or("", String::as_str);
                listener.owners = vec![Owner::new(row.pid, filetime, name)];
            }
            Some(_) => {}
            None => {
                collected.reasons.insert(PartialReason::Permission);
            }
        }
        collected.listeners.push(listener);
    }
    collected
}

#[cfg(windows)]
fn read_table(layout: Layout) -> Result<Vec<u8>, Unavailable> {
    let mut size = 0u32;
    for _ in 0..MAX_TABLE_ATTEMPTS {
        let mut buffer = vec![0u32; (size as usize).div_ceil(WORD)];
        let status = unsafe { call(layout, buffer.as_mut_ptr().cast(), &mut size) };
        match status {
            NO_ERROR => {
                return Ok(buffer.iter().flat_map(|word| word.to_ne_bytes()).collect());
            }
            ERROR_INSUFFICIENT_BUFFER if size <= MAX_TABLE_BYTES => {}
            _ => return Err(Unavailable(SourceStatus::Unknown)),
        }
    }
    Err(Unavailable(SourceStatus::Unknown))
}

#[cfg(windows)]
unsafe fn call(layout: Layout, buffer: *mut c_void, size: &mut u32) -> u32 {
    let family = match layout.family {
        Family::Ipv4 => AF_INET,
        Family::Ipv6 => AF_INET6,
    };
    match layout.protocol {
        Protocol::Tcp => unsafe {
            GetExtendedTcpTable(buffer, size, 0, family, TCP_TABLE_OWNER_PID_LISTENER, 0)
        },
        Protocol::Udp => unsafe {
            GetExtendedUdpTable(buffer, size, 0, family, UDP_TABLE_OWNER_PID, 0)
        },
    }
}

#[cfg(windows)]
fn process_names(rows: &[Row]) -> HashMap<u32, String> {
    let unique: std::collections::BTreeSet<u32> = rows.iter().map(|row| row.pid).collect();
    let pids: Vec<Pid> = unique.into_iter().map(Pid::from_u32).collect();
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&pids),
        false,
        ProcessRefreshKind::nothing(),
    );
    system
        .processes()
        .iter()
        .map(|(pid, process)| (pid.as_u32(), process.name().to_string_lossy().into_owned()))
        .collect()
}

/// Reads the four owner tables and attributes owners with the Task Manager's process identity.
#[cfg(windows)]
pub(super) fn collect_system() -> Result<Collected, Unavailable> {
    const LAYOUTS: [Layout; 4] = [
        Layout {
            protocol: Protocol::Tcp,
            family: Family::Ipv4,
        },
        Layout {
            protocol: Protocol::Tcp,
            family: Family::Ipv6,
        },
        Layout {
            protocol: Protocol::Udp,
            family: Family::Ipv4,
        },
        Layout {
            protocol: Protocol::Udp,
            family: Family::Ipv6,
        },
    ];
    let snapshot_micros = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| u64::try_from(elapsed.as_micros()).ok())
        .unwrap_or(u64::MAX);
    let mut rows = Vec::new();
    for layout in LAYOUTS {
        rows.extend(parse_table(&read_table(layout)?, layout));
    }
    let names = process_names(&rows);
    Ok(attribute(
        rows,
        snapshot_micros,
        &tasks::process_identity,
        &names,
    ))
}

#[cfg(test)]
mod tests;
