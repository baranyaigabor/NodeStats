//! The durable copy of the ledger in the private state directory.
//!
//! The file is rewritten as a whole through a temporary file in the same directory and an atomic
//! rename, so a crash leaves either the old or the new content and never a torn one. Reading is
//! defensive: a file that is too large, not JSON, of another version or empty of usable entries is
//! set aside as `control-ledger.json.corrupt` and the agent starts with an empty ledger instead of
//! refusing to start. Both directions are bounded.

use super::{Entry, Phase};
use crate::control::wire::is_uuid;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};
use tempfile::NamedTempFile;

/// The name of the ledger file in the state directory.
pub(crate) const FILE_NAME: &str = "control-ledger.json";
/// The name a file that cannot be used is moved to.
pub(crate) const CORRUPT_NAME: &str = "control-ledger.json.corrupt";

const VERSION: u32 = 1;
const MAX_READ_BYTES: u64 = 4 * 1024 * 1024;
const MAX_SAVED_BYTES: usize = 1024 * 1024;
const MAX_KIND_CHARS: usize = 64;
const MAX_REQUEST_ID_CHARS: usize = 128;
const EXPECTED_ENTRY_BYTES: usize = 512;

#[derive(Serialize)]
struct Saved<'a> {
    version: u32,
    entries: &'a [Entry],
}

#[derive(Deserialize)]
struct Loaded {
    version: u32,
    entries: Vec<Entry>,
}

/// The file the ledger keeps itself in.
pub(crate) struct Store {
    path: PathBuf,
    failing: AtomicBool,
}

impl Store {
    /// The store in `state_dir`, which has to exist.
    pub(crate) fn in_directory(state_dir: &Path) -> Self {
        Self {
            path: state_dir.join(FILE_NAME),
            failing: AtomicBool::new(false),
        }
    }

    /// The entries of the file, at most the newest `capacity` of them.
    ///
    /// Anything unusable in the file is dropped, a file that is unusable as a whole is set aside.
    pub(super) fn load(&self, capacity: usize) -> Vec<Entry> {
        let bytes = match read_limited(&self.path) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return Vec::new(),
            Err(error) => {
                self.set_aside(&format!("it could not be read ({error})"));
                return Vec::new();
            }
        };
        match serde_json::from_slice::<Loaded>(&bytes) {
            Ok(loaded) if loaded.version == VERSION => usable(loaded.entries, capacity),
            Ok(loaded) => {
                self.set_aside(&format!("it has the unknown version {}", loaded.version));
                Vec::new()
            }
            Err(error) => {
                self.set_aside(&format!("it is not a ledger ({error})"));
                Vec::new()
            }
        }
    }

    /// Writes `entries` to the file. A failure is reported once and never stops the agent.
    pub(super) fn save(&self, entries: &[Entry]) {
        match write(&self.path, &persisted(entries)) {
            Ok(()) => {
                if self.failing.swap(false, Ordering::Relaxed) {
                    eprintln!("Control channel: the command ledger is saved again.");
                }
            }
            Err(error) => {
                if !self.failing.swap(true, Ordering::Relaxed) {
                    eprintln!(
                        "Control channel: the command ledger could not be saved ({error}). \
                         A command the server delivers again after a restart may run again."
                    );
                }
            }
        }
    }

    fn set_aside(&self, reason: &str) {
        let target = self.path.with_file_name(CORRUPT_NAME);
        let outcome = if fs::rename(&self.path, target).is_ok() {
            format!(", it was set aside as {CORRUPT_NAME}")
        } else if fs::remove_file(&self.path).is_ok() {
            String::from(", it was removed")
        } else {
            String::new()
        };
        eprintln!(
            "Control channel: the command ledger file was not used because {reason}{outcome}."
        );
    }
}

