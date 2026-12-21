//! The results and the run lock of the benchmark, kept in the agent state directory.

use super::{
    live::{self, LiveFile, LiveReport},
    model::Report,
    scratch::{create_private_dir, sweep},
};
use fs2::FileExt;
use std::{
    fmt, fs,
    fs::File,
    io::{self, Read},
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

/// How many finished runs are kept. Older results are deleted.
pub(crate) const MAX_STORED_RESULTS: usize = 20;
/// The longest run id, in characters.
pub(crate) const MAX_RUN_ID_LEN: usize = 64;
const MAX_RESULT_BYTES: u64 = 1 << 20;
const MAX_SCANNED_FILES: usize = 100;
const RESULT_EXTENSION: &str = "json";
const TEMPORARY_PREFIX: &str = ".tmp";
const LOCK_ATTEMPTS: u32 = 10;
const LOCK_RETRY_DELAY: Duration = Duration::from_millis(25);

/// Why a run id is refused.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct InvalidRunId;

impl fmt::Display for InvalidRunId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "a run id has 1 to {MAX_RUN_ID_LEN} letters, digits, dashes or underscores"
        )
    }
}

impl std::error::Error for InvalidRunId {}

/// Accepts an id that is safe to use as a file name.
pub(crate) fn validate_run_id(run_id: &str) -> Result<(), InvalidRunId> {
    let valid = !run_id.is_empty()
        && run_id.len() <= MAX_RUN_ID_LEN
        && run_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if valid { Ok(()) } else { Err(InvalidRunId) }
}

/// Held while a run is in progress. Dropping it, or the process dying, releases the lock.
#[derive(Debug)]
pub(crate) struct RunLock {
    _file: File,
}

/// The benchmark directory below the agent state directory.
#[derive(Clone, Debug)]
pub(crate) struct Store {
    root: PathBuf,
}

impl Store {
    pub(crate) fn new(state_dir: &Path) -> Self {
        Self {
            root: state_dir.join("benchmark"),
        }
    }

    /// The directory the disk test writes into.
    pub(super) fn scratch_root(&self) -> PathBuf {
        self.root.join("scratch")
    }

    /// The place the live record of a run is written to. Dropping it removes the record.
    pub(super) fn live_file(&self) -> LiveFile {
        LiveFile::new(&self.root)
    }

    /// The live record of the run that is measuring right now, when there is one.
    pub(crate) fn live(&self) -> Option<LiveReport> {
        live::read(&live::path_in(&self.root))
    }

    fn results_dir(&self) -> PathBuf {
        self.root.join("results")
    }

    fn result_path(&self, run_id: &str) -> PathBuf {
        self.results_dir()
            .join(format!("{run_id}.{RESULT_EXTENSION}"))
    }

    /// Takes the exclusive run lock, or returns `None` while another run holds it.
    ///
    /// A process that is being spawned on another thread briefly shares the descriptor of a lock
    /// that was just released, so a refusal is confirmed a few times before it is reported.
    pub(crate) fn lock(&self) -> io::Result<Option<RunLock>> {
        for attempt in 1..=LOCK_ATTEMPTS {
            if let Some(lock) = self.try_lock()? {
                return Ok(Some(lock));
            }
            if attempt < LOCK_ATTEMPTS {
                thread::sleep(LOCK_RETRY_DELAY);
            }
        }
        Ok(None)
    }

    fn try_lock(&self) -> io::Result<Option<RunLock>> {
        create_private_dir(&self.root)?;
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(self.root.join("run.lock"))?;
        match file.try_lock_exclusive() {
            Ok(()) => Ok(Some(RunLock { _file: file })),
            Err(error) if error.raw_os_error() == fs2::lock_contended_error().raw_os_error() => {
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    /// Removes what a crashed or killed run left behind, unless a run is in progress. Returns the
    /// number of removed scratch directories.
    pub(crate) fn sweep_when_idle(&self) -> usize {
        match self.lock() {
            Ok(Some(lock)) => self.sweep(&lock),
            Ok(None) | Err(_) => 0,
        }
    }

    /// Removes the leftovers of earlier runs. The lock proves no run is in progress.
    pub(super) fn sweep(&self, _lock: &RunLock) -> usize {
        self.remove_temporary_results();
        let _ = fs::remove_file(live::path_in(&self.root));
        sweep(&self.scratch_root())
    }

    fn remove_temporary_results(&self) {
        let Ok(entries) = fs::read_dir(self.results_dir()) else {
            return;
        };
        for entry in entries.flatten() {
            if entry
                .file_name()
                .to_string_lossy()
                .starts_with(TEMPORARY_PREFIX)
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    /// The stored result of `run_id`, when there is one.
    pub(crate) fn load(&self, run_id: &str) -> Option<Report> {
        validate_run_id(run_id).ok()?;
        read_report(&self.result_path(run_id))
    }

    /// Stores a result atomically and deletes the oldest ones beyond [`MAX_STORED_RESULTS`].
    pub(super) fn save(&self, report: &Report) -> io::Result<()> {
        validate_run_id(&report.run_id).map_err(io::Error::other)?;
        let directory = self.results_dir();
        create_private_dir(&directory)?;
        let mut temporary = tempfile::NamedTempFile::new_in(&directory)?;
        serde_json::to_writer(&mut temporary, report)?;
        temporary.as_file().sync_all()?;
        temporary
            .persist(self.result_path(&report.run_id))
            .map_err(|failure| failure.error)?;
        self.prune();
        Ok(())
    }

    /// The most recently finished stored result.
    pub(crate) fn latest(&self) -> Option<Report> {
        self.reports().into_iter().next()
    }

    /// The stored results, newest first.
    pub(crate) fn reports(&self) -> Vec<Report> {
        let mut reports: Vec<Report> = self
            .result_files()
            .iter()
            .filter_map(|path| read_report(path))
            .collect();
        reports.sort_by(|left, right| {
            right
                .finished_at
                .cmp(&left.finished_at)
                .then_with(|| left.run_id.cmp(&right.run_id))
        });
        reports
    }

    fn result_files(&self) -> Vec<PathBuf> {
        let Ok(entries) = fs::read_dir(self.results_dir()) else {
            return Vec::new();
        };
        entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.extension().is_some_and(|ext| ext == RESULT_EXTENSION))
            .take(MAX_SCANNED_FILES)
            .collect()
    }

    fn prune(&self) {
        let surplus = self
            .reports()
            .into_iter()
            .skip(MAX_STORED_RESULTS)
            .map(|report| self.result_path(&report.run_id));
        for path in surplus {
            let _ = fs::remove_file(path);
        }
    }
}

fn read_report(path: &Path) -> Option<Report> {
    let mut text = String::new();
    File::open(path)
        .ok()?
        .take(MAX_RESULT_BYTES)
        .read_to_string(&mut text)
        .ok()?;
    serde_json::from_str(&text).ok()
}
