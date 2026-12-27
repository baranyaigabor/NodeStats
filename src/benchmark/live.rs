//! The live record of a running load test.
//!
//! While a stress run measures, it writes a small record next to its results, once every few seconds:
//! the phase, the elapsed time, the burst and the throttle point found so far and the last
//! [`LIVE_WINDOW_POINTS`] seconds of the signals. The `benchmark` section reads the record and
//! delivers it as `live`, so the desktop app and the server can draw the run while it goes on. The
//! record belongs to one run: [`LiveFile`] removes it when the run ends, however it ends, and a
//! record that stopped being refreshed is ignored.

use super::{
    model::{CaseKind, RunMode},
    scratch::create_private_dir,
    stress::Series,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

/// The most points of the signals a live record carries. Older seconds are left out.
pub(crate) const LIVE_WINDOW_POINTS: usize = 300;
const LIVE_FILE: &str = "live.json";
const STALE_AFTER: Duration = Duration::from_secs(30);
const MAX_LIVE_BYTES: u64 = 256 * 1024;

/// Which part of the run the record describes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LivePhase {
    Load,
    CoolDown,
}

/// The reference speed and the throttle point of one workload, as far as the run knows them.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LiveWorkload {
    pub case: CaseKind,
    pub unit: String,
    /// The median of the first ten seconds, which the throttle point is measured against.
    pub burst: f64,
    /// The second since the load started after which the speed stayed under 90% of the burst, once
    /// that is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_to_throttle_seconds: Option<u32>,
}

/// The state of a running load test.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LiveReport {
    pub run_id: String,
    pub mode: RunMode,
    pub phase: LivePhase,
    pub started_at: String,
    pub updated_at: String,
    /// Seconds since the load started, the cool-down included.
    pub elapsed_seconds: u32,
    /// The length of the load phase the run was asked for.
    pub planned_load_seconds: u32,
    /// The seconds between the load start and the first point of `series`.
    pub window_start_seconds: u32,
    pub workloads: Vec<LiveWorkload>,
    pub series: Series,
}

/// The place of the live record of one run. Dropping it removes the record.
#[derive(Debug)]
pub(crate) struct LiveFile {
    root: PathBuf,
    path: PathBuf,
}

impl LiveFile {
    /// The record below the benchmark directory `root`.
    pub(super) fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            path: path_in(root),
        }
    }

    /// Replaces the record atomically. A record that cannot be written is skipped, because the
    /// live view is a convenience and must never disturb the run.
    pub(super) fn publish(&self, report: &LiveReport) {
        let _ = write_record(&self.root, &self.path, report);
    }
}

/// Replaces the record at `path`, below the private directory `root`, in one step.
pub(super) fn write_record(
    root: &Path,
    path: &Path,
    record: &impl Serialize,
) -> std::io::Result<()> {
    create_private_dir(root)?;
    let mut temporary = tempfile::NamedTempFile::new_in(root)?;
    serde_json::to_writer(&mut temporary, record)?;
    temporary.persist(path).map_err(|failure| failure.error)?;
    Ok(())
}

/// The record at `path`, or `None` when there is none, when it was not refreshed for `stale_after` or when it is
/// not a record of this shape.
pub(super) fn read_record<T: DeserializeOwned>(path: &Path, stale_after: Duration) -> Option<T> {
    let file = File::open(path).ok()?;
    let age = SystemTime::now().duration_since(file.metadata().ok()?.modified().ok()?);
    if age.is_ok_and(|age| age > stale_after) {
        return None;
    }
    let mut text = String::new();
    file.take(MAX_LIVE_BYTES).read_to_string(&mut text).ok()?;
    serde_json::from_str(&text).ok()
}

impl Drop for LiveFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// The path of the live record below the benchmark directory `root`.
pub(super) fn path_in(root: &Path) -> PathBuf {
    root.join(LIVE_FILE)
}

/// The record of the run that is measuring right now, or `None` when no record exists or its last
/// refresh is older than the time a running load test needs to refresh it.
pub(super) fn read(path: &Path) -> Option<LiveReport> {
    read_record(path, STALE_AFTER)
}
