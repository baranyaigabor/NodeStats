//! File descriptor usage of the system and of the busiest processes, against their limits.
//!
//! Linux reads the counters from `/proc` and macOS from `libproc` and `sysctl`. The parsers and the
//! process table scan stay compiled everywhere so the fixtures run on every development machine.

#![cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]

use super::{Reason, State, percent};
use serde::Serialize;
use std::{cmp::Ordering, fs, io::ErrorKind, path::Path, time::Instant};

#[cfg(target_os = "macos")]
pub(super) mod darwin;

/// The most processes a report lists.
pub(super) const TOP_PROCESSES: usize = 5;
const MAX_PROCESSES: usize = 32_768;
const MAX_DESCRIPTORS_COUNTED: usize = 10_000_000;
const UNLIMITED_FLOOR: u64 = 1 << 62;

/// A limit as the kernel states it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Limit {
    Finite(u64),
    Unlimited,
}

impl Limit {
    fn from_number(value: u64) -> Self {
        if value >= UNLIMITED_FLOOR {
            Self::Unlimited
        } else {
            Self::Finite(value)
        }
    }
}

/// The usage of one counter against its limit. A missing limit stays absent and never becomes zero.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Usage {
    used: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    limit: Option<u64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    unlimited: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    percent: Option<f64>,
}

impl Usage {
    pub(super) fn new(used: u64, limit: Option<Limit>) -> Self {
        let finite = match limit {
            Some(Limit::Finite(value)) if value > 0 => Some(value),
            _ => None,
        };
        Self {
            used,
            limit: finite,
            unlimited: limit == Some(Limit::Unlimited),
            percent: finite.map(|limit| percent(used, limit)),
        }
    }

    fn ranking(&self) -> f64 {
        self.percent.unwrap_or(-1.)
    }
}

/// One process of the report.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Process {
    pid: u32,
    name: String,
    #[serde(flatten)]
    usage: Usage,
}

/// The descriptor part of the section.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Descriptors {
    state: State,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<Reason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    system: Option<Usage>,
    processes: Vec<Process>,
    scanned: u32,
    unreadable: u32,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    truncated: bool,
}

impl Descriptors {
    /// The report of a platform whose descriptor counters are not read.
    #[cfg(any(not(any(target_os = "linux", target_os = "macos")), test))]
    pub(super) fn unsupported() -> Self {
        Self {
            state: State::Unsupported,
            reason: None,
            system: None,
            processes: Vec::new(),
            scanned: 0,
            unreadable: 0,
            truncated: false,
        }
    }
}

/// Parses `/proc/sys/fs/file-nr`: allocated handles, unused handles and the maximum.
pub(super) fn parse_file_nr(text: &str) -> Option<(u64, Option<Limit>)> {
    let mut fields = text.split_whitespace().map(|field| field.parse::<u64>());
    let allocated = fields.next()?.ok()?;
    let unused = fields.next()?.ok()?;
    let limit = fields.next().and_then(Result::ok).map(Limit::from_number);
    Some((allocated.saturating_sub(unused), limit))
}

/// Parses `/proc/sys/fs/file-max`.
pub(super) fn parse_file_max(text: &str) -> Option<Limit> {
    text.trim().parse().ok().map(Limit::from_number)
}

/// Parses the soft `Max open files` limit of `/proc/{pid}/limits`.
pub(super) fn parse_open_files_limit(text: &str) -> Option<Limit> {
    let line = text
        .lines()
        .find(|line| line.starts_with("Max open files"))?;
    let soft = line.split_whitespace().nth(3)?;
    if soft == "unlimited" {
        return Some(Limit::Unlimited);
    }
    soft.parse().ok().map(Limit::from_number)
}

fn system(proc_root: &Path) -> Option<Usage> {
    let (used, limit) = parse_file_nr(&fs::read_to_string(proc_root.join("sys/fs/file-nr")).ok()?)?;
    let limit = limit
        .or_else(|| parse_file_max(&fs::read_to_string(proc_root.join("sys/fs/file-max")).ok()?));
    Some(Usage::new(used, limit))
}

