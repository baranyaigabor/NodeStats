//! The volumes a volume test may write to, and the leftovers of the runs that did not clean up.
//!
//! The agent lists the mounted volumes itself and resolves the key a request names against that list. A request
//! never carries a path. A volume is refused when it is unknown, read-only, a network or a virtual volume, when the
//! user cannot write to it, or when its free space does not cover the test file and the reserve. The test keeps its
//! scratch directory in [`VOLUME_DIRECTORY`] on the volume (see [`super::scratch`]). A run that dies leaves that
//! directory behind; the next volume run sweeps the volumes it remembers, and removes only its own `run-` entries.

use super::{
    scratch::{TEST_FILE, is_own_directory},
    store::validate_run_id,
};
use crate::metrics;
use std::{
    fmt, fs, io,
    path::{Path, PathBuf},
};
use sysinfo::Disks;

/// The directory a volume test creates on a chosen volume. Only the benchmark creates entries in it.
pub(crate) const VOLUME_DIRECTORY: &str = ".nodestats-benchmark";
const LEFTOVER_PREFIX: &str = "run-";
/// The file macOS puts beside the test file on a file system that cannot hold its attributes, such as exFAT.
const ATTRIBUTE_FILE_PREFIX: &str = "._";
const PENDING_FILE: &str = "volume-scratch.json";
/// The most volumes remembered for a sweep. A run never adds more than one.
const MAX_PENDING: usize = 32;

/// File systems of network shares. A benchmark measures the link, not the drive, so they are refused.
const NETWORK_FILE_SYSTEMS: &[&str] = &[
    "nfs",
    "nfs4",
    "smbfs",
    "cifs",
    "smb3",
    "afpfs",
    "webdav",
    "davfs",
    "sshfs",
    "fuse.sshfs",
    "9p",
    "ftp",
    "afs",
    "ceph",
    "glusterfs",
];

/// File systems that hold no drive of their own.
const VIRTUAL_FILE_SYSTEMS: &[&str] = &[
    "devfs",
    "autofs",
    "tmpfs",
    "devtmpfs",
    "ramfs",
    "proc",
    "sysfs",
    "cgroup",
    "cgroup2",
    "overlay",
    "squashfs",
    "fdescfs",
    "mqueue",
    "mqueuefs",
    "rootfs",
    "securityfs",
    "debugfs",
    "tracefs",
    "pstore",
    "bpf",
    "configfs",
    "fusectl",
    "hugetlbfs",
    "nsfs",
    "efivarfs",
    "binfmt_misc",
];

/// A mounted volume as the agent sees it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Mounted {
    pub mount_point: PathBuf,
    pub file_system: String,
    pub read_only: bool,
    pub available: u64,
}

/// A volume a volume test writes to: the key the request named, its label and its mount point.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Target {
    pub key: String,
    pub label: String,
    pub mount_point: PathBuf,
}

/// Why a volume may not be tested. The message is the reason the run shows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    Unknown,
    ReadOnly(String),
    Network(String),
    Virtual(String),
    NotWritable(String),
    Space {
        label: String,
        available: u64,
        needed: u64,
    },
}

impl fmt::Display for Refusal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unknown => formatter.write_str(
                "no mounted volume has this key, the volume may have been unmounted or the list changed",
            ),
            Self::ReadOnly(label) => write!(formatter, "{label} is mounted read-only"),
            Self::Network(label) => write!(
                formatter,
                "{label} is a network volume, only drives on this machine can be tested"
            ),
            Self::Virtual(label) => write!(formatter, "{label} is a virtual volume, it has no drive to test"),
            Self::NotWritable(label) => write!(formatter, "you cannot write to {label}"),
            Self::Space {
                label,
                available,
                needed,
            } => write!(
                formatter,
                "not enough free space on {label}: {available} bytes available, {needed} needed (the test file and its 1 GiB reserve)"
            ),
        }
    }
}

