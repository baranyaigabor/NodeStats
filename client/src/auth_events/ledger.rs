//! The persisted state of the section: reading positions, recently seen entries and the counts.
//!
//! The state file lives in the agent state directory and is replaced atomically, so a restart
//! resumes after the last entry it counted and never counts one twice. It holds no user names or
//! addresses unless sources are enabled. An unreadable or foreign file is treated as empty state.

#[cfg(any(target_os = "linux", target_os = "macos", test))]
mod text;

use super::{
    classify::Classified,
    tally::{Bucket, Tally},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
use time::OffsetDateTime;

const FILE_NAME: &str = "auth-events.json";
const FORMAT_VERSION: u8 = 1;
const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;

/// A reading position inside one log file: the identity of the file and a byte offset.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Mark {
    pub inode: u64,
    pub offset: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct Stored {
    version: u8,
    journal_cursor: Option<String>,
    seen: VecDeque<String>,
    authlog: Vec<Mark>,
    #[serde(default)]
    eventlog_bookmark: Option<u64>,
    #[serde(default)]
    unified_cursor: Option<i64>,
    buckets: Vec<Bucket>,
}

/// The reading positions and counts of the section.
///
/// The positions of every source live here so that one file holds the whole state, and the
/// modules of the sources add their own methods in `impl` blocks of their own.
#[derive(Debug, Default)]
pub(crate) struct Ledger {
    pub(super) path: Option<PathBuf>,
    pub(super) journal_cursor: Option<String>,
    pub(super) seen: VecDeque<String>,
    pub(super) authlog: Vec<Mark>,
    pub(super) eventlog_bookmark: Option<u64>,
    pub(super) unified_cursor: Option<i64>,
    pub(super) tally: Tally,
    pub(super) dirty: bool,
}

impl Ledger {
    /// Loads the state of `state_dir`, or starts empty when there is none or it cannot be used.
    pub(crate) fn load(state_dir: Option<&Path>) -> Self {
        let path = state_dir.map(|dir| dir.join(FILE_NAME));
        let stored = path.as_deref().and_then(read_stored).unwrap_or_default();
        Self {
            path,
            journal_cursor: stored.journal_cursor,
            seen: stored.seen,
            authlog: stored.authlog,
            eventlog_bookmark: stored.eventlog_bookmark,
            unified_cursor: stored.unified_cursor,
            tally: Tally::from_records(stored.buckets),
            dirty: false,
        }
    }

    /// The counts.
    pub(crate) fn tally(&self) -> &Tally {
        &self.tally
    }

    /// Whether anything is waiting to be written.
    #[cfg(test)]
    pub(crate) fn is_dirty(&self) -> bool {
        self.dirty
    }

    /// Removes stored sources when they are no longer wanted.
    pub(crate) fn strip_sources(&mut self) {
        self.dirty |= self.tally.strip_sources();
    }

    /// Counts one classified event. Returns whether it counted.
    pub(super) fn record(
        &mut self,
        at: i64,
        event: Classified,
        now: OffsetDateTime,
        with_sources: bool,
    ) -> bool {
        let counted = self
            .tally
            .record(at, event, now.unix_timestamp(), with_sources);
        self.dirty |= counted;
        counted
    }

    /// Drops the counts that left the retention window.
    pub(super) fn prune(&mut self, now: OffsetDateTime) {
        let held = self.tally.len();
        self.tally.prune(now.unix_timestamp());
        self.dirty |= self.tally.len() != held;
    }

    /// Writes the state when it changed. A failed write keeps the state dirty for the next pass.
    pub(crate) fn save(&mut self) -> io::Result<()> {
        if !self.dirty {
            return Ok(());
        }
        let Some(path) = &self.path else {
            self.dirty = false;
            return Ok(());
        };
        let stored = Stored {
            version: FORMAT_VERSION,
            journal_cursor: self.journal_cursor.clone(),
            seen: self.seen.clone(),
            authlog: self.authlog.clone(),
            eventlog_bookmark: self.eventlog_bookmark,
            unified_cursor: self.unified_cursor,
            buckets: self.tally.records(),
        };
        write_atomic(
            path,
            &serde_json::to_vec(&stored).map_err(io::Error::other)?,
        )?;
        self.dirty = false;
        Ok(())
    }
}

fn read_stored(path: &Path) -> Option<Stored> {
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(MAX_FILE_BYTES)
        .read_to_end(&mut bytes)
        .ok()?;
    let stored: Stored = serde_json::from_slice(&bytes).ok()?;
    (stored.version == FORMAT_VERSION).then_some(stored)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("state path has no directory"))?;
    let mut file = NamedTempFile::new_in(dir)?;
    file.write_all(bytes)?;
    file.persist(path).map_err(|error| error.error)?;
    Ok(())
}
