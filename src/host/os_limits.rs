//! The `osLimits` section: inode usage and file descriptor usage against their limits.
//!
//! Inode usage is reported per mounted filesystem. A filesystem without inode accounting is
//! `unsupported` and never zero, and a volume that vanishes between the listing and the read is
//! `unknown`. File descriptor usage covers the whole system and the busiest processes, each against
//! its own limit, and is read from `/proc` on Linux and from `libproc` and `sysctl` on macOS, where
//! the kernel states no limit of a process. A limit the kernel does not state stays absent, so
//! unknown is never mistaken for unlimited or empty.

use crate::{
    scheduler::{Availability, Context, Tier},
    sections::SectionProvider,
};
use descriptors::Descriptors;
use inodes::Inodes;
#[cfg(unix)]
use inodes::Mount;
use serde::Serialize;
use serde_json::Value;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::time::{Duration, Instant};
#[cfg(unix)]
use sysinfo::Disks;

mod descriptors;
mod inodes;
#[cfg(test)]
mod tests;

/// The name of the section in a sample.
pub(crate) const SECTION: &str = "osLimits";
#[cfg(any(target_os = "linux", target_os = "macos"))]
const SCAN_BUDGET: Duration = Duration::from_secs(3);

/// The state of one part of the report.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum State {
    Ok,
    Unsupported,
    Unknown,
}

/// Why a part of the report has no value.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Reason {
    NoInodeAccounting,
    Network,
    Unreadable,
}

/// Share of a limit in percent, rounded to two decimals.
pub(crate) fn percent(used: u64, total: u64) -> f64 {
    (10_000. * used as f64 / total as f64).round() / 100.
}

/// The payload of the section.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    inodes: Inodes,
    file_descriptors: Descriptors,
}

#[cfg(unix)]
fn mounts() -> Vec<Mount> {
    let disks = Disks::new_with_refreshed_list();
    let mut mounts: Vec<Mount> = disks
        .list()
        .iter()
        .filter(|disk| disk.total_space() > 0)
        .map(|disk| Mount {
            path: disk.mount_point().to_string_lossy().into_owned(),
            fs_type: disk.file_system().to_string_lossy().into_owned(),
        })
        .collect();
    mounts.sort_by(|left, right| left.path.cmp(&right.path));
    mounts.dedup_by(|left, right| left.path == right.path);
    mounts
}

#[cfg(unix)]
fn read_inodes() -> Inodes {
    inodes::report(&mounts(), inodes::statvfs)
}

#[cfg(not(unix))]
fn read_inodes() -> Inodes {
    Inodes::unsupported()
}

#[cfg(target_os = "linux")]
fn read_descriptors() -> Descriptors {
    descriptors::read(std::path::Path::new("/proc"), Instant::now() + SCAN_BUDGET)
}

#[cfg(target_os = "macos")]
fn read_descriptors() -> Descriptors {
    descriptors::darwin::read(Instant::now() + SCAN_BUDGET)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn read_descriptors() -> Descriptors {
    Descriptors::unsupported()
}

/// Reads the limits of this machine.
pub(crate) fn read() -> Report {
    Report {
        inodes: read_inodes(),
        file_descriptors: read_descriptors(),
    }
}

/// The slow tier provider of the section.
pub(crate) struct OsLimits;

impl SectionProvider for OsLimits {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Slow
    }

    fn availability(&self) -> Availability {
        if cfg!(unix) {
            Availability::Available
        } else {
            Availability::Unsupported
        }
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        if self.availability() == Availability::Unsupported {
            return None;
        }
        serde_json::to_value(read()).ok()
    }
}