/// The key of a mount point: the `<id>` of `storage.<id>.*`, the same hash `devices.rs` uses.
pub(crate) fn key_of(mount_point: &Path) -> String {
    metrics::id(&mount_point.to_string_lossy())
}

/// The mounted volumes of the machine right now. Volumes without a size are left out, as `devices.rs` does.
pub(crate) fn mounted() -> Vec<Mounted> {
    Disks::new_with_refreshed_list()
        .list()
        .iter()
        .filter(|disk| disk.total_space() > 0)
        .map(|disk| Mounted {
            mount_point: disk.mount_point().to_path_buf(),
            file_system: disk.file_system().to_string_lossy().into_owned(),
            read_only: disk.is_read_only(),
            available: disk.available_space(),
        })
        .collect()
}

/// The volume a key names, or [`Refusal::Unknown`] when no mounted volume has that key.
fn find<'a>(key: &str, volumes: &'a [Mounted]) -> Result<&'a Mounted, Refusal> {
    volumes
        .iter()
        .find(|volume| key_of(&volume.mount_point) == key)
        .ok_or(Refusal::Unknown)
}

/// The refusal of a network or virtual volume, which both the test and the scan leave alone.
fn kind_refusal(volume: &Mounted) -> Option<Refusal> {
    let label = volume.mount_point.to_string_lossy().into_owned();
    if NETWORK_FILE_SYSTEMS.contains(&volume.file_system.as_str()) {
        return Some(Refusal::Network(label));
    }
    if VIRTUAL_FILE_SYSTEMS.contains(&volume.file_system.as_str()) {
        return Some(Refusal::Virtual(label));
    }
    None
}

/// Resolves `key` for a read-only scan. Unlike [`resolve`] it accepts read-only volumes, because a scan never
/// writes. Network and virtual volumes are refused, as they are for the test.
pub(crate) fn resolve_for_scan(key: &str, volumes: &[Mounted]) -> Result<Target, Refusal> {
    let volume = find(key, volumes)?;
    if let Some(refusal) = kind_refusal(volume) {
        return Err(refusal);
    }
    if !fs::metadata(&volume.mount_point).is_ok_and(|metadata| metadata.is_dir()) {
        return Err(Refusal::Unknown);
    }
    Ok(Target {
        key: key.to_owned(),
        label: volume.mount_point.to_string_lossy().into_owned(),
        mount_point: volume.mount_point.clone(),
    })
}

/// Resolves `key` against `volumes`. `needed` is the size of the test file plus the reserve of free space.
pub(crate) fn resolve(key: &str, volumes: &[Mounted], needed: u64) -> Result<Target, Refusal> {
    let volume = find(key, volumes)?;
    let label = volume.mount_point.to_string_lossy().into_owned();
    if let Some(refusal) = kind_refusal(volume) {
        return Err(refusal);
    }
    if volume.read_only {
        return Err(Refusal::ReadOnly(label));
    }
    if !fs::metadata(&volume.mount_point).is_ok_and(|metadata| metadata.is_dir()) {
        return Err(Refusal::Unknown);
    }
    if volume.available < needed {
        return Err(Refusal::Space {
            label,
            available: volume.available,
            needed,
        });
    }
    Ok(Target {
        key: key.to_owned(),
        label,
        mount_point: volume.mount_point.clone(),
    })
}

/// The refusal of a volume whose directory could not be created, when the cause is the permissions.
pub(crate) fn write_refusal(target: &Target, error: &io::Error) -> Option<Refusal> {
    matches!(
        error.kind(),
        io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem
    )
    .then(|| Refusal::NotWritable(target.label.clone()))
}

