//! The Linux source: the established sockets of every workload, read from `/proc`.
//!
//! A workload has its own network namespace, and `/proc/<pid>/net/tcp` shows the namespace of the
//! process it belongs to. The owner of a process comes from its control group, which names the
//! Docker container (`docker-<id>.scope`, `/docker/<id>`) or the Pod (`pod<uid>`) without any
//! privilege, so one process per owner is enough. The namespace link itself needs the right to
//! trace the process, which is not needed here. A host network workload shares the namespace of the
//! machine, and its rows are dropped later because their addresses belong to no workload.

use super::{
    index::canonical,
    model::{
        Attribution, Connection, Method, Observed, Owner, Reading, Sockets, Source, Support, Wanted,
    },
};
use crate::engine_access::Access;
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const ESTABLISHED_STATE: &str = "01";
const LISTEN_STATE: &str = "0A";
const LOCAL_COLUMN: usize = 1;
const REMOTE_COLUMN: usize = 2;
const STATE_COLUMN: usize = 3;
const MAX_TABLE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_CGROUP_BYTES: u64 = 64 * 1024;
const MAX_PROCESSES: usize = 200_000;
const MAX_CONNECTIONS: usize = 100_000;
const SCAN_BUDGET: Duration = Duration::from_secs(10);
const DOCKER_SCOPE_PREFIX: &str = "docker-";
const DOCKER_PARENT: &str = "docker";
const SCOPE_SUFFIX: &str = ".scope";
const SLICE_SUFFIX: &str = ".slice";
const POD_MARKER: &str = "pod";
const CONTAINER_ID_CHARS: usize = 64;
const POD_UID_CHARS: usize = 36;
const UUID_DASHES: [usize; 4] = [8, 13, 18, 23];
const IPV4_HEX_CHARS: usize = 8;
const IPV6_HEX_CHARS: usize = 32;
const IPV4_BYTES: usize = 4;
const IPV6_BYTES: usize = 16;
const IPV6_WORDS: usize = 4;
const TABLES: [(&str, bool); 2] = [("net/tcp", false), ("net/tcp6", true)];

fn is_hex(text: &str) -> bool {
    text.chars().all(|character| character.is_ascii_hexdigit())
}

fn is_uuid(text: &str) -> bool {
    text.len() == POD_UID_CHARS
        && text.char_indices().all(|(position, character)| {
            if UUID_DASHES.contains(&position) {
                character == '-'
            } else {
                character.is_ascii_hexdigit()
            }
        })
}

fn pod_uid_in(segment: &str) -> Option<String> {
    let segment = segment.strip_suffix(SLICE_SUFFIX).unwrap_or(segment);
    segment.match_indices(POD_MARKER).find_map(|(position, _)| {
        let starts_a_word = position == 0 || segment[..position].ends_with('-');
        let uid = segment
            .get(position + POD_MARKER.len()..)?
            .get(..POD_UID_CHARS)?
            .replace('_', "-");
        (starts_a_word && is_uuid(&uid)).then_some(uid)
    })
}

fn container_id_in(segments: &[&str], position: usize) -> Option<String> {
    let segment = segments[position];
    let name = segment.strip_suffix(SCOPE_SUFFIX).unwrap_or(segment);
    let id = name.strip_prefix(DOCKER_SCOPE_PREFIX).or_else(|| {
        position
            .checked_sub(1)
            .is_some_and(|parent| segments[parent] == DOCKER_PARENT)
            .then_some(name)
    })?;
    (id.len() == CONTAINER_ID_CHARS && is_hex(id)).then(|| id.to_owned())
}

fn owner_of_path(path: &str) -> Option<Owner> {
    let segments: Vec<&str> = path.split('/').collect();
    segments
        .iter()
        .find_map(|segment| pod_uid_in(segment))
        .map(Owner::Pod)
        .or_else(|| {
            (0..segments.len())
                .find_map(|position| container_id_in(&segments, position))
                .map(Owner::Container)
        })
}

/// The Docker container or Pod a process belongs to, from the text of its `cgroup` file.
///
/// A Pod wins over a container, because the containers of a Pod share its namespace.
pub(super) fn parse_owner(cgroup: &str) -> Option<Owner> {
    cgroup
        .lines()
        .filter_map(|line| line.splitn(3, ':').nth(2))
        .find_map(owner_of_path)
}

fn parse_ipv4(hex: &str) -> Option<IpAddr> {
    if hex.len() != IPV4_HEX_CHARS {
        return None;
    }
    let word = u32::from_str_radix(hex, 16).ok()?;
    Some(IpAddr::V4(Ipv4Addr::from(word.to_ne_bytes())))
}

fn parse_ipv6(hex: &str) -> Option<IpAddr> {
    if hex.len() != IPV6_HEX_CHARS {
        return None;
    }
    let mut bytes = [0_u8; IPV6_BYTES];
    for word in 0..IPV6_WORDS {
        let digits = hex.get(word * IPV4_HEX_CHARS..(word + 1) * IPV4_HEX_CHARS)?;
        let start = word * IPV4_BYTES;
        bytes[start..start + IPV4_BYTES]
            .copy_from_slice(&u32::from_str_radix(digits, 16).ok()?.to_ne_bytes());
    }
    Some(IpAddr::V6(Ipv6Addr::from(bytes)))
}

fn parse_endpoint(text: &str, wide: bool) -> Option<SocketAddr> {
    let (address, port) = text.split_once(':')?;
    let address = if wide {
        parse_ipv6(address)?
    } else {
        parse_ipv4(address)?
    };
    Some(SocketAddr::new(
        canonical(address),
        u16::from_str_radix(port, 16).ok()?,
    ))
}

