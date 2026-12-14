//! Inode usage of the mounted filesystems.
//!
//! Only Unix systems have inodes. The report builder stays compiled everywhere so the fixtures run
//! on every development machine.

#![cfg_attr(not(any(unix, test)), allow(dead_code))]

use super::{Reason, State, percent};
use crate::metrics::id;
use serde::Serialize;

/// The most filesystems a report lists.
pub(super) const MAX_FILESYSTEMS: usize = 128;
const NETWORK_TYPES: [&str; 15] = [
    "nfs",
    "nfs3",
    "nfs4",
    "cifs",
    "smb",
    "smb3",
    "smbfs",
    "afpfs",
    "webdav",
    "9p",
    "ceph",
    "glusterfs",
    "lustre",
    "fuse.sshfs",
    "fuse.glusterfs",
];

/// One mounted filesystem as the volume list names it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Mount {
    pub(super) path: String,
    pub(super) fs_type: String,
}

/// The inode counters of a filesystem.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct InodeCounts {
    pub(super) total: u64,
    pub(super) free: u64,
}

/// One filesystem of the report.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Filesystem {
    mount: String,
    id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    fs_type: String,
    state: State,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<Reason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    used: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    free: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    percent: Option<f64>,
}

/// The inode part of the section.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Inodes {
    state: State,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    truncated: bool,
    filesystems: Vec<Filesystem>,
}

impl Inodes {
    /// The report of a platform without inodes.
    #[cfg(any(not(unix), test))]
    pub(super) fn unsupported() -> Self {
        Self {
            state: State::Unsupported,
            truncated: false,
            filesystems: Vec::new(),
        }
    }
}

/// Builds the report. `stat` reads the counters of one mount point and answers `None` when the
/// volume cannot be read, for example because it vanished after the listing.
///
/// A filesystem that reports no inodes at all is `unsupported` and never zero, a network
/// filesystem is skipped because reading it can block, and an unreadable volume is `unknown`.
pub(super) fn report(
    mounts: &[Mount],
    mut stat: impl FnMut(&str) -> Option<InodeCounts>,
) -> Inodes {
    let truncated = mounts.len() > MAX_FILESYSTEMS;
    let filesystems = mounts
        .iter()
        .take(MAX_FILESYSTEMS)
        .map(|mount| filesystem(mount, &mut stat))
        .collect();
    Inodes {
        state: State::Ok,
        truncated,
        filesystems,
    }
}

fn filesystem(mount: &Mount, stat: &mut impl FnMut(&str) -> Option<InodeCounts>) -> Filesystem {
    let mut row = Filesystem {
        mount: mount.path.clone(),
        id: id(&mount.path),
        fs_type: mount.fs_type.clone(),
        state: State::Unsupported,
        reason: None,
        total: None,
        used: None,
        free: None,
        percent: None,
    };
    if is_network(&mount.fs_type) {
        row.reason = Some(Reason::Network);
        return row;
    }
    match stat(&mount.path) {
        None => {
            row.state = State::Unknown;
            row.reason = Some(Reason::Unreadable);
        }
        Some(counts) if counts.total == 0 => row.reason = Some(Reason::NoInodeAccounting),
        Some(counts) => {
            let used = counts.total.saturating_sub(counts.free);
            row.state = State::Ok;
            row.total = Some(counts.total);
            row.used = Some(used);
            row.free = Some(counts.free.min(counts.total));
            row.percent = Some(percent(used, counts.total));
        }
    }
    row
}

fn is_network(fs_type: &str) -> bool {
    let lowered = fs_type.to_ascii_lowercase();
    NETWORK_TYPES.contains(&lowered.as_str())
}

/// Reads the inode counters of a mount point.
#[cfg(unix)]
pub(super) fn statvfs(path: &str) -> Option<InodeCounts> {
    let path = std::ffi::CString::new(path).ok()?;
    let mut buffer: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut buffer) } != 0 {
        return None;
    }
    Some(InodeCounts {
        total: widen(buffer.f_files),
        free: widen(buffer.f_ffree),
    })
}

#[cfg(unix)]
fn widen<T: Into<u64>>(value: T) -> u64 {
    value.into()
}