/// Removes the `run-` leftovers of earlier volume runs on `mount_point`, and its directory when nothing else is in
/// it. Only real directories holding nothing but the test file, and symbolic links, are removed; anything else is
/// left alone, so the directory then stays too. Returns how many leftovers were removed.
pub(crate) fn sweep_volume(mount_point: &Path) -> usize {
    let directory = mount_point.join(VOLUME_DIRECTORY);
    if !is_own_directory(&directory) {
        return 0;
    }
    let removed = fs::read_dir(&directory).map_or(0, |entries| {
        entries
            .flatten()
            .filter(|entry| is_leftover(&entry.file_name().to_string_lossy()))
            .filter(|entry| remove_leftover(&entry.path()))
            .count()
    });
    let _ = fs::remove_dir(&directory);
    removed
}

/// Whether a volume is mounted at `mount_point` right now. An unmounted volume leaves its mount point behind as an
/// ordinary directory on the disk around it, so a mounted volume is told apart by its own device number.
pub(crate) fn is_mounted(mount_point: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // The root volume has nothing around it and is always mounted.
        let Some(outside) = mount_point.parent() else {
            return true;
        };
        match (fs::metadata(mount_point), fs::metadata(outside)) {
            (Ok(volume), Ok(around)) => {
                volume.is_dir() && volume.dev() != around.dev() && has_drive(volume.dev())
            }
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        mount_point.is_dir()
    }
}

/// Whether the block device of a mounted volume is still there. Linux keeps a volume mounted after its drive was pulled
/// out, but the device leaves sysfs at once. A volume without a block device of its own (major number 0) has none to lose.
#[cfg(target_os = "linux")]
fn has_drive(device: u64) -> bool {
    let devices = Path::new("/sys/dev/block");
    let (major, minor) = (libc::major(device), libc::minor(device));
    major == 0 || !devices.is_dir() || devices.join(format!("{major}:{minor}")).exists()
}

/// Other systems unmount a volume when its drive is gone.
#[cfg(all(unix, not(target_os = "linux")))]
fn has_drive(_device: u64) -> bool {
    true
}

/// Whether the volume went away, asked after a failure on it. The error of a pulled drive can arrive a moment before the
/// system removes the drive, so a volume that still looks mounted is asked again for a short time.
pub(super) fn went_away(mount_point: &Path) -> bool {
    const ATTEMPTS: u32 = 20;
    const PAUSE: std::time::Duration = std::time::Duration::from_millis(50);
    (0..ATTEMPTS).any(|attempt| {
        if attempt > 0 {
            std::thread::sleep(PAUSE);
        }
        !is_mounted(mount_point)
    })
}

/// Whether the benchmark directory of a volume still holds something of a volume run.
fn has_leftover(mount_point: &Path) -> bool {
    fs::read_dir(mount_point.join(VOLUME_DIRECTORY)).is_ok_and(|entries| {
        entries
            .flatten()
            .any(|entry| is_leftover(&entry.file_name().to_string_lossy()))
    })
}

fn is_leftover(name: &str) -> bool {
    name.strip_prefix(LEFTOVER_PREFIX)
        .is_some_and(|id| validate_run_id(id).is_ok())
}

fn remove_leftover(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    if metadata.file_type().is_symlink() {
        return fs::remove_file(path).is_ok();
    }
    if !metadata.is_dir() {
        return false;
    }
    let only_the_test_file = fs::read_dir(path).is_ok_and(|entries| {
        entries.flatten().all(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.trim_start_matches(ATTRIBUTE_FILE_PREFIX) == TEST_FILE)
                && fs::symlink_metadata(entry.path()).is_ok_and(|meta| meta.file_type().is_file())
        })
    });
    only_the_test_file && fs::remove_dir_all(path).is_ok()
}

/// The volumes that may still hold a scratch directory of a volume run that did not clean up. Kept in the state
/// directory, so the next run can sweep them even when the run that left them was killed.
pub(crate) struct Pending {
    path: PathBuf,
}

impl Pending {
    pub(crate) fn new(state_directory: &Path) -> Self {
        Self {
            path: state_directory.join(PENDING_FILE),
        }
    }

    /// Whether any volume may still hold a leftover.
    pub(crate) fn is_empty(&self) -> bool {
        self.list().is_empty()
    }

