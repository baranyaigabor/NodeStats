//! What takes up the space of one volume. The desktop app asks for it, on request, and the answer stays in the app's
//! memory.
//!
//! Privacy: file and folder names leave this module only in the answer to the app (and in progress lines, which carry
//! counts only). They never reach the server, the control protocol, a sample, the status cache, the history, a log, an
//! error report, a file or the disk of the app. The tests check that a name appears in the answer and nowhere else.
//!
//! Read only: the scan opens files for reading, never writes, deletes, moves or renames, and never follows a link. It
//! takes the benchmark's run lock, so a scan and a benchmark never run at the same time in either direction.
//!
//! The volume is named by its key and resolved against the volumes the agent sees now; a request never carries a path.
//! A network or virtual volume is refused. A read-only volume is accepted, because a scan does not write.

mod category;
mod duplicates;
mod platform;
mod walk;

// The tree tests use links, permission modes and `du`, so they run on Unix only.
#[cfg(all(test, unix))]
mod tests;

use crate::{
    benchmark::{Mounted, Refusal, Store, Target, is_mounted, mounted, resolve_for_scan},
    policy::{Capability, PolicyHandle},
};
use category::Category;
use duplicates::Group;
use serde::Serialize;
use std::{
    fs,
    path::Path,
    sync::atomic::AtomicBool,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use walk::{OLD_SECONDS, Ranked, Stop, Walker};

pub(crate) use platform::{VolumeStatus, lower_io_priority};
pub(crate) use walk::Progress;

const MACOS_DATA_VOLUME: &str = "/System/Volumes/Data";
pub(crate) const INVALID_MODE: &str = "This scan mode is not known to the collector.";
pub(crate) const DISABLED: &str =
    "The storage scan is turned off on this machine (allow_storage_scan).";
pub(crate) const NO_STATE_DIRECTORY: &str =
    "This collector has no state directory, so the scan cannot check for a running benchmark.";
pub(crate) const BUSY: &str = "Another benchmark or storage scan is running on this machine.";
pub(crate) const LOCK_FAILED: &str =
    "The collector could not check whether a benchmark is running.";
pub(crate) const CRASHED: &str = "The scan stopped because of an internal error.";
pub(crate) const UNREADABLE_VOLUME: &str = "The volume could not be read.";
pub(crate) const CANCELLED: &str = "Stopped on request. What was found until then is shown.";
pub(crate) const DISCONNECTED: &str = "The drive was disconnected during the scan.";
pub(crate) const READ_ERRORS: &str =
    "The drive returns read errors. Back it up before scanning again.";
pub(crate) const ENTRY_LIMIT: &str =
    "The scan stopped at 5 million entries. The totals are partial.";
pub(crate) const CANDIDATE_LIMIT: &str = "The duplicate check kept the first 200000 files of equal size and skipped the rest. Duplicates are partial.";

/// The two things a scan can ask: the overview of names and sizes, or the overview plus the duplicate check.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Mode {
    Overview,
    Duplicates,
}

impl Mode {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        match text {
            "overview" => Some(Self::Overview),
            "duplicates" => Some(Self::Duplicates),
            _ => None,
        }
    }
}

/// The bounds of a scan. The defaults are the ones the design states; tests lower them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Limits {
    /// Folders, files, old files and unreadable folders listed; duplicate groups listed.
    pub listed: usize,
    /// Entries counted before the scan stops and marks its result partial.
    pub max_entries: u64,
    /// Files of equal size kept for the duplicate check.
    pub duplicate_candidates: usize,
    /// Duplicate members listed across all groups.
    pub duplicate_members: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            listed: 100,
            max_entries: 5_000_000,
            duplicate_candidates: 200_000,
            duplicate_members: 500,
        }
    }
}

/// The settings of one scan that do not describe the volume.
pub(crate) struct Settings<'a> {
    pub scan_id: &'a str,
    pub mode: Mode,
    pub limits: Limits,
    pub cancel: &'a AtomicBool,
    /// Whether the volume is still mounted at the path given.
    pub mounted: &'a dyn Fn(&Path) -> bool,
    /// The clock of the scan, which decides what counts as old.
    pub now: SystemTime,
    /// How often progress is reported and the volume checked. The app uses [`walk::TICK`]; tests use less.
    pub tick: Duration,
}

/// The volume a scan walks, as the agent resolved it.
pub(crate) struct Volume<'a> {
    pub key: &'a str,
    pub label: &'a str,
    pub root: &'a Path,
    pub file_system: &'a str,
    pub status: VolumeStatus,
}