/// Adds the established and the listening sockets of one `/proc/<pid>/net/tcp{,6}` table.
///
/// Malformed rows are skipped, so one odd line never hides the rest. Returns whether the
/// connection limit stopped the read.
pub(super) fn parse_table(text: &str, wide: bool, sockets: &mut Sockets, limit: usize) -> bool {
    for line in text.lines().skip(1) {
        let columns: Vec<&str> = line.split_ascii_whitespace().collect();
        let (Some(local), Some(remote), Some(state)) = (
            columns.get(LOCAL_COLUMN),
            columns.get(REMOTE_COLUMN),
            columns.get(STATE_COLUMN),
        ) else {
            continue;
        };
        let (Some(local), Some(remote)) =
            (parse_endpoint(local, wide), parse_endpoint(remote, wide))
        else {
            continue;
        };
        match *state {
            LISTEN_STATE => {
                sockets.listening.insert(local.port());
            }
            ESTABLISHED_STATE => {
                if sockets.established.len() >= limit {
                    return true;
                }
                sockets.established.push(Connection { local, remote });
            }
            _ => {}
        }
    }
    false
}

fn read_limited(path: &Path, limit: u64) -> io::Result<String> {
    let mut text = String::new();
    fs::File::open(path)?
        .take(limit)
        .read_to_string(&mut text)?;
    Ok(text)
}

fn is_same_owner(left: &Owner, right: &Owner) -> bool {
    match (left, right) {
        (Owner::Container(left), Owner::Container(right)) => {
            left.starts_with(right.as_str()) || right.starts_with(left.as_str())
        }
        (Owner::Pod(left), Owner::Pod(right)) => left == right,
        (Owner::Container(_), Owner::Pod(_)) | (Owner::Pod(_), Owner::Container(_)) => false,
    }
}

#[derive(Default)]
struct Scan {
    owners: BTreeMap<Owner, u32>,
    denied: bool,
    truncated: bool,
}

impl Scan {
    fn pid_of(&self, owner: &Owner) -> Option<u32> {
        self.owners
            .range(owner.clone()..)
            .next()
            .filter(|(found, _)| is_same_owner(found, owner))
            .map(|(_, pid)| *pid)
    }
}

fn scan_owners(root: &Path) -> io::Result<Scan> {
    let entries = fs::read_dir(root)?;
    let started = Instant::now();
    let mut scan = Scan::default();
    for (seen, entry) in entries.flatten().enumerate() {
        if seen >= MAX_PROCESSES || started.elapsed() > SCAN_BUDGET {
            scan.truncated = true;
            break;
        }
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse().ok())
        else {
            continue;
        };
        match read_limited(&entry.path().join("cgroup"), MAX_CGROUP_BYTES) {
            Ok(text) => {
                if let Some(owner) = parse_owner(&text) {
                    scan.owners.entry(owner).or_insert(pid);
                }
            }
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => scan.denied = true,
            Err(_) => {}
        }
    }
    Ok(scan)
}

enum Failure {
    Gone,
    Denied,
}

struct TableRead {
    sockets: Sockets,
    truncated: bool,
}

fn read_sockets(root: &Path, pid: u32, budget: usize) -> Result<TableRead, Failure> {
    let mut sockets = Sockets::default();
    let mut truncated = false;
    for (table, wide) in TABLES {
        let path = root.join(pid.to_string()).join(table);
        let text = read_limited(&path, MAX_TABLE_BYTES).map_err(|error| match error.kind() {
            io::ErrorKind::PermissionDenied => Failure::Denied,
            _ => Failure::Gone,
        })?;
        truncated |= parse_table(&text, wide, &mut sockets, budget);
    }
    Ok(TableRead { sockets, truncated })
}

fn access_of(error: &io::Error) -> Access {
    match error.kind() {
        io::ErrorKind::PermissionDenied => Access::Denied,
        io::ErrorKind::NotFound => Access::Unsupported,
        _ => Access::Unknown,
    }
}

/// Reads the sockets of the workloads from a `/proc` tree.
pub(super) struct ProcSource {
    root: PathBuf,
}

impl ProcSource {
    /// A source over the `/proc` of this machine.
    pub(super) fn system() -> Self {
        Self::at("/proc")
    }

    /// A source over another tree with the layout of `/proc`.
    pub(super) fn at(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }
}

impl Source for ProcSource {
    fn support(&self) -> Support {
        Support {
            method: Method::ProcNetTcp,
            attribution: Attribution::Supported,
        }
    }

    fn read(&self, wanted: &[Wanted]) -> Result<Reading, Access> {
        let mut reading = Reading::default();
        if wanted.is_empty() {
            return Ok(reading);
        }
        let scan = scan_owners(&self.root).map_err(|error| access_of(&error))?;
        reading.truncated = scan.truncated;
        let mut denied = scan.denied;
        let mut budget = MAX_CONNECTIONS;
        for workload in wanted {
            let sockets = scan
                .pid_of(&workload.owner)
                .ok_or(Failure::Gone)
                .and_then(|pid| read_sockets(&self.root, pid, budget));
            match sockets {
                Ok(read) => {
                    budget = budget.saturating_sub(read.sockets.established.len());
                    reading.truncated |= read.truncated;
                    reading.workloads.push(Observed {
                        node: workload.node.clone(),
                        sockets: read.sockets,
                    });
                }
                Err(Failure::Gone) => reading.unobserved += 1,
                Err(Failure::Denied) => {
                    denied = true;
                    reading.unobserved += 1;
                }
            }
        }
        if denied && reading.workloads.is_empty() {
            return Err(Access::Denied);
        }
        Ok(reading)
    }
}