    /// Records `mount_point` before the test creates its scratch directory there.
    pub(crate) fn remember(&self, mount_point: &Path) -> io::Result<()> {
        let mut list = self.list();
        if !list.iter().any(|known| known == mount_point) {
            // The oldest makes room, so the volume about to be written to is always remembered.
            if list.len() >= MAX_PENDING {
                list.remove(0);
            }
            list.push(mount_point.to_path_buf());
        }
        self.save(&list)
    }

    /// Forgets `mount_point` after the run of `run_id` removed its directory there. The volume must be mounted and the
    /// run directory gone: a volume that vanished may still hold the directory, so it stays on the list.
    pub(crate) fn forget(&self, mount_point: &Path, run_id: &str) {
        self.forget_when(mount_point, run_id, is_mounted);
    }

    /// [`Pending::forget`] with the mount check given, so the rule can be tested on plain directories.
    fn forget_when(&self, mount_point: &Path, run_id: &str, mounted: impl Fn(&Path) -> bool) {
        // A drive that is gone answers with an error, which says nothing about what is left on it.
        let left = mount_point
            .join(VOLUME_DIRECTORY)
            .join(format!("{LEFTOVER_PREFIX}{run_id}"))
            .try_exists()
            .unwrap_or(true);
        if left || !mounted(mount_point) {
            return;
        }
        let list: Vec<PathBuf> = self
            .list()
            .into_iter()
            .filter(|known| known != mount_point)
            .collect();
        let _ = self.save(&list);
    }

    /// Sweeps every remembered volume that is mounted now. A volume stays on the list until its leftover was removed:
    /// while it is not mounted, when the removal failed, and when nothing was found, because another drive can be
    /// mounted at the same path.
    pub(crate) fn sweep(&self) -> usize {
        self.sweep_when(is_mounted)
    }

    /// [`Pending::sweep`] with the mount check given, so the rule can be tested on plain directories.
    fn sweep_when(&self, mounted: impl Fn(&Path) -> bool) -> usize {
        let mut removed = 0;
        let remaining: Vec<PathBuf> = self
            .list()
            .into_iter()
            .filter(|mount_point| {
                if !mounted(mount_point) {
                    return true;
                }
                let swept = sweep_volume(mount_point);
                removed += swept;
                swept == 0 || has_leftover(mount_point)
            })
            .collect();
        let _ = self.save(&remaining);
        removed
    }

    fn list(&self) -> Vec<PathBuf> {
        fs::read(&self.path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Vec<PathBuf>>(&bytes).ok())
            .unwrap_or_default()
            .into_iter()
            .take(MAX_PENDING)
            .collect()
    }

    fn save(&self, list: &[PathBuf]) -> io::Result<()> {
        if list.is_empty() {
            return match fs::remove_file(&self.path) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(error),
            };
        }
        let bytes = serde_json::to_vec(list).map_err(io::Error::other)?;
        fs::write(&self.path, bytes)
    }
}

#[cfg(test)]
mod tests;

#[cfg(all(test, unix))]
mod mount_tests {
    use super::*;

    #[test]
    fn a_full_list_of_leftovers_still_remembers_the_newest_volume() {
        let directory = tempfile::TempDir::new().unwrap();
        let pending = Pending::new(directory.path());
        for index in 0..=MAX_PENDING {
            pending
                .remember(Path::new(&format!("/Volumes/{index}")))
                .unwrap();
        }
        let list = pending.list();
        assert_eq!(list.len(), MAX_PENDING);
        assert_eq!(
            list.last(),
            Some(&PathBuf::from(format!("/Volumes/{MAX_PENDING}")))
        );
    }

    #[test]
    fn the_root_volume_is_mounted_and_an_ordinary_directory_is_not() {
        assert!(is_mounted(Path::new("/")));
        let directory = tempfile::TempDir::new().unwrap();
        assert!(!is_mounted(directory.path()));
    }
}