/// The outcome of counting the descriptors of one process.
pub(super) enum Counted {
    Open(u64),
    Vanished,
    Unreadable,
}

/// A source of the processes of a machine and of their open descriptor counts.
pub(super) trait ProcessTable {
    /// The ids of the processes that exist now.
    fn pids(&mut self) -> Vec<u32>;
    /// Counts the open descriptors of a process.
    fn count(&mut self, pid: u32) -> Counted;
    /// The short name of a process, empty when it cannot be read.
    fn name(&mut self, pid: u32) -> String;
    /// The soft descriptor limit of a process, `None` when the platform cannot state it.
    fn limit(&mut self, pid: u32) -> Option<Limit>;
}

/// The `/proc` tree of a Linux machine as a process table.
struct ProcFs<'a> {
    root: &'a Path,
}

impl ProcessTable for ProcFs<'_> {
    fn pids(&mut self) -> Vec<u32> {
        fs::read_dir(self.root)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| entry.file_name().to_str()?.parse().ok())
            .collect()
    }

    fn count(&mut self, pid: u32) -> Counted {
        count_descriptors(&self.root.join(pid.to_string()).join("fd"))
    }

    fn name(&mut self, pid: u32) -> String {
        process_name(&self.root.join(pid.to_string()))
    }

    fn limit(&mut self, pid: u32) -> Option<Limit> {
        fs::read_to_string(self.root.join(pid.to_string()).join("limits"))
            .ok()
            .and_then(|text| parse_open_files_limit(&text))
    }
}

fn count_descriptors(directory: &Path) -> Counted {
    match fs::read_dir(directory) {
        Ok(entries) => Counted::Open(entries.take(MAX_DESCRIPTORS_COUNTED).count() as u64),
        Err(error) if error.kind() == ErrorKind::PermissionDenied => Counted::Unreadable,
        Err(_) => Counted::Vanished,
    }
}

fn process_name(directory: &Path) -> String {
    fs::read_to_string(directory.join("comm"))
        .map(|name| name.trim().to_owned())
        .unwrap_or_default()
}

fn compare(left: &Process, right: &Process) -> Ordering {
    right
        .usage
        .ranking()
        .total_cmp(&left.usage.ranking())
        .then(right.usage.used.cmp(&left.usage.used))
        .then(left.pid.cmp(&right.pid))
}

/// Reads the system counters and scans the processes below `proc_root` until `deadline`.
///
/// A process whose descriptors cannot be read, which happens to the processes of other users when
/// the agent is not privileged, is only counted as `unreadable`. A process that exits during the
/// scan is skipped. The processes are ranked by the share of their own limit, then by count.
pub(super) fn read(proc_root: &Path, deadline: Instant) -> Descriptors {
    scan(system(proc_root), &mut ProcFs { root: proc_root }, deadline)
}

/// Scans the processes of `table` until `deadline` and assembles the report around `system`.
///
/// A process without a stated limit ranks below every process with one and keeps its count.
pub(super) fn scan(
    system: Option<Usage>,
    table: &mut dyn ProcessTable,
    deadline: Instant,
) -> Descriptors {
    let mut processes = Vec::new();
    let (mut scanned, mut unreadable, mut truncated) = (0u32, 0u32, false);
    for pid in table.pids() {
        if Instant::now() >= deadline || scanned as usize >= MAX_PROCESSES {
            truncated = true;
            break;
        }
        match table.count(pid) {
            Counted::Vanished => continue,
            Counted::Unreadable => unreadable += 1,
            Counted::Open(used) => {
                let limit = table.limit(pid);
                processes.push(Process {
                    pid,
                    name: table.name(pid),
                    usage: Usage::new(used, limit),
                });
            }
        }
        scanned += 1;
    }
    processes.sort_by(compare);
    processes.truncate(TOP_PROCESSES);
    let state = if system.is_some() || scanned > 0 {
        State::Ok
    } else {
        State::Unknown
    };
    Descriptors {
        state,
        reason: (state == State::Unknown).then_some(Reason::Unreadable),
        system,
        processes,
        scanned,
        unreadable,
        truncated,
    }
}
