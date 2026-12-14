//! Where the status cache lives and in which order a reader looks for it.
//!
//! A user-level agent publishes into its private state directory. A system service additionally
//! publishes a world-readable copy in a fixed system location, so any user can query it with
//! `status --json`. A reader checks the state directory first and then the system location.

use super::{Cache, load};
use serde::Serialize;
use std::{
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
};
use time::OffsetDateTime;

const SYSTEM_DIRECTORY_NAME: &str = "nodestats";
const WINDOWS_PROGRAM_DATA: &str = r"C:\ProgramData";
const WINDOWS_VENDOR_DIRECTORY: &str = "NodeStats";
const WINDOWS_STATUS_DIRECTORY: &str = "status";

/// The operating system family that decides the system location.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    Linux,
    Macos,
    Windows,
}

impl Platform {
    /// The platform this binary runs on.
    pub fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::Macos
        } else {
            Self::Linux
        }
    }
}

/// Which of the two places a cache was found in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Location {
    /// The private state directory of a user-level agent.
    State,
    /// The world-readable directory of a system service.
    System,
}

/// A directory a reader looks into, tagged with the place it stands for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
    pub location: Location,
    pub directory: PathBuf,
}

/// What a reader found, together with the directories it looked into.
#[derive(Debug, PartialEq)]
pub struct Found {
    pub cache: Cache,
    /// The place of the cache. `None` when no candidate holds anything.
    pub location: Option<Location>,
    pub searched: Vec<PathBuf>,
}

/// The directory in which a system service publishes the world-readable cache.
///
/// `program_data` is the value of `%ProgramData%` and only matters on Windows.
pub fn system_directory(platform: Platform, program_data: Option<&OsStr>) -> PathBuf {
    match platform {
        Platform::Linux => Path::new("/run").join(SYSTEM_DIRECTORY_NAME),
        Platform::Macos => Path::new("/var/run").join(SYSTEM_DIRECTORY_NAME),
        Platform::Windows => program_data
            .filter(|value| !value.is_empty())
            .map_or_else(|| PathBuf::from(WINDOWS_PROGRAM_DATA), PathBuf::from)
            .join(WINDOWS_VENDOR_DIRECTORY)
            .join(WINDOWS_STATUS_DIRECTORY),
    }
}

/// The system directory of this machine.
pub fn system_status_directory() -> PathBuf {
    system_directory(Platform::current(), env::var_os("ProgramData").as_deref())
}

/// The directories a reader looks into, in order: the state directory, then the system location.
pub fn candidates(state_directory: Option<&Path>, system_directory: &Path) -> Vec<Candidate> {
    state_directory
        .map(|directory| Candidate {
            location: Location::State,
            directory: directory.to_path_buf(),
        })
        .into_iter()
        .chain([Candidate {
            location: Location::System,
            directory: system_directory.to_path_buf(),
        }])
        .collect()
}

fn rank(cache: &Cache) -> u8 {
    match cache {
        Cache::Fresh(_) => 3,
        Cache::Stale(_) => 2,
        Cache::Corrupt(_) => 1,
        Cache::Missing => 0,
    }
}

/// Reads the candidates in order and keeps the most trustworthy cache.
///
/// A fresh cache beats a stale one, a stale one beats an unusable one, and an unusable one beats
/// nothing. The earlier candidate wins a tie, so the state directory outranks the system location.
pub fn discover(candidates: &[Candidate], now: OffsetDateTime) -> Found {
    let mut best: Option<(Location, Cache)> = None;
    for candidate in candidates {
        let cache = load(&candidate.directory, now);
        if best
            .as_ref()
            .is_none_or(|(_, held)| rank(&cache) > rank(held))
        {
            best = Some((candidate.location, cache));
        }
        if matches!(best, Some((_, Cache::Fresh(_)))) {
            break;
        }
    }
    let searched = candidates
        .iter()
        .map(|candidate| candidate.directory.clone())
        .collect();
    match best {
        Some((location, cache)) if rank(&cache) > 0 => Found {
            cache,
            location: Some(location),
            searched,
        },
        _ => Found {
            cache: Cache::Missing,
            location: None,
            searched,
        },
    }
}

#[cfg(test)]
mod tests;
