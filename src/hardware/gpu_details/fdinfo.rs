//! Per process graphics memory on Linux from the DRM usage statistics in `/proc/<pid>/fdinfo`.
//!
//! The kernel documents the keys in `drm-usage-stats`. A process that opened a DRM device lists
//! its memory per open file, and several descriptors of one client carry the same
//! `drm-client-id`, which is counted once. The scan is bounded by process count, descriptor
//! count and time. A process of another account is not readable without privileges, and a
//! process that ends during the scan is skipped without being counted as refused.

use super::{
    model::{GpuProcess, Reading, UNKNOWN_ADAPTER},
    pci,
};
use crate::hardware::{SourceState, SourceStatus};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Read},
    path::Path,
    time::{Duration, Instant},
};

/// The directory with one entry per process.
#[cfg(target_os = "linux")]
pub(crate) const PROC_ROOT: &str = "/proc";
/// The name of this source in the `sources` lists of the section.
pub(crate) const SOURCE: &str = "fdinfo";

const MAX_FDINFO_BYTES: u64 = 8 * 1024;
const KEY_DRIVER: &str = "drm-driver";
const KEY_PDEV: &str = "drm-pdev";
const KEY_CLIENT: &str = "drm-client-id";
const DEDICATED_KEYS: [&str; 3] = ["drm-memory-vram", "drm-total-vram0", "drm-total-local0"];
const SHARED_KEYS: [&str; 3] = ["drm-memory-gtt", "drm-total-gtt", "drm-total-system0"];
const KIB: u64 = 1024;
const MIB: u64 = 1024 * KIB;
const GIB: u64 = 1024 * MIB;

/// What a scan may spend.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Limits {
    /// The most processes inspected.
    pub(crate) processes: usize,
    /// The most file descriptors inspected per process.
    pub(crate) descriptors: usize,
    /// The most processes reported.
    pub(crate) reported: usize,
    /// The longest the scan may run.
    pub(crate) budget: Duration,
}

impl Limits {
    /// The limits of a production scan.
    pub(crate) const STANDARD: Self = Self {
        processes: 8192,
        descriptors: 1024,
        reported: 256,
        budget: Duration::from_millis(250),
    };
}

/// The DRM statistics of one open file.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Entry {
    pub(crate) driver: Option<String>,
    pub(crate) pdev: Option<String>,
    pub(crate) client: Option<u64>,
    pub(crate) dedicated_bytes: Option<u64>,
    pub(crate) shared_bytes: Option<u64>,
}

/// Parses the text of one fdinfo file. `None` means the file is not a DRM file.
pub(crate) fn parse(text: &str) -> Option<Entry> {
    let mut entry = Entry::default();
    for line in text.lines() {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        match key {
            KEY_DRIVER => entry.driver = Some(value.to_owned()),
            KEY_PDEV => entry.pdev = pci::normalize(value),
            KEY_CLIENT => entry.client = value.parse().ok(),
            key if DEDICATED_KEYS.contains(&key) => add(&mut entry.dedicated_bytes, bytes(value)),
            key if SHARED_KEYS.contains(&key) => add(&mut entry.shared_bytes, bytes(value)),
            _ => {}
        }
    }
    entry.driver.is_some().then_some(entry)
}

fn add(total: &mut Option<u64>, amount: Option<u64>) {
    if let Some(amount) = amount {
        *total = Some(total.unwrap_or_default().saturating_add(amount));
    }
}

fn bytes(value: &str) -> Option<u64> {
    let mut parts = value.split_whitespace();
    let amount: u64 = parts.next()?.parse().ok()?;
    let unit = match parts.next() {
        None | Some("B") => 1,
        Some("KiB") => KIB,
        Some("MiB") => MIB,
        Some("GiB") => GIB,
        Some(_) => return None,
    };
    amount.checked_mul(unit)
}

#[derive(Default)]
struct Usage {
    clients: BTreeSet<u64>,
    dedicated_bytes: Option<u64>,
    shared_bytes: Option<u64>,
    reports_memory: bool,
}

