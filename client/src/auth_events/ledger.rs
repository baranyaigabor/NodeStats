//! The persisted state of the section: reading positions, recently seen entries and the counts.
//!
//! The state file lives in the agent state directory and is replaced atomically, so a restart
//! resumes after the last entry it counted and never counts one twice. It holds no user names or
//! addresses unless sources are enabled. An unreadable or foreign file is treated as empty state.

use super::{
    authlog::{Batch, Mark},
    classify::classify,
    journal::Entry,
    syslog::parse_line,
    tally::{Bucket, Tally},
};
use crate::section_wire::short_hash;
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
const MAX_SEEN: usize = 1024;
const SEEN_HASH_BYTES: usize = 8;
const MAX_MARKS: usize = 4;

#[derive(Default, Serialize, Deserialize)]
struct Stored {
    version: u8,
    journal_cursor: Option<String>,
    seen: VecDeque<String>,
    authlog: Vec<Mark>,
    buckets: Vec<Bucket>,
}

/// The reading positions and counts of the section.
#[derive(Debug, Default)]
pub(crate) struct Ledger {
    path: Option<PathBuf>,
    journal_cursor: Option<String>,
    seen: VecDeque<String>,
    authlog: Vec<Mark>,
    tally: Tally,
    dirty: bool,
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
            tally: Tally::from_records(stored.buckets),
            dirty: false,
        }
    }

    /// The journal cursor after the last entry counted.
    pub(crate) fn journal_cursor(&self) -> Option<&str> {
        self.journal_cursor.as_deref()
    }

    /// The position in the log file the log path pointed to at the last pass.
    pub(crate) fn authlog_mark(&self) -> Option<Mark> {
        self.authlog.last().copied()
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

    /// Counts journal entries, skipping those whose cursor was already seen. Returns how many counted.
    pub(crate) fn ingest_journal(
        &mut self,
        entries: &[Entry],
        now: OffsetDateTime,
        with_sources: bool,
    ) -> usize {
        let mut counted = 0;
        for entry in entries {
            let key = short_hash(entry.cursor.as_bytes(), SEEN_HASH_BYTES);
            if self.seen.contains(&key) {
                continue;
            }
            if self.seen.len() >= MAX_SEEN {
                self.seen.pop_front();
            }
            self.seen.push_back(key);
            counted += usize::from(self.count(
                entry.at,
                &entry.identifier,
                &entry.message,
                now,
                with_sources,
            ));
        }
        if let Some(last) = entries.last() {
            self.journal_cursor = Some(last.cursor.clone());
            self.dirty = true;
        }
        self.prune(now);
        counted
    }

    /// Counts the lines of a log pass, skipping those at or before a position already consumed.
    pub(crate) fn ingest_authlog(
        &mut self,
        batch: &Batch,
        now: OffsetDateTime,
        with_sources: bool,
    ) -> usize {
        let mut counted = 0;
        for line in &batch.lines {
            let consumed = self
                .authlog
                .iter()
                .any(|mark| mark.inode == line.inode && line.offset < mark.offset);
            if consumed {
                continue;
            }
            if let Some(parsed) = parse_line(&line.text, now) {
                counted += usize::from(self.count(
                    parsed.at,
                    parsed.identifier,
                    parsed.message,
                    now,
                    with_sources,
                ));
            }
        }
        let before = self.authlog.clone();
        for mark in &batch.marks {
            self.authlog.retain(|known| known.inode != mark.inode);
            self.authlog.push(*mark);
        }
        let excess = self.authlog.len().saturating_sub(MAX_MARKS);
        self.authlog.drain(..excess);
        self.dirty |= self.authlog != before;
        self.prune(now);
        counted
    }

    /// Removes stored sources when they are no longer wanted.
    pub(crate) fn strip_sources(&mut self) {
        self.dirty |= self.tally.strip_sources();
    }

    fn count(
        &mut self,
        at: i64,
        identifier: &str,
        message: &str,
        now: OffsetDateTime,
        with_sources: bool,
    ) -> bool {
        let counted = classify(identifier, message).is_some_and(|event| {
            self.tally
                .record(at, event, now.unix_timestamp(), with_sources)
        });
        self.dirty |= counted;
        counted
    }

    fn prune(&mut self, now: OffsetDateTime) {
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
