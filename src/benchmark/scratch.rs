//! The program-owned scratch directory of the disk test and the check of its free space.

use super::volume::VOLUME_DIRECTORY;
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use sysinfo::Disks;

const SCRATCH_PREFIX: &str = "run-";
const VERBATIM_PREFIX: &str = r"\\?\";
const VERBATIM_UNC_PREFIX: &str = r"\\?\UNC\";
const UNC_PREFIX: &str = r"\\";
/// The one file the disk test writes. Nothing else is ever created in a scratch directory.
pub(super) const TEST_FILE: &str = "disk-test.bin";

/// A directory only the benchmark writes into. It is removed with everything in it when dropped,
/// also when the run was cancelled or failed. A directory on a chosen volume also removes the
/// volume's benchmark directory when that is left empty.
#[derive(Debug)]
pub(super) struct Scratch {
    path: PathBuf,
    parent: Option<PathBuf>,
}

impl Scratch {
    /// Creates the directory of `run_id` below `root`.
    pub(super) fn create(root: &Path, run_id: &str) -> io::Result<Self> {
        let path = root.join(format!("{SCRATCH_PREFIX}{run_id}"));
        create_private_dir(&path)?;
        Ok(Self { path, parent: None })
    }

    /// Creates the directory of `run_id` on the volume at `mount_point`, below its benchmark directory. Refuses
    /// a benchmark directory that is a symbolic link, is not a directory or belongs to another user.
    pub(super) fn on_volume(mount_point: &Path, run_id: &str) -> io::Result<Self> {
        let parent = mount_point.join(VOLUME_DIRECTORY);
        ensure_own_directory(&parent)?;
        let path = parent.join(format!("{SCRATCH_PREFIX}{run_id}"));
        create_private_leaf(&path)?;
        let scratch = Self {
            path,
            parent: Some(parent),
        };
        // Dropping `scratch` removes both directories again.
        if !same_file_system(mount_point, &scratch.path) {
            return Err(io::Error::other(format!(
                "{} is not on the chosen volume",
                scratch.path.display()
            )));
        }
        Ok(scratch)
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
        if let Some(parent) = &self.parent {
            // Fails, and leaves the directory alone, when another entry is in it.
            let _ = fs::remove_dir(parent);
        }
    }
}

/// Whether `path` is a real directory, not a link, that belongs to the user running the agent.
pub(super) fn is_own_directory(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .is_ok_and(|metadata| metadata.file_type().is_dir() && is_ours(path, &metadata))
}

/// The benchmark directory of a volume: created private when missing, refused when it is anything else.
fn ensure_own_directory(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_dir() && is_ours(path, &metadata) => Ok(()),
        Ok(_) => Err(io::Error::other(format!(
            "{} exists but is not a directory of this user",
            path.display()
        ))),
        Err(error) if error.kind() == io::ErrorKind::NotFound => match create_private_leaf(path) {
            Err(created) if created.kind() == io::ErrorKind::AlreadyExists => {
                Err(io::Error::other(format!(
                    "{} appeared while the benchmark created it",
                    path.display()
                )))
            }
            other => other,
        },
        Err(error) => Err(error),
    }
}

/// Creates one directory, private to the user where the platform allows it. Its parent must exist.
fn create_private_leaf(path: &Path) -> io::Result<()> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

/// Whether `path` sits on the file system of `mount_point`, so nothing is written to another drive: a benchmark
/// directory that is itself a mount point, or a volume that was unmounted a moment ago, is refused.
#[cfg(unix)]
fn same_file_system(mount_point: &Path, path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    matches!(
        (fs::metadata(mount_point), fs::metadata(path)),
        (Ok(volume), Ok(scratch)) if volume.dev() == scratch.dev()
    )
}

#[cfg(not(unix))]
fn same_file_system(_mount_point: &Path, _path: &Path) -> bool {
    true
}

/// Whether the user running the agent can trust the directory at `path` to be its own.
fn is_ours(path: &Path, metadata: &fs::Metadata) -> bool {
    owned_by_us(metadata) || has_no_owners(path)
}

/// Whether `path` is on a FAT or exFAT file system of Linux. It stores no owners and shows the user who mounted it on
/// every entry, so the owner says nothing there. It has no symbolic links either.
#[cfg(target_os = "linux")]
fn has_no_owners(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    const MSDOS: u32 = 0x4d44;
    const EXFAT: u32 = 0x2011_bab0;
    let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    let mut stats = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: the path is NUL terminated and `stats` is a buffer of the structure the call fills.
    if unsafe { libc::statfs(path.as_ptr(), stats.as_mut_ptr()) } != 0 {
        return false;
    }
    // SAFETY: the call succeeded, so it filled the structure.
    let kind = unsafe { stats.assume_init() }.f_type;
    // The type of the field differs between platforms, the magic numbers fit in 32 bits.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let kind = kind as u32;
    matches!(kind, MSDOS | EXFAT)
}