#[derive(Default)]
struct Scan {
    usage: BTreeMap<(u32, String), Usage>,
    inspected: usize,
    refused: usize,
    cut_short: bool,
}

/// Scans the processes under `proc_root`.
pub(crate) fn scan(proc_root: &Path, limits: Limits) -> Reading {
    let entries = match fs::read_dir(proc_root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            return Reading::nothing(SourceState::denied("the process list is not readable"));
        }
        Err(_) => {
            return Reading::nothing(SourceState::unsupported("this system has no process list"));
        }
    };
    let started = Instant::now();
    let mut scan = Scan::default();
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        if scan.inspected >= limits.processes || started.elapsed() >= limits.budget {
            scan.cut_short = true;
            break;
        }
        scan.inspected += 1;
        inspect(
            &entry.path().join("fdinfo"),
            pid,
            limits.descriptors,
            &mut scan,
        );
    }
    finish(scan, limits.reported)
}

fn inspect(fdinfo_dir: &Path, pid: u32, descriptors: usize, scan: &mut Scan) {
    let files = match fs::read_dir(fdinfo_dir) {
        Ok(files) => files,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            scan.refused += 1;
            return;
        }
        Err(_) => return,
    };
    for file in files.flatten().take(descriptors) {
        let Some(entry) = read_entry(&file.path()) else {
            continue;
        };
        record(scan, pid, entry);
    }
}

fn read_entry(path: &Path) -> Option<Entry> {
    let mut text = String::new();
    fs::File::open(path)
        .ok()?
        .take(MAX_FDINFO_BYTES)
        .read_to_string(&mut text)
        .ok()?;
    parse(&text)
}

fn record(scan: &mut Scan, pid: u32, entry: Entry) {
    let adapter = entry
        .pdev
        .map_or_else(|| UNKNOWN_ADAPTER.to_owned(), |pdev| format!("pci:{pdev}"));
    let usage = scan.usage.entry((pid, adapter)).or_default();
    let reports_memory = entry.dedicated_bytes.is_some() || entry.shared_bytes.is_some();
    let counted = entry
        .client
        .is_none_or(|client| usage.clients.insert(client));
    if counted {
        add(&mut usage.dedicated_bytes, entry.dedicated_bytes);
        add(&mut usage.shared_bytes, entry.shared_bytes);
    }
    usage.reports_memory |= reports_memory;
}

fn finish(scan: Scan, reported: usize) -> Reading {
    let mut processes: Vec<GpuProcess> = scan
        .usage
        .into_iter()
        .map(|((pid, adapter), usage)| {
            let mut process = GpuProcess::new(pid, adapter, SOURCE);
            process.dedicated_bytes = usage.dedicated_bytes;
            process.shared_bytes = usage.shared_bytes;
            process.memory_status = if usage.reports_memory {
                SourceStatus::Ok
            } else {
                SourceStatus::Unsupported
            };
            process
        })
        .collect();
    processes.sort_by(|left, right| {
        right
            .weight()
            .cmp(&left.weight())
            .then(left.pid.cmp(&right.pid))
    });
    processes.truncate(reported);
    let state = state_of(scan.inspected, scan.refused, scan.cut_short);
    Reading {
        adapters: Vec::new(),
        processes,
        state,
    }
}

fn state_of(inspected: usize, refused: usize, cut_short: bool) -> SourceState {
    if inspected > 0 && refused == inspected {
        return SourceState::denied("no process is readable by this account");
    }
    let mut notes = Vec::new();
    if refused > 0 {
        notes.push(format!(
            "{refused} processes are not readable by this account"
        ));
    }
    if cut_short {
        notes.push(format!("the scan stopped after {inspected} processes"));
    }
    if notes.is_empty() {
        SourceState::ok()
    } else {
        SourceState::because(SourceStatus::Ok, notes.join("; "))
    }
}

#[cfg(test)]
mod tests;