/// How a scan ended. `completed` is the only status whose totals are complete.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Status {
    Completed,
    Partial,
    Cancelled,
    Disconnected,
    ReadErrors,
    Refused,
    Failed,
}

/// The answer to one scan command. It is the only line that carries names.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Answer {
    pub id: String,
    pub status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<&'static str>,
    pub report: Option<Report>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    pub volume: VolumeInfo,
    /// Epoch milliseconds.
    pub started_at: i64,
    /// Epoch milliseconds.
    pub finished_at: i64,
    pub totals: Summary,
    pub types: Vec<TypeRow>,
    pub folders: Vec<Listed>,
    pub files: Vec<Listed>,
    pub old_files: Vec<Listed>,
    pub unreadable_folders: Vec<Entry>,
    pub duplicates: Option<Duplicates>,
    pub status: VolumeStatus,
    /// Codes the app explains: `sharedSpace` and `hardLinksPerName`.
    pub notes: Vec<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VolumeInfo {
    pub key: String,
    pub label: String,
    pub file_system: String,
    pub shared_space: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Summary {
    pub files: u64,
    pub folders: u64,
    pub bytes: u64,
    pub cloud_files: u64,
    pub not_enumerated: u64,
    pub unreadable: u64,
    pub read_errors: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TypeRow {
    pub category: Category,
    pub bytes: u64,
    pub files: u64,
}

/// A listed path. `reference` is what the app sends back to show it in Finder or Explorer; the app keeps the map from
/// references to paths for the current result only.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Listed {
    #[serde(rename = "ref")]
    pub reference: u32,
    pub path: String,
    pub bytes: u64,
    /// Epoch milliseconds, when the platform reports the modification time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    #[serde(rename = "ref")]
    pub reference: u32,
    pub path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Duplicates {
    /// Groups found in all, before the listing limit.
    pub groups_found: usize,
    /// Whether the candidate bound was reached, so some duplicates may be missing.
    pub bounded: bool,
    pub groups: Vec<DuplicateGroup>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DuplicateGroup {
    /// The allocated size of one member.
    pub bytes: u64,
    pub reclaimable: u64,
    pub count: usize,
    pub members: Vec<Entry>,
}

/// Numbers the listed paths in the order the report lists them.
struct References(u32);

impl References {
    fn next(&mut self) -> u32 {
        let reference = self.0;
        self.0 += 1;
        reference
    }

    fn list(&mut self, entries: Vec<Ranked>) -> Vec<Listed> {
        entries
            .into_iter()
            .map(|entry| Listed {
                reference: self.next(),
                path: entry.path.to_string_lossy().into_owned(),
                bytes: entry.bytes,
                modified_at: entry.modified.map(|seconds| seconds.saturating_mul(1000)),
            })
            .collect()
    }
}

/// Runs the scan that a request names, after the policy, the run lock and the volume check. The answer is returned
/// once the scan ended; `progress` is called with counts while it runs.
pub(crate) fn run(
    scan_id: &str,
    volume: &str,
    mode: &str,
    policy: &PolicyHandle,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(&Progress),
) -> Answer {
    let refused = |status, message| Answer {
        id: scan_id.to_owned(),
        status,
        message: Some(message),
        report: None,
    };
    let Some(mode) = Mode::parse(mode) else {
        return refused(Status::Failed, INVALID_MODE);
    };
    // An execution reads the settings from disk right now, as the benchmark does, so a change applies at once.
    if !policy.fresh().allows(Capability::StorageScan) {
        return refused(Status::Refused, DISABLED);
    }
    let Some(state_dir) = policy.state_dir() else {
        return refused(Status::Failed, NO_STATE_DIRECTORY);
    };
    // The benchmark takes the same lock for its whole run, so holding it here keeps the two apart both ways.
    let _lock = match Store::new(state_dir).lock() {
        Ok(Some(lock)) => lock,
        Ok(None) => return refused(Status::Refused, BUSY),
        Err(_) => return refused(Status::Failed, LOCK_FAILED),
    };
    let volumes = mounted();
    let target = match resolve_for_scan(volume, &volumes) {
        Ok(target) => with_user_files(target, &volumes),
        Err(refusal) => return refused(Status::Refused, refusal_message(&refusal)),
    };
    let file_system = volumes
        .iter()
        .find(|known| known.mount_point == target.mount_point)
        .map(|known| known.file_system.to_lowercase())
        .unwrap_or_default();
    let label = target.label.clone();
    let status = platform::volume_status(&target.mount_point, cancel);
    let mounted = |path: &Path| is_mounted(path);
    let settings = Settings {
        scan_id,
        mode,
        limits: Limits::default(),
        cancel,
        mounted: &mounted,
        now: SystemTime::now(),
        tick: walk::TICK,
    };
    let volume = Volume {
        key: volume,
        label: &label,
        root: &target.mount_point,
        file_system: &file_system,
        status,
    };
    let (status, message, report) = scan_volume(&volume, &settings, progress);
    Answer {
        id: scan_id.to_owned(),
        status,
        message,
        report,
    }
}

/// The volume that holds the user's files. macOS splits its startup disk: `/` is a sealed system volume of a few
/// gigabytes, and everything else lies on the data volume. Asking about `/` means the whole disk, so the data volume
/// is scanned, and the report names it.
fn with_user_files(target: Target, volumes: &[Mounted]) -> Target {
    let data = Path::new(MACOS_DATA_VOLUME);
    if target.mount_point == Path::new("/") && volumes.iter().any(|known| known.mount_point == data)
    {
        return Target {
            label: MACOS_DATA_VOLUME.to_owned(),
            mount_point: data.to_path_buf(),
            ..target
        };
    }
    target
}

fn refusal_message(refusal: &Refusal) -> &'static str {
    match refusal {
        Refusal::Network(_) => {
            "This is a network volume. Only drives on this machine can be scanned."
        }
        Refusal::Virtual(_) => "This is a virtual volume with no drive to scan.",
        Refusal::Unknown => "No mounted volume has this key. It may have been unmounted.",
        Refusal::ReadOnly(_) | Refusal::NotWritable(_) | Refusal::Space { .. } => {
            "This volume cannot be scanned."
        }
    }
}

/// Walks one volume and builds its report. Separated from [`run`] so tests can scan a prepared tree.
pub(crate) fn scan_volume(
    volume: &Volume,
    settings: &Settings,
    progress: &mut dyn FnMut(&Progress),
) -> (Status, Option<&'static str>, Option<Report>) {
    let started = SystemTime::now();
    let Ok(root_metadata) = fs::metadata(volume.root) else {
        return (Status::Failed, Some(UNREADABLE_VOLUME), None);
    };
    let own = platform::allocated(volume.root, &root_metadata);
    let cutoff = seconds(settings.now).saturating_sub(OLD_SECONDS);
    let guard = walk::Guard::new(
        settings.cancel,
        settings.mounted,
        volume.root,
        settings.scan_id,
        progress,
        settings.tick,
    );
    let mut walker = Walker::new(
        platform::device(&root_metadata),
        platform::mount_name(volume.root),
        &settings.limits,
        guard,
        cutoff,
        settings.mode == Mode::Duplicates,
    );
    let mut stop = walker.walk(volume.root.to_path_buf(), own).err();
    let mut groups = None;
    if stop.is_none()
        && let Some(candidates) = walker.duplicates.take()
    {
        match duplicates::find(candidates, &mut walker.guard) {
            Ok(found) => groups = Some(found),
            Err(reason) => stop = Some(reason),
        }
    }
    // A volume that went away may have ended the walk with an empty listing, which looks like a complete one.
    if stop.is_none() && !(settings.mounted)(volume.root) {
        stop = Some(Stop::Disconnected);
    }
    let bounded = groups.as_ref().is_some_and(|(_, bounded)| *bounded);
    let (status, message) = match stop {
        Some(Stop::Cancelled) => (Status::Cancelled, Some(CANCELLED)),
        Some(Stop::Disconnected) => (Status::Disconnected, Some(DISCONNECTED)),
        Some(Stop::ReadErrors) => (Status::ReadErrors, Some(READ_ERRORS)),
        Some(Stop::EntryLimit) => (Status::Partial, Some(ENTRY_LIMIT)),
        None if bounded => (Status::Partial, Some(CANDIDATE_LIMIT)),
        None => (Status::Completed, None),
    };
    let report = build_report(volume, settings, walker, groups, started);
    (status, message, Some(report))
}

fn build_report(
    volume: &Volume,
    settings: &Settings,
    walker: Walker,
    groups: Option<(Vec<Group>, bool)>,
    started: SystemTime,
) -> Report {
    let mut references = References(0);
    let totals = walker.totals;
    let read_errors = walker.guard.read_errors;
    let types = Category::ALL
        .iter()
        .zip(walker.types)
        .map(|(&category, bucket)| TypeRow {
            category,
            bytes: bucket.bytes,
            files: bucket.files,
        })
        .collect();
    let folders = references.list(walker.folders.into_sorted_desc());
    let files = references.list(walker.files.into_sorted_desc());
    let old_files = references.list(walker.old.into_sorted_desc());
    let unreadable_folders = walker
        .unreadable
        .into_iter()
        .map(|path| Entry {
            reference: references.next(),
            path: path.to_string_lossy().into_owned(),
        })
        .collect();
    let duplicates = groups.map(|(found, bounded)| {
        let groups_found = found.len();
        let mut members_left = settings.limits.duplicate_members;
        let groups = found
            .into_iter()
            .take(settings.limits.listed)
            .map(|group| {
                let count = group.members.len();
                let members = group
                    .members
                    .iter()
                    .take(members_left)
                    .map(|path| Entry {
                        reference: references.next(),
                        path: path.to_string_lossy().into_owned(),
                    })
                    .collect::<Vec<_>>();
                members_left = members_left.saturating_sub(members.len());
                DuplicateGroup {
                    bytes: group.allocated,
                    reclaimable: group.reclaimable(),
                    count,
                    members,
                }
            })
            .collect();
        Duplicates {
            groups_found,
            bounded,
            groups,
        }
    });
    let shared_space = matches!(
        volume.file_system,
        "apfs" | "btrfs" | "zfs" | "refs" | "xfs"
    );
    let mut notes = Vec::new();
    if shared_space {
        notes.push("sharedSpace");
    }
    if cfg!(windows) {
        notes.push("hardLinksPerName");
    }
    Report {
        volume: VolumeInfo {
            key: volume.key.to_owned(),
            label: volume.label.to_owned(),
            file_system: volume.file_system.to_owned(),
            shared_space,
        },
        started_at: millis(started),
        finished_at: millis(SystemTime::now()),
        totals: Summary {
            files: totals.files,
            folders: totals.folders,
            bytes: totals.bytes,
            cloud_files: totals.cloud_files,
            not_enumerated: totals.not_enumerated,
            unreadable: totals.unreadable,
            read_errors,
        },
        types,
        folders,
        files,
        old_files,
        unreadable_folders,
        duplicates,
        status: volume.status,
        notes,
    }
}

fn seconds(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH).map_or(0, |since| {
        i64::try_from(since.as_secs()).unwrap_or(i64::MAX)
    })
}

fn millis(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH).map_or(0, |since| {
        i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
    })
}