fn read_limited(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut bytes = Vec::new();
    file.take(MAX_READ_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_READ_BYTES {
        return Err(io::Error::other("it is larger than a ledger can be"));
    }
    Ok(Some(bytes))
}

fn usable(entries: Vec<Entry>, capacity: usize) -> Vec<Entry> {
    let mut ids = HashSet::new();
    let mut request_ids = HashSet::new();
    let mut usable: Vec<Entry> = entries
        .into_iter()
        .filter_map(sanitized)
        .filter(|entry| {
            let fresh_request = entry
                .request_id
                .as_ref()
                .is_none_or(|request| request_ids.insert(request.clone()));
            ids.insert(entry.id.clone()) && fresh_request
        })
        .collect();
    let surplus = usable.len().saturating_sub(capacity);
    usable.drain(..surplus);
    usable
}

fn sanitized(mut entry: Entry) -> Option<Entry> {
    let sound = is_uuid(&entry.id)
        && entry.kind.chars().count() <= MAX_KIND_CHARS
        && entry
            .request_id
            .as_ref()
            .is_none_or(|request| request.chars().count() <= MAX_REQUEST_ID_CHARS);
    if !sound {
        return None;
    }
    entry.outcome = entry.outcome.map(|outcome| outcome.bounded());
    match (entry.phase, entry.outcome.is_some()) {
        (Phase::Finished, false) => None,
        (Phase::Accepted | Phase::Running, true) => {
            entry.outcome = None;
            Some(entry)
        }
        (Phase::Finished, true) | (Phase::Accepted | Phase::Running, false) => Some(entry),
    }
}

fn persisted(entries: &[Entry]) -> Vec<u8> {
    let mut view: Vec<Entry> = entries
        .iter()
        .cloned()
        .map(|mut entry| {
            if entry.stored {
                strip_output(&mut entry);
            }
            entry
        })
        .collect();
    let mut bytes = encode(&view);
    let mut next = 0;
    while bytes.len() > MAX_SAVED_BYTES && next < view.len() {
        let mut excess = bytes.len() - MAX_SAVED_BYTES;
        while excess > 0 && next < view.len() {
            excess = excess.saturating_sub(strip_output(&mut view[next]));
            next += 1;
        }
        bytes = encode(&view);
    }
    bytes
}

fn strip_output(entry: &mut Entry) -> usize {
    let Some(outcome) = entry.outcome.take() else {
        return 0;
    };
    let size = outcome
        .output
        .as_ref()
        .and_then(|output| serde_json::to_vec(output).ok())
        .map_or(0, |encoded| encoded.len());
    entry.outcome = Some(outcome.without_output());
    size
}

fn encode(entries: &[Entry]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(entries.len() * EXPECTED_ENTRY_BYTES);
    let saved = Saved {
        version: VERSION,
        entries,
    };
    if serde_json::to_writer(&mut bytes, &saved).is_err() {
        bytes.clear();
    }
    bytes
}

fn write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if bytes.is_empty() {
        return Err(io::Error::other("the ledger could not be encoded"));
    }
    let directory = path
        .parent()
        .ok_or_else(|| io::Error::other("the state path has no directory"))?;
    let mut file = NamedTempFile::new_in(directory)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|error| error.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::control::{
        outcome::Outcome,
        payload::{CleanupReport, ItemReport, ItemStatus},
        wire::{MAX_ERROR_CODE_CHARS, MAX_ERROR_MESSAGE_CHARS, MAX_LOG_CHARS},
    };

    fn id(number: usize) -> String {
        format!("00000000-0000-4000-8000-{number:012}")
    }

    fn entry(number: usize, phase: Phase, outcome: Option<Outcome>, stored: bool) -> Entry {
        Entry {
            id: id(number),
            request_id: Some(format!("request-{number}")),
            kind: String::from("workloadLogs"),
            executed: true,
            phase,
            outcome,
            stored,
        }
    }

    fn finished(number: usize) -> Entry {
        entry(number, Phase::Finished, Some(Outcome::succeeded()), false)
    }

    fn store() -> (tempfile::TempDir, Store) {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::in_directory(directory.path());
        (directory, store)
    }

    fn ids(entries: &[Entry]) -> Vec<String> {
        entries.iter().map(|entry| entry.id.clone()).collect()
    }

    #[test]
    fn an_entry_survives_a_save_and_a_load() {
        let (_directory, store) = store();
        let entries = vec![
            finished(1),
            entry(2, Phase::Running, None, false),
            entry(
                3,
                Phase::Finished,
                Some(Outcome::denied("readOnly", "no")),
                true,
            ),
        ];
        store.save(&entries);
        let loaded = store.load(8);
        assert_eq!(ids(&loaded), ids(&entries));
        assert_eq!(loaded[0].outcome, Some(Outcome::succeeded()));
        assert_eq!(loaded[1].phase, Phase::Running);
        assert!(loaded[2].stored);
        assert_eq!(loaded[0].request_id.as_deref(), Some("request-1"));
        assert_eq!(loaded[0].kind, "workloadLogs");
    }

    #[test]
    fn a_missing_file_is_an_empty_ledger() {
        let (directory, store) = store();
        assert!(store.load(8).is_empty());
        assert!(!directory.path().join(CORRUPT_NAME).exists());
    }

    #[test]
    fn only_the_newest_entries_within_the_capacity_are_loaded() {
        let (_directory, store) = store();
        store.save(&(1..=10).map(finished).collect::<Vec<_>>());
        assert_eq!(ids(&store.load(3)), [id(8), id(9), id(10)]);
    }

    #[test]
    fn a_stored_result_keeps_its_status_and_loses_its_logs() {
        let (_directory, store) = store();
        let logs = Outcome::succeeded_with_logs("line".into());
        store.save(&[
            entry(1, Phase::Finished, Some(logs.clone()), false),
            entry(2, Phase::Finished, Some(logs), true),
        ]);
        let loaded = store.load(8);
        assert_eq!(loaded[0].outcome.as_ref().unwrap().log_chars(), Some(4));
        assert_eq!(loaded[1].outcome.as_ref().unwrap().log_chars(), None);
        assert_eq!(
            loaded[1].outcome.as_ref().unwrap().status,
            Outcome::succeeded().status
        );
    }

    #[test]
    fn typed_payloads_of_an_unstored_result_survive_a_restart_and_a_stored_one_drops_them() {
        let (_directory, store) = store();
        let report = CleanupReport::new(
            false,
            vec![ItemReport {
                id: String::from("docker/local/_/image/web"),
                status: ItemStatus::Removed,
                attempts: 1,
                retryable: false,
                estimated_bytes: Some(10),
                reclaimed_bytes: Some(9),
                message: None,
            }],
        )
        .unwrap();
        let typed = Outcome::succeeded()
            .with_benchmark(serde_json::json!({"version": 1, "status": "completed"}))
            .with_cleanup(report);
        store.save(&[
            entry(1, Phase::Finished, Some(typed.clone()), false),
            entry(2, Phase::Finished, Some(typed.clone()), true),
        ]);
        let loaded = store.load(8);
        assert_eq!(loaded[0].outcome, Some(typed));
        assert_eq!(
            loaded[1].outcome,
            Some(Outcome::succeeded()),
            "a result the server stored is kept without its payload"
        );
    }

    #[test]
    fn a_ledger_written_before_the_typed_payloads_still_loads() {
        let (directory, store) = store();
        let old = serde_json::json!({
            "version": 1,
            "entries": [{
                "id": id(1),
                "requestId": null,
                "kind": "workloadLogs",
                "executed": true,
                "phase": "finished",
                "outcome": {
                    "status": "succeeded",
                    "output": {"logs": "old"},
                    "failure": null,
                },
                "stored": false,
            }],
        });
        std::fs::write(directory.path().join(FILE_NAME), old.to_string()).unwrap();
        let loaded = store.load(8);
        assert_eq!(loaded[0].outcome.as_ref().unwrap().log_chars(), Some(3));
    }

    #[test]
    fn a_file_that_is_not_a_ledger_is_set_aside_and_the_ledger_starts_empty() {
        let (directory, store) = store();
        fs::write(directory.path().join(FILE_NAME), b"{ this is not json").unwrap();
        assert!(store.load(8).is_empty());
        assert!(!directory.path().join(FILE_NAME).exists());
        assert!(directory.path().join(CORRUPT_NAME).exists());
        store.save(&[finished(1)]);
        assert_eq!(ids(&store.load(8)), [id(1)]);
    }

    #[test]
    fn a_ledger_of_another_version_is_set_aside() {
        let (directory, store) = store();
        fs::write(
            directory.path().join(FILE_NAME),
            br#"{"version":99,"entries":[]}"#,
        )
        .unwrap();
        assert!(store.load(8).is_empty());
        assert!(directory.path().join(CORRUPT_NAME).exists());
    }

    #[test]
    fn a_file_above_the_read_limit_is_set_aside_without_being_parsed() {
        let (directory, store) = store();
        let huge = vec![b' '; MAX_READ_BYTES as usize + 1];
        fs::write(directory.path().join(FILE_NAME), huge).unwrap();
        assert!(store.load(8).is_empty());
        assert!(directory.path().join(CORRUPT_NAME).exists());
    }

    #[test]
    fn entries_that_break_the_rules_are_dropped_and_the_rest_is_kept() {
        let (_directory, store) = store();
        let mut bad_id = finished(1);
        bad_id.id = String::from("not-a-uuid");
        let mut long_kind = finished(2);
        long_kind.kind = "k".repeat(MAX_KIND_CHARS + 1);
        let mut long_request = finished(3);
        long_request.request_id = Some("r".repeat(MAX_REQUEST_ID_CHARS + 1));
        let no_result = entry(4, Phase::Finished, None, false);
        let duplicate_id = finished(5);
        let mut duplicate_request = finished(6);
        duplicate_request.request_id = Some(String::from("request-5"));
        let keep = finished(7);
        store.save(&[
            bad_id,
            long_kind,
            long_request,
            no_result,
            duplicate_id.clone(),
            duplicate_id,
            duplicate_request,
            keep,
        ]);
        assert_eq!(ids(&store.load(16)), [id(5), id(7)]);
    }

    #[test]
    fn a_running_entry_never_carries_an_outcome_after_loading() {
        let (_directory, store) = store();
        store.save(&[entry(1, Phase::Running, Some(Outcome::succeeded()), false)]);
        assert_eq!(store.load(8)[0].outcome, None);
    }

    #[test]
    fn texts_read_from_the_file_are_cut_to_the_protocol_limits() {
        let (directory, store) = store();
        let document = serde_json::json!({
            "version": 1,
            "entries": [{
                "id": id(1),
                "requestId": null,
                "kind": "workloadLogs",
                "executed": true,
                "phase": "finished",
                "outcome": {
                    "status": "failed",
                    "output": { "logs": "x".repeat(MAX_LOG_CHARS * 3) },
                    "failure": { "code": "c".repeat(500), "message": "m".repeat(5000) }
                },
                "stored": false
            }]
        });
        fs::write(directory.path().join(FILE_NAME), document.to_string()).unwrap();
        let loaded = store.load(8);
        let outcome = loaded[0].outcome.as_ref().unwrap();
        assert_eq!(outcome.log_chars(), Some(MAX_LOG_CHARS));
        let failure = outcome.failure.as_ref().unwrap();
        assert_eq!(failure.code().chars().count(), MAX_ERROR_CODE_CHARS);
        assert_eq!(failure.message().chars().count(), MAX_ERROR_MESSAGE_CHARS);
    }

    #[test]
    fn the_saved_file_stays_below_its_budget_by_dropping_old_logs_first() {
        let (_directory, store) = store();
        let big = Outcome::succeeded_with_logs("y".repeat(MAX_LOG_CHARS));
        let entries: Vec<Entry> = (1..=200)
            .map(|number| entry(number, Phase::Finished, Some(big.clone()), false))
            .collect();
        store.save(&entries);
        let size = fs::metadata(&store.path).unwrap().len() as usize;
        assert!(size <= MAX_SAVED_BYTES, "{size} bytes");
        let loaded = store.load(256);
        assert_eq!(loaded.len(), 200);
        assert_eq!(loaded[0].outcome.as_ref().unwrap().log_chars(), None);
        assert_eq!(
            loaded[199].outcome.as_ref().unwrap().log_chars(),
            Some(MAX_LOG_CHARS)
        );
    }

    #[test]
    fn a_write_that_fails_is_survived_and_reported_once() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::in_directory(&directory.path().join("missing"));
        store.save(&[finished(1)]);
        assert!(store.failing.load(Ordering::Relaxed));
        store.save(&[finished(1)]);
        assert!(store.load(8).is_empty());
    }

    #[test]
    fn a_save_replaces_the_file_without_leaving_temporary_files() {
        let (directory, store) = store();
        store.save(&[finished(1)]);
        store.save(&[finished(1), finished(2)]);
        let names: Vec<_> = fs::read_dir(directory.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, [FILE_NAME]);
    }
}
