//! The program-owned scratch directory of the disk test and the check of its free space.

use std::{
    fs, io,
    path::{Path, PathBuf},
};
use sysinfo::Disks;

const SCRATCH_PREFIX: &str = "run-";
const VERBATIM_PREFIX: &str = r"\\?\";
const VERBATIM_UNC_PREFIX: &str = r"\\?\UNC\";
const UNC_PREFIX: &str = r"\\";

/// A directory only the benchmark writes into. It is removed with everything in it when dropped,
/// also when the run was cancelled or failed.
#[derive(Debug)]
pub(super) struct Scratch {
    path: PathBuf,
}

impl Scratch {
    /// Creates the directory of `run_id` below `root`.
    pub(super) fn create(root: &Path, run_id: &str) -> io::Result<Self> {
        let path = root.join(format!("{SCRATCH_PREFIX}{run_id}"));
        create_private_dir(&path)?;
        Ok(Self { path })
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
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