/// The answer to a scan whose thread failed, so the app never waits for an answer that cannot come.
pub(crate) fn crashed(scan_id: &str) -> Answer {
    Answer {
        id: scan_id.to_owned(),
        status: Status::Failed,
        message: Some(CRASHED),
        report: None,
    }
}

/// The answer to a scan that asked while another one runs.
pub(crate) fn busy(scan_id: &str) -> Answer {
    Answer {
        id: scan_id.to_owned(),
        status: Status::Refused,
        message: Some(BUSY),
        report: None,
    }
}

/// The answer to a stop request. `stopping` when the running scan was asked to stop, `notRunning` otherwise.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CancelAnswer {
    pub id: String,
    pub status: &'static str,
}

#[cfg(test)]
mod target_tests {
    use super::*;

    fn volume(mount: &str) -> Mounted {
        Mounted {
            mount_point: mount.into(),
            file_system: "apfs".to_owned(),
            read_only: false,
            available: 1,
        }
    }

    fn target(mount: &str) -> Target {
        Target {
            key: "0a1b2c3d".to_owned(),
            label: mount.to_owned(),
            mount_point: mount.into(),
        }
    }

    #[test]
    fn the_startup_disk_is_scanned_on_its_data_volume() {
        let split = [volume("/"), volume(MACOS_DATA_VOLUME)];
        let scanned = with_user_files(target("/"), &split);
        assert_eq!(scanned.mount_point, Path::new(MACOS_DATA_VOLUME));
        assert_eq!(scanned.key, "0a1b2c3d");
        assert_eq!(scanned.label, MACOS_DATA_VOLUME);
    }

    #[test]
    fn any_other_volume_is_scanned_as_it_is() {
        assert_eq!(with_user_files(target("/"), &[volume("/")]), target("/"));
        let split = [volume("/"), volume(MACOS_DATA_VOLUME)];
        assert_eq!(with_user_files(target("/mnt/a"), &split), target("/mnt/a"));
    }
}
