//! File descriptor usage of the system and of the busiest processes, against their limits.
//!
//! Only Linux reads the counters. The parsers stay compiled everywhere so the fixtures run on every
//! development machine.

#![cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]

use super::{Reason, State, percent};
use serde::Serialize;
use std::{cmp::Ordering, fs, io::ErrorKind, path::Path, time::Instant};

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
    #[cfg(any(not(target_os = "linux"), test))]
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

enum Counted {
    Open(u64),
    Vanished,
    Unreadable,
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
    let system = system(proc_root);
    let mut processes = Vec::new();
    let (mut scanned, mut unreadable, mut truncated) = (0u32, 0u32, false);
    let entries = fs::read_dir(proc_root).ok();
    for entry in entries.into_iter().flatten().flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        if Instant::now() >= deadline || scanned as usize >= MAX_PROCESSES {
            truncated = true;
            break;
        }
        let directory = entry.path();
        match count_descriptors(&directory.join("fd")) {
            Counted::Vanished => continue,
            Counted::Unreadable => unreadable += 1,
            Counted::Open(used) => {
                let limit = fs::read_to_string(directory.join("limits"))
                    .ok()
                    .and_then(|text| parse_open_files_limit(&text));
                processes.push(Process {
                    pid,
                    name: process_name(&directory),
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
