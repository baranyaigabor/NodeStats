//! The live record of a running speed test: `network-live.json` in the benchmark directory.
//!
//! The record is replaced atomically while the test measures, and it is removed when the run ends, however it ends:
//! the [`LiveFile`] removes it on drop, which also runs when a phase returns an error or unwinds. A record whose last
//! refresh is old is ignored, so a crashed run never shows as running.

use super::wire::NetworkLive;
use crate::benchmark::scratch::create_private_dir;
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

/// The file name in the benchmark directory.
pub(crate) const LIVE_FILE: &str = "network-live.json";
const STALE_AFTER: Duration = Duration::from_secs(10);
const MAX_LIVE_BYTES: u64 = 256 * 1024;

/// The place of the live record of one run. Dropping it removes the record.
#[derive(Debug)]
pub(crate) struct LiveFile {
    root: PathBuf,
    path: PathBuf,
}

impl LiveFile {
    /// The record below the benchmark directory `root`.
    pub(crate) fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            path: root.join(LIVE_FILE),
        }
    }

    /// Replaces the record. A record that cannot be written is skipped: the live view must never disturb a run.
    pub(crate) fn publish(&self, live: &NetworkLive) {
        let _ = self.write(live);
    }

    fn write(&self, live: &NetworkLive) -> std::io::Result<()> {
        create_private_dir(&self.root)?;
        let mut temporary = tempfile::NamedTempFile::new_in(&self.root)?;
        serde_json::to_writer(&mut temporary, live)?;
        temporary
            .persist(&self.path)
            .map_err(|failure| failure.error)?;
        Ok(())
    }
}

impl Drop for LiveFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// The record of the run that is measuring right now, or `None` when there is none or it is stale.
pub(crate) fn read(path: &Path) -> Option<NetworkLive> {
    let file = File::open(path).ok()?;
    let age = SystemTime::now().duration_since(file.metadata().ok()?.modified().ok()?);
    if age.is_ok_and(|age| age > STALE_AFTER) {
        return None;
    }
    let mut text = String::new();
    file.take(MAX_LIVE_BYTES).read_to_string(&mut text).ok()?;
    serde_json::from_str(&text).ok()
}

#[cfg(test)]
mod tests {
    use super::super::wire::Phase;
    use super::*;

    fn record(run_id: &str) -> NetworkLive {
        NetworkLive {
            run_id: run_id.into(),
            provider: None,
            phase: Phase::Ping,
            started_at: "2026-12-25T10:00:00Z".into(),
            updated_at: "2026-12-25T10:00:00Z".into(),
            elapsed_ms: 0,
            current_mbps: None,
            ping_ms: None,
            loaded_ping_ms: None,
            active_streams: 0,
            bytes_transferred: 0,
            is_warmup: false,
            samples: Vec::new(),
        }
    }

    #[test]
    fn the_record_is_written_read_and_removed_on_drop() {
        let dir = tempfile::tempdir().unwrap();
        let file = LiveFile::new(dir.path());
        file.publish(&record("run-a"));
        let path = dir.path().join(LIVE_FILE);
        assert_eq!(read(&path).unwrap().run_id, "run-a");
        file.publish(&record("run-b"));
        assert_eq!(
            read(&path).unwrap().run_id,
            "run-b",
            "a refresh replaces the record"
        );
        drop(file);
        assert!(!path.exists(), "the run end removes the record");
    }

    #[test]
    fn a_record_that_is_not_valid_is_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(LIVE_FILE);
        fs::write(&path, "{not json").unwrap();
        assert!(read(&path).is_none());
        assert!(read(&dir.path().join("missing.json")).is_none());
    }
}