/// Other systems show the entries of such a volume as those of the user who asks.
#[cfg(not(target_os = "linux"))]
fn has_no_owners(_path: &Path) -> bool {
    false
}

#[cfg(unix)]
fn owned_by_us(metadata: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    // SAFETY: `geteuid` takes no arguments, reads no memory and cannot fail.
    let user = unsafe { libc::geteuid() };
    metadata.uid() == user
}

#[cfg(not(unix))]
fn owned_by_us(_metadata: &fs::Metadata) -> bool {
    true
}

/// Removes every scratch directory a crashed or killed run left below `root`, and returns how many
/// were removed. Only the benchmark's own `run-` entries are touched, and symbolic links are
/// removed without being followed. The caller holds the run lock, so no live run is affected.
pub(super) fn sweep(root: &Path) -> usize {
    let Ok(entries) = fs::read_dir(root) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(SCRATCH_PREFIX)
        })
        .filter(|entry| remove_entry(&entry.path()))
        .count()
}

fn remove_entry(path: &Path) -> bool {
    let is_real_directory = fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_dir())
        .unwrap_or(false);
    if is_real_directory {
        fs::remove_dir_all(path).is_ok()
    } else {
        fs::remove_file(path).is_ok()
    }
}

/// Creates `path` and its parents readable by the current user only.
pub(super) fn create_private_dir(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

/// Tells how much space is free on the volume that holds a directory.
pub(crate) trait SpaceProbe {
    /// The free bytes, or `None` when the volume is unknown.
    fn available(&self, directory: &Path) -> Option<u64>;

    /// The free bytes asked of the file system of `directory` itself. It is cheap enough to ask while a test
    /// writes, and never counts space the system would first have to reclaim.
    fn free_now(&self, directory: &Path) -> Option<u64> {
        self.available(directory)
    }
}

/// The free space of the real volumes of the machine.
pub(crate) struct VolumeSpace;

impl SpaceProbe for VolumeSpace {
    fn available(&self, directory: &Path) -> Option<u64> {
        let resolved = without_verbatim_prefix(fs::canonicalize(directory).ok()?);
        Disks::new_with_refreshed_list()
            .list()
            .iter()
            .filter(|disk| resolved.starts_with(disk.mount_point()))
            .max_by_key(|disk| disk.mount_point().as_os_str().len())
            .map(|disk| disk.available_space())
    }

    fn free_now(&self, directory: &Path) -> Option<u64> {
        free_of_file_system(directory)
    }
}

#[cfg(unix)]
fn free_of_file_system(directory: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(directory.as_os_str().as_bytes()).ok()?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: the path is NUL terminated and `stats` is a buffer of the structure the call fills.
    if unsafe { libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) } != 0 {
        return None;
    }
    // SAFETY: the call succeeded, so it filled the structure.
    let stats = unsafe { stats.assume_init() };
    // The field types differ between platforms.
    #[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
    Some((stats.f_bavail as u64).saturating_mul(stats.f_frsize as u64))
}

#[cfg(windows)]
fn free_of_file_system(directory: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let path: Vec<u16> = directory.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0;
    // SAFETY: the path is NUL terminated, `free` receives one integer and the other outputs are not asked for.
    let read = unsafe {
        GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (read != 0).then_some(free)
}

#[cfg(not(any(unix, windows)))]
fn free_of_file_system(_directory: &Path) -> Option<u64> {
    None
}

/// Turns the verbatim form Windows gives a canonical path (`\\?\C:\dir`, `\\?\UNC\host\share`) back
/// into the ordinary form (`C:\dir`, `\\host\share`) the mount points of the volumes use. Any other
/// path is returned unchanged.
pub(super) fn without_verbatim_prefix(path: PathBuf) -> PathBuf {
    let simplified = path.to_str().and_then(simplified_verbatim);
    simplified.map_or(path, PathBuf::from)
}

fn simplified_verbatim(text: &str) -> Option<String> {
    if let Some(share) = text.strip_prefix(VERBATIM_UNC_PREFIX) {
        Some(format!("{UNC_PREFIX}{share}"))
    } else {
        text.strip_prefix(VERBATIM_PREFIX).map(str::to_owned)
    }
}
