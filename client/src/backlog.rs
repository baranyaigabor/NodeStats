//! Local outage backlog: append-only gzip segments buffered on disk when live uploads fail.
//!
//! Only `at` and `metrics` are persisted (never tasks, commands, workload control or sections).
//! Segments are immutable once sent, authenticated with the node credential via
//! `POST /api/monitor/samples/backfill`, and tied to one node ID so re-pairing clears them.

use crate::{AccessCredentials, ReportingSample, check_monitor_response, config, monitor_request};
use flate2::{Compression, bufread::GzDecoder, write::GzEncoder};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{self, Cursor, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;
use time::OffsetDateTime;

/// Directory name inside the agent state directory holding backlog segments and metadata.
pub(crate) const BACKLOG_DIR: &str = "backlog";
const NODE_META_FILE: &str = "node.json";
const SEGMENT_SUFFIX: &str = ".ndjson.gz";
const BACKFILL_ROUTE: &str = "samples/backfill";

const MAX_SEGMENT_ID_LEN: usize = 128;
const MAX_SAMPLES_PER_SEGMENT: usize = 60;
const MAX_METRICS_PER_SAMPLE: usize = 4096;
const MAX_BACKFILL_BYTES: usize = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES: u64 = 16 * 1024;
const MAX_RETRY_AFTER: Duration = Duration::from_secs(300);
const LOG_COOLDOWN: Duration = Duration::from_secs(60);

const DEFAULT_ENQUEUE_INTERVAL: Duration = Duration::from_secs(10);
const DEFAULT_SEGMENT_DURATION: Duration = Duration::from_secs(300);
const DEFAULT_MAX_AGE: Duration = Duration::from_secs(86_400);
const DEFAULT_MAX_FUTURE: Duration = Duration::from_secs(60);
const DEFAULT_MIN_FREE_BYTES: u64 = 500 * 1024 * 1024;
const DEFAULT_DRAIN_INTERVAL: Duration = Duration::from_secs(2);
const DEFAULT_BACKOFF_MIN: Duration = Duration::from_secs(2);
const DEFAULT_BACKOFF_MAX: Duration = Duration::from_secs(60);
const DEFAULT_NOT_FOUND_RETRY: Duration = Duration::from_secs(3600);

/// Returns whether a failed live upload is safe to buffer locally.
///
/// Errors that happen *after* the request body may have been transmitted (`Io`, `BadStatus`,
/// `BadHeader`, `TooManyRedirects`, etc.) are ambiguous and must be dropped to avoid double
/// counting on the server (Trap #1).
pub(crate) fn should_buffer_error(error: &ureq::Error) -> bool {
    match error {
        ureq::Error::Status(429 | 500..=599, _) => true,
        ureq::Error::Status(_, _) => false,
        ureq::Error::Transport(transport) => matches!(
            transport.kind(),
            ureq::ErrorKind::Dns
                | ureq::ErrorKind::ConnectionFailed
                | ureq::ErrorKind::ProxyConnect
                | ureq::ErrorKind::ProxyUnauthorized
        ),
    }
}

/// Deletes the entire `<state dir>/backlog/` directory (used when pairing again).
pub(crate) fn clear(state_dir: &Path) {
    let dir = state_dir.join(BACKLOG_DIR);
    match fs::remove_dir_all(&dir) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => eprintln!("Failed to clear backlog directory: {error}"),
    }
}

/// Summary attached to live samples while buffered segments remain.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BacklogStatus {
    pub pending_segments: usize,
    pub pending_samples: usize,
    #[serde(
        with = "time::serde::rfc3339::option",
        skip_serializing_if = "Option::is_none"
    )]
    pub oldest_at: Option<OffsetDateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uploading: Option<bool>,
}

/// One sample as stored on disk and sent in `POST /api/monitor/samples/backfill`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub(crate) struct BackfillSample {
    #[serde(with = "time::serde::rfc3339")]
    pub at: OffsetDateTime,
    pub metrics: Vec<Value>,
}

impl BackfillSample {
    /// Extracts strictly `{ at, metrics }` from a live [`ReportingSample`].
    ///
    /// Returns `None` if `at` cannot be parsed or `metrics` is empty / exceeds schema limits.
    pub(crate) fn from_reporting(sample: &ReportingSample) -> Option<Self> {
        let (at, raw_metrics) = match sample {
            ReportingSample::Native(native) => {
                let mut metrics = Vec::with_capacity(native.metrics.len());
                for metric in &native.metrics {
                    metrics.push(serde_json::to_value(metric).ok()?);
                }
                (native.at, metrics)
            }
            ReportingSample::Desktop(value) => {
                let at_text = value.get("at")?.as_str()?;
                let at =
                    OffsetDateTime::parse(at_text, &time::format_description::well_known::Rfc3339)
                        .ok()?;
                let metrics = value.get("metrics")?.as_array()?.clone();
                (at, metrics)
            }
        };
        if raw_metrics.is_empty() || raw_metrics.len() > MAX_METRICS_PER_SAMPLE {
            return None;
        }
        let metrics = dedupe_metrics_by_key(raw_metrics);
        (!metrics.is_empty()).then_some(Self { at, metrics })
    }
}

fn dedupe_metrics_by_key(raw_metrics: Vec<Value>) -> Vec<Value> {
    let mut seen = HashSet::with_capacity(raw_metrics.len());
    let mut out = Vec::with_capacity(raw_metrics.len());
    for metric in raw_metrics {
        let Some(key) = metric.get("key").and_then(Value::as_str) else {
            continue;
        };
        if seen.insert(key.to_owned()) {
            out.push(metric);
        }
    }
    out
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodeMeta {
    node_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackfillRequest<'a> {
    segment_id: &'a str,
    samples: &'a [BackfillSample],
}

#[derive(Deserialize)]
struct BackfillResponse {
    status: String,
    #[serde(default)]
    stored: u64,
    #[serde(default)]
    duplicate: u64,
    #[serde(default)]
    rejected: u64,
}

#[derive(Clone, Debug)]
struct SegmentMeta {
    id: String,
    path: PathBuf,
    bytes: u64,
    sample_count: usize,
    first_at: OffsetDateTime,
    last_at: OffsetDateTime,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Tuning {
    pub enqueue_interval: Duration,
    pub segment_duration: Duration,
    pub max_age: Duration,
    pub max_future: Duration,
    pub min_free_bytes: u64,
    pub drain_interval: Duration,
    pub backoff_min: Duration,
    pub backoff_max: Duration,
    pub not_found_retry: Duration,
}

impl Default for Tuning {
    fn default() -> Self {
        Self {
            enqueue_interval: DEFAULT_ENQUEUE_INTERVAL,
            segment_duration: DEFAULT_SEGMENT_DURATION,
            max_age: DEFAULT_MAX_AGE,
            max_future: DEFAULT_MAX_FUTURE,
            min_free_bytes: DEFAULT_MIN_FREE_BYTES,
            drain_interval: DEFAULT_DRAIN_INTERVAL,
            backoff_min: DEFAULT_BACKOFF_MIN,
            backoff_max: DEFAULT_BACKOFF_MAX,
            not_found_retry: DEFAULT_NOT_FOUND_RETRY,
        }
    }
}

/// Reports free bytes on the filesystem containing `dir`.
pub(crate) trait SpaceProbe {
    fn available(&self, dir: &Path) -> Option<u64>;
}

struct FsSpaceProbe;

impl SpaceProbe for FsSpaceProbe {
    fn available(&self, dir: &Path) -> Option<u64> {
        let target = if dir.exists() { dir } else { dir.parent()? };
        fs2::available_space(target).ok()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DrainOutcome {
    Idle,
    Sent,
    Dropped,
    PausedNotFound,
    RetryLater,
}

pub(crate) struct Backlog {
    dir: PathBuf,
    node_id: String,
    settings: config::BacklogSettings,
    tuning: Tuning,
    space: Box<dyn SpaceProbe>,
    segments: Vec<SegmentMeta>,
    active_id: Option<String>,
    node_meta_written: bool,
    last_enqueued: Option<Instant>,
    next_drain_at: Option<Instant>,
    backoff: Option<Duration>,
    not_found_paused: bool,
    gzip_enabled: bool,
    last_disk_log: Option<Instant>,
    last_space_log: Option<Instant>,
    last_drain_log: Option<Instant>,
    last_not_found_log: Option<Instant>,
}

impl Backlog {
    /// Opens (or prepares) the backlog store under `<state_dir>/backlog/` for `node_id`.
    ///
    /// Never returns an error: any filesystem issue is logged and leaves live reporting unaffected.
    pub(crate) fn open(state_dir: &Path, node_id: &str, settings: config::BacklogSettings) -> Self {
        Self::open_with(
            state_dir,
            node_id,
            settings,
            Tuning::default(),
            Box::new(FsSpaceProbe),
            OffsetDateTime::now_utc(),
        )
    }

    pub(crate) fn open_with(
        state_dir: &Path,
        node_id: &str,
        settings: config::BacklogSettings,
        tuning: Tuning,
        space: Box<dyn SpaceProbe>,
        now_utc: OffsetDateTime,
    ) -> Self {
        let mut store = Self {
            dir: state_dir.join(BACKLOG_DIR),
            node_id: node_id.to_owned(),
            settings,
            tuning,
            space,
            segments: Vec::new(),
            active_id: None,
            node_meta_written: false,
            last_enqueued: None,
            next_drain_at: None,
            backoff: None,
            not_found_paused: false,
            gzip_enabled: true,
            last_disk_log: None,
            last_space_log: None,
            last_drain_log: None,
            last_not_found_log: None,
        };
        store.load_existing(now_utc);
        store
    }

    /// Updates runtime settings from reloaded `config.toml` / `desktop-settings.toml`.
    pub(crate) fn apply_settings(
        &mut self,
        settings: config::BacklogSettings,
        now_utc: OffsetDateTime,
    ) {
        self.settings = settings;
        self.prune(now_utc);
    }

    /// Small status object attached to live samples while buffered segments remain.
    pub(crate) fn status(&self) -> Option<BacklogStatus> {
        if self.segments.is_empty() {
            return None;
        }
        let pending_samples = self
            .segments
            .iter()
            .map(|segment| segment.sample_count)
            .sum();
        let oldest_at = self.segments.iter().map(|segment| segment.first_at).min();
        Some(BacklogStatus {
            pending_segments: self.segments.len(),
            pending_samples,
            oldest_at,
            uploading: Some(!self.not_found_paused),
        })
    }

    /// Appends a live sample to the backlog after a safe-to-buffer upload failure.
    ///
    /// Enforces `enabled`, the 10-second throttle, `< 500 MB` free space, 5-minute / 60-sample
    /// segment rotation, 24-hour age cap, and `max_mb` eviction. Never fails the caller.
    pub(crate) fn record_sample(&mut self, sample: &ReportingSample) -> bool {
        let Some(entry) = BackfillSample::from_reporting(sample) else {
            return false;
        };
        self.enqueue(entry, Instant::now(), OffsetDateTime::now_utc())
    }

    pub(crate) fn enqueue(
        &mut self,
        sample: BackfillSample,
        now_instant: Instant,
        now_utc: OffsetDateTime,
    ) -> bool {
        if !self.settings.enabled {
            return false;
        }
        if sample.metrics.is_empty() || sample.metrics.len() > MAX_METRICS_PER_SAMPLE {
            return false;
        }
        if let Some(previous) = self.last_enqueued
            && now_instant.duration_since(previous) < self.tuning.enqueue_interval
        {
            return false;
        }
        if let Some(cutoff) = checked_sub(now_utc, self.tuning.max_age)
            && sample.at < cutoff
        {
            return false;
        }
        if let Some(limit) = checked_add(now_utc, self.tuning.max_future)
            && sample.at > limit
        {
            return false;
        }
        if let Some(free) = self.space.available(&self.dir)
            && free < self.tuning.min_free_bytes
        {
            self.log_space_warning(free, now_instant);
            return false;
        }
        if let Err(error) = self.ensure_dir_and_meta() {
            self.log_disk_error("preparing backlog directory", &error, now_instant);
            return false;
        }

        let encoded = match encode_gzip_member(&sample) {
            Ok(bytes) => bytes,
            Err(error) => {
                self.log_disk_error("encoding backlog sample", &error, now_instant);
                return false;
            }
        };

        let reuse_active = self.active_id.as_deref().and_then(|id| {
            let meta = self.segments.iter().find(|segment| segment.id == id)?;
            let age = (sample.at - meta.first_at).unsigned_abs();
            (meta.sample_count < MAX_SAMPLES_PER_SEGMENT
                && sample.at >= meta.first_at
                && age < self.tuning.segment_duration)
                .then_some(meta.id.clone())
        });

        let segment_id = match reuse_active {
            Some(id) => id,
            None => match generate_segment_id(now_utc) {
                Ok(id) => id,
                Err(error) => {
                    self.log_disk_error("generating backlog segment ID", &error, now_instant);
                    return false;
                }
            },
        };
        let path = self.dir.join(format!("{segment_id}{SEGMENT_SUFFIX}"));
        let is_new = self.segments.iter().all(|segment| segment.id != segment_id);

        if let Err(error) = append_private(&path, &encoded) {
            self.log_disk_error("writing backlog segment", &error, now_instant);
            return false;
        }

        if is_new {
            self.segments.push(SegmentMeta {
                id: segment_id.clone(),
                path,
                bytes: encoded.len() as u64,
                sample_count: 1,
                first_at: sample.at,
                last_at: sample.at,
            });
            self.active_id = Some(segment_id);
        } else if let Some(meta) = self
            .segments
            .iter_mut()
            .find(|segment| segment.id == segment_id)
        {
            meta.bytes = meta.bytes.saturating_add(encoded.len() as u64);
            meta.sample_count += 1;
            if sample.at < meta.first_at {
                meta.first_at = sample.at;
            }
            if sample.at > meta.last_at {
                meta.last_at = sample.at;
            }
        }
        self.last_enqueued = Some(now_instant);
        self.prune(now_utc);
        true
    }

    /// Uploads at most one pending segment (newest first) if pacing and backoff allow.
    ///
    /// Called only after a live sample succeeded so live reporting always has priority.
    /// Never returns an error or exits on HTTP 4xx (Trap #2).
    pub(crate) fn drain_one(
        &mut self,
        http: &ureq::Agent,
        server: &str,
        authorization: &str,
        access: Option<&AccessCredentials>,
    ) -> DrainOutcome {
        self.drain_one_at(
            http,
            server,
            authorization,
            access,
            Instant::now(),
            OffsetDateTime::now_utc(),
        )
    }

    pub(crate) fn drain_one_at(
        &mut self,
        http: &ureq::Agent,
        server: &str,
        authorization: &str,
        access: Option<&AccessCredentials>,
        now_instant: Instant,
        now_utc: OffsetDateTime,
    ) -> DrainOutcome {
        self.prune(now_utc);
        if self.segments.is_empty() {
            return DrainOutcome::Idle;
        }
        if let Some(deadline) = self.next_drain_at
            && now_instant < deadline
        {
            return DrainOutcome::Idle;
        }

        let Some(index) = self.newest_segment_index() else {
            return DrainOutcome::Idle;
        };
        let segment = self.segments[index].clone();
        // Seal this segment permanently before transmitting so later outage samples never append
        // to a segmentId that the server may have already recorded in monitor_backfill_receipt.
        if self.active_id.as_deref() == Some(segment.id.as_str()) {
            self.active_id = None;
        }

        let samples = match read_and_recover_segment(&segment.path) {
            SegmentRead::Ok(samples) => samples,
            SegmentRead::EmptyOrCorrupt => {
                self.remove_segment_by_id(&segment.id);
                return DrainOutcome::Dropped;
            }
            SegmentRead::IoError(error) => {
                self.log_disk_error("reading backlog segment", &error, now_instant);
                self.schedule_backoff(None, now_instant);
                return DrainOutcome::RetryLater;
            }
        };

        let body = match serde_json::to_vec(&BackfillRequest {
            segment_id: &segment.id,
            samples: &samples,
        }) {
            Ok(bytes) => bytes,
            Err(error) => {
                eprintln!(
                    "Dropping unreadable backlog segment {}: {error}",
                    segment.id
                );
                self.remove_segment_by_id(&segment.id);
                return DrainOutcome::Dropped;
            }
        };
        if body.len() > MAX_BACKFILL_BYTES {
            eprintln!(
                "Dropping oversized backlog segment {} ({} bytes > {} byte limit).",
                segment.id,
                body.len(),
                MAX_BACKFILL_BYTES
            );
            self.remove_segment_by_id(&segment.id);
            self.next_drain_at = Some(now_instant + self.tuning.drain_interval);
            return DrainOutcome::Dropped;
        }

        let outcome = self.send_backfill(http, server, authorization, access, &body);
        match outcome.map_err(|error| *error) {
            Ok(response) => {
                if let Err(error) = check_monitor_response(&response) {
                    self.log_drain_warning(
                        &format!("Backlog upload blocked: {error}"),
                        now_instant,
                    );
                    self.schedule_backoff(None, now_instant);
                    return DrainOutcome::RetryLater;
                }
                if let Ok(result) = serde_json::from_reader::<_, BackfillResponse>(
                    response.into_reader().take(MAX_RESPONSE_BYTES),
                ) && (result.status == "accepted" || result.status == "duplicate")
                    && result.rejected > 0
                {
                    eprintln!(
                        "Backlog segment {} {}: {} stored, {} duplicate, {} rejected.",
                        segment.id, result.status, result.stored, result.duplicate, result.rejected
                    );
                }
                self.remove_segment_by_id(&segment.id);
                self.backoff = None;
                self.not_found_paused = false;
                self.next_drain_at = Some(now_instant + self.tuning.drain_interval);
                DrainOutcome::Sent
            }
            Err(ureq::Error::Status(code @ (400 | 413), _)) => {
                eprintln!("Dropping backlog segment {} after HTTP {code}.", segment.id);
                self.remove_segment_by_id(&segment.id);
                self.backoff = None;
                self.next_drain_at = Some(now_instant + self.tuning.drain_interval);
                DrainOutcome::Dropped
            }
            Err(ureq::Error::Status(404, _)) => {
                self.not_found_paused = true;
                self.backoff = None;
                self.next_drain_at = Some(now_instant + self.tuning.not_found_retry);
                if self.last_not_found_log.is_none_or(|last| {
                    now_instant.duration_since(last) >= self.tuning.not_found_retry
                }) {
                    eprintln!(
                        "Server does not support sample backfill yet (HTTP 404). Keeping backlog and retrying in {}s.",
                        self.tuning.not_found_retry.as_secs()
                    );
                    self.last_not_found_log = Some(now_instant);
                }
                DrainOutcome::PausedNotFound
            }
            Err(ureq::Error::Status(429, response)) => {
                let retry_after = parse_retry_after(&response);
                self.log_drain_warning(
                    "Backlog upload rate limited (HTTP 429). Backing off.",
                    now_instant,
                );
                self.schedule_backoff(retry_after, now_instant);
                DrainOutcome::RetryLater
            }
            Err(ureq::Error::Status(status, _)) => {
                self.log_drain_warning(
                    &format!(
                        "Backlog upload failed (HTTP {status}). Keeping segment and backing off."
                    ),
                    now_instant,
                );
                self.schedule_backoff(None, now_instant);
                DrainOutcome::RetryLater
            }
            Err(ureq::Error::Transport(error)) => {
                self.log_drain_warning(
                    &format!("Backlog upload interrupted ({error}). Backing off."),
                    now_instant,
                );
                self.schedule_backoff(None, now_instant);
                DrainOutcome::RetryLater
            }
        }
    }

    fn send_backfill(
        &mut self,
        http: &ureq::Agent,
        server: &str,
        authorization: &str,
        access: Option<&AccessCredentials>,
        body: &[u8],
    ) -> Result<ureq::Response, Box<ureq::Error>> {
        let request = || {
            monitor_request(http, server, BACKFILL_ROUTE, access)
                .set("Authorization", authorization)
                .set("Content-Type", "application/json")
        };
        if self.gzip_enabled && body.len() >= 1024 {
            let mut compressed = Vec::with_capacity(body.len() / 2);
            let mut encoder = GzEncoder::new(&mut compressed, Compression::fast());
            let encoded = encoder.write_all(body).and_then(|()| encoder.finish());
            if encoded.is_ok() && compressed.len() < body.len() {
                match request()
                    .set("Content-Encoding", "gzip")
                    .send_bytes(&compressed)
                {
                    Err(ureq::Error::Status(415, _)) => self.gzip_enabled = false,
                    result => return result.map_err(Box::new),
                }
            }
        }
        request().send_bytes(body).map_err(Box::new)
    }

    fn load_existing(&mut self, now_utc: OffsetDateTime) {
        let entries = match fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return,
            Err(error) => {
                eprintln!("Could not read backlog directory: {error}");
                return;
            }
        };

        let meta_path = self.dir.join(NODE_META_FILE);
        match read_node_meta(&meta_path) {
            MetaRead::Match(stored_id) if stored_id == self.node_id => {
                self.node_meta_written = true;
            }
            MetaRead::Match(_) => {
                eprintln!("Backlog belongs to a different node ID; clearing stored segments.");
                self.wipe_contents();
                self.node_meta_written = false;
                return;
            }
            MetaRead::Corrupt => {
                eprintln!("Backlog node metadata is invalid; clearing stored segments.");
                self.wipe_contents();
                self.node_meta_written = false;
                return;
            }
            MetaRead::Missing => {
                // If orphaned segments exist with no node metadata, clear them rather than risk
                // replaying another node's readings.
                let has_segments = fs::read_dir(&self.dir)
                    .ok()
                    .into_iter()
                    .flatten()
                    .flatten()
                    .any(|entry| {
                        entry
                            .file_name()
                            .to_string_lossy()
                            .ends_with(SEGMENT_SUFFIX)
                    });
                if has_segments {
                    eprintln!("Backlog is missing node metadata; clearing orphaned segments.");
                    self.wipe_contents();
                }
                return;
            }
        }

        for entry in entries.flatten() {
            let path = entry.path();
            let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if file_name == NODE_META_FILE {
                continue;
            }
            let Some(segment_id) = file_name.strip_suffix(SEGMENT_SUFFIX) else {
                continue;
            };
            if !is_valid_segment_id(segment_id) {
                eprintln!("Removing backlog file with invalid segment ID: {file_name}");
                let _ = fs::remove_file(&path);
                continue;
            }
            match read_and_recover_segment(&path) {
                SegmentRead::Ok(samples) => {
                    let bytes = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
                    let first_at = samples.iter().map(|s| s.at).min().unwrap();
                    let last_at = samples.iter().map(|s| s.at).max().unwrap();
                    self.segments.push(SegmentMeta {
                        id: segment_id.to_owned(),
                        path,
                        bytes,
                        sample_count: samples.len(),
                        first_at,
                        last_at,
                    });
                }
                SegmentRead::EmptyOrCorrupt => {
                    let _ = fs::remove_file(&path);
                }
                SegmentRead::IoError(error) => {
                    eprintln!("Skipping unreadable backlog segment {segment_id}: {error}");
                }
            }
        }

        // Never resume appending into an existing segment after restart: it may already have been
        // received by the server before a crash.
        self.active_id = None;
        self.prune(now_utc);
    }

    fn wipe_contents(&mut self) {
        self.segments.clear();
        self.active_id = None;
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                let _ = fs::remove_file(&path);
            }
        }
    }

    fn ensure_dir_and_meta(&mut self) -> io::Result<()> {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        builder.mode(0o700);
        builder.create(&self.dir)?;

        if !self.node_meta_written {
            let path = self.dir.join(NODE_META_FILE);
            let mut temp = NamedTempFile::new_in(&self.dir)?;
            serde_json::to_writer(
                &mut temp,
                &NodeMeta {
                    node_id: self.node_id.clone(),
                },
            )?;
            #[cfg(unix)]
            fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o600))?;
            temp.as_file().sync_all()?;
            temp.persist(&path).map_err(|error| error.error)?;
            self.node_meta_written = true;
        }
        Ok(())
    }

    fn prune(&mut self, now_utc: OffsetDateTime) {
        if let Some(cutoff) = checked_sub(now_utc, self.tuning.max_age) {
            let expired: Vec<String> = self
                .segments
                .iter()
                .filter(|segment| segment.last_at < cutoff)
                .map(|segment| segment.id.clone())
                .collect();
            for id in expired {
                self.remove_segment_by_id(&id);
            }
        }

        let mut total_bytes: u64 = self.segments.iter().map(|segment| segment.bytes).sum();
        while total_bytes > self.settings.max_bytes && !self.segments.is_empty() {
            let Some(oldest_index) = self
                .segments
                .iter()
                .enumerate()
                .min_by(|(_, a), (_, b)| (a.first_at, &a.id).cmp(&(b.first_at, &b.id)))
                .map(|(index, _)| index)
            else {
                break;
            };
            let removed = self.segments.remove(oldest_index);
            if self.active_id.as_deref() == Some(removed.id.as_str()) {
                self.active_id = None;
            }
            total_bytes = total_bytes.saturating_sub(removed.bytes);
            let _ = fs::remove_file(&removed.path);
        }
    }

    fn newest_segment_index(&self) -> Option<usize> {
        self.segments
            .iter()
            .enumerate()
            .max_by(|(_, a), (_, b)| {
                (a.last_at, a.first_at, &a.id).cmp(&(b.last_at, b.first_at, &b.id))
            })
            .map(|(index, _)| index)
    }

    fn remove_segment_by_id(&mut self, id: &str) {
        if let Some(pos) = self.segments.iter().position(|segment| segment.id == id) {
            let removed = self.segments.remove(pos);
            if self.active_id.as_deref() == Some(removed.id.as_str()) {
                self.active_id = None;
            }
            if let Err(error) = fs::remove_file(&removed.path)
                && error.kind() != io::ErrorKind::NotFound
            {
                eprintln!("Failed to remove backlog segment {}: {error}", removed.id);
            }
        }
    }

    fn schedule_backoff(&mut self, retry_after: Option<Duration>, now_instant: Instant) {
        let next = match self.backoff {
            None => self.tuning.backoff_min,
            Some(prev) => prev.saturating_mul(2).min(self.tuning.backoff_max),
        };
        let delay = retry_after
            .map(|server_delay| server_delay.clamp(self.tuning.backoff_min, MAX_RETRY_AFTER))
            .unwrap_or(next);
        self.backoff = Some(next);
        self.next_drain_at = Some(now_instant + delay);
    }

    fn log_disk_error(&mut self, action: &str, error: &io::Error, now: Instant) {
        if self
            .last_disk_log
            .is_none_or(|last| now.duration_since(last) >= LOG_COOLDOWN)
        {
            eprintln!("Backlog write skipped while {action}: {error}");
            self.last_disk_log = Some(now);
        }
    }

    fn log_space_warning(&mut self, free_bytes: u64, now: Instant) {
        if self
            .last_space_log
            .is_none_or(|last| now.duration_since(last) >= LOG_COOLDOWN)
        {
            eprintln!(
                "Backlog paused: only {} MB free (minimum {} MB required).",
                free_bytes / (1024 * 1024),
                self.tuning.min_free_bytes / (1024 * 1024)
            );
            self.last_space_log = Some(now);
        }
    }

    fn log_drain_warning(&mut self, message: &str, now: Instant) {
        if self
            .last_drain_log
            .is_none_or(|last| now.duration_since(last) >= LOG_COOLDOWN)
        {
            eprintln!("{message}");
            self.last_drain_log = Some(now);
        }
    }
}

enum MetaRead {
    Missing,
    Match(String),
    Corrupt,
}

fn read_node_meta(path: &Path) -> MetaRead {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return MetaRead::Missing,
        Err(_) => return MetaRead::Corrupt,
    };
    match serde_json::from_reader::<_, NodeMeta>(file.take(1024)) {
        Ok(meta) if !meta.node_id.is_empty() => MetaRead::Match(meta.node_id),
        _ => MetaRead::Corrupt,
    }
}

fn is_valid_segment_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_SEGMENT_ID_LEN
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn generate_segment_id(now_utc: OffsetDateTime) -> io::Result<String> {
    let mut random = [0u8; 8];
    SystemRandom::new()
        .fill(&mut random)
        .map_err(|_| io::Error::other("random generator unavailable"))?;
    let unix = now_utc.unix_timestamp().max(0);
    let mut hex = String::with_capacity(16);
    for byte in random {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    Ok(format!("seg_{unix}_{hex}"))
}

fn encode_gzip_member(sample: &BackfillSample) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    {
        let mut encoder = GzEncoder::new(&mut out, Compression::fast());
        serde_json::to_writer(&mut encoder, sample)?;
        encoder.write_all(b"\n")?;
        encoder.finish()?;
    }
    Ok(out)
}

fn append_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.flush()
}

enum SegmentRead {
    Ok(Vec<BackfillSample>),
    EmptyOrCorrupt,
    IoError(io::Error),
}

/// Reads concatenated gzip members from `path`.
///
/// If a damaged tail is found after at least one valid sample, the file is truncated to the last
/// valid member boundary and logged. If no valid sample can be recovered, the file is deleted.
fn read_and_recover_segment(path: &Path) -> SegmentRead {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) => return SegmentRead::IoError(error),
    };
    let (samples, valid_offset, damaged) = decode_members(&bytes);
    if samples.is_empty() {
        eprintln!(
            "Deleting corrupt backlog segment {}.",
            path.file_name().and_then(|n| n.to_str()).unwrap_or("?")
        );
        let _ = fs::remove_file(path);
        return SegmentRead::EmptyOrCorrupt;
    }
    if damaged || valid_offset < bytes.len() {
        eprintln!(
            "Truncating damaged tail of backlog segment {} ({} -> {} bytes, {} samples kept).",
            path.file_name().and_then(|n| n.to_str()).unwrap_or("?"),
            bytes.len(),
            valid_offset,
            samples.len()
        );
        if let Ok(file) = OpenOptions::new().write(true).open(path) {
            let _ = file.set_len(valid_offset as u64);
        }
    }
    SegmentRead::Ok(samples)
}

fn decode_members(bytes: &[u8]) -> (Vec<BackfillSample>, usize, bool) {
    let mut cursor = Cursor::new(bytes);
    let mut samples = Vec::new();
    let mut valid_offset = 0usize;
    let mut damaged = false;
    while (cursor.position() as usize) < bytes.len() {
        if samples.len() >= MAX_SAMPLES_PER_SEGMENT {
            break;
        }
        let mut line = Vec::new();
        let read_result = {
            let mut decoder = GzDecoder::new(&mut cursor);
            decoder
                .by_ref()
                .take(MAX_BACKFILL_BYTES as u64 + 1)
                .read_to_end(&mut line)
        };
        if read_result.is_err() || line.len() > MAX_BACKFILL_BYTES {
            damaged = true;
            break;
        }
        match serde_json::from_slice::<BackfillSample>(line.trim_ascii()) {
            Ok(sample) if !sample.metrics.is_empty() => {
                samples.push(sample);
                valid_offset = cursor.position() as usize;
            }
            _ => {
                damaged = true;
                break;
            }
        }
    }
    (samples, valid_offset, damaged)
}

fn parse_retry_after(response: &ureq::Response) -> Option<Duration> {
    response
        .header("Retry-After")
        .and_then(|value| value.trim().parse::<u64>().ok())
        .map(Duration::from_secs)
}

fn checked_sub(now: OffsetDateTime, duration: Duration) -> Option<OffsetDateTime> {
    time::Duration::try_from(duration)
        .ok()
        .and_then(|delta| now.checked_sub(delta))
}

fn checked_add(now: OffsetDateTime, duration: Duration) -> Option<OffsetDateTime> {
    time::Duration::try_from(duration)
        .ok()
        .and_then(|delta| now.checked_add(delta))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        io::{BufRead, BufReader},
        net::TcpListener,
        sync::{Arc, Mutex},
        thread,
    };

    struct FixedSpace(Option<u64>);

    impl SpaceProbe for FixedSpace {
        fn available(&self, _dir: &Path) -> Option<u64> {
            self.0
        }
    }

    fn sample_at(at: OffsetDateTime, cpu: f64) -> BackfillSample {
        BackfillSample {
            at,
            metrics: vec![json!({
                "key": "cpu.usage",
                "label": "CPU",
                "unit": "%",
                "value": cpu,
                "group": "cpu",
            })],
        }
    }

    fn base_time() -> OffsetDateTime {
        OffsetDateTime::from_unix_timestamp(1_766_577_600).unwrap()
    }

    fn fast_tuning(min_free_bytes: u64) -> Tuning {
        Tuning {
            enqueue_interval: Duration::from_secs(10),
            segment_duration: Duration::from_secs(300),
            max_age: Duration::from_secs(86_400),
            max_future: Duration::from_secs(60),
            min_free_bytes,
            drain_interval: Duration::from_millis(50),
            backoff_min: Duration::from_millis(50),
            backoff_max: Duration::from_millis(200),
            not_found_retry: Duration::from_secs(3600),
        }
    }

    #[derive(Clone)]
    struct RecordedRequest {
        method: String,
        path: String,
        auth: Option<String>,
        body: Value,
    }

    struct MockServer {
        origin: String,
        requests: Arc<Mutex<Vec<RecordedRequest>>>,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl MockServer {
        fn start<F>(handler: F) -> Self
        where
            F: Fn(&RecordedRequest) -> (u16, &'static str, Vec<(&'static str, &'static str)>)
                + Send
                + 'static,
        {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let requests = Arc::new(Mutex::new(Vec::new()));
            let log = Arc::clone(&requests);
            let handle = thread::spawn(move || {
                for stream in listener.incoming().flatten() {
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut request_line = String::new();
                    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
                        continue;
                    }
                    let mut parts = request_line.split_whitespace();
                    let method = parts.next().unwrap_or_default().to_owned();
                    let path = parts.next().unwrap_or_default().to_owned();
                    if method == "SHUTDOWN" {
                        break;
                    }
                    let mut content_length = 0usize;
                    let mut auth = None;
                    let mut gzip = false;
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).unwrap_or(0) == 0 {
                            break;
                        }
                        let trimmed = line.trim_end_matches(['\r', '\n']);
                        if trimmed.is_empty() {
                            break;
                        }
                        if let Some((name, value)) = trimmed.split_once(':') {
                            if name.eq_ignore_ascii_case("content-length") {
                                content_length = value.trim().parse().unwrap_or(0);
                            } else if name.eq_ignore_ascii_case("authorization") {
                                auth = Some(value.trim().to_owned());
                            } else if name.eq_ignore_ascii_case("content-encoding") {
                                gzip = value.trim().eq_ignore_ascii_case("gzip");
                            }
                        }
                    }
                    let mut raw_body = vec![0u8; content_length];
                    let _ = reader.read_exact(&mut raw_body);
                    let decoded = if gzip {
                        let mut out = Vec::new();
                        GzDecoder::new(Cursor::new(raw_body.as_slice()))
                            .read_to_end(&mut out)
                            .unwrap();
                        out
                    } else {
                        raw_body
                    };
                    let body: Value = serde_json::from_slice(&decoded).unwrap_or(Value::Null);
                    let req = RecordedRequest {
                        method,
                        path,
                        auth,
                        body,
                    };
                    let (status, resp_body, headers) = handler(&req);
                    log.lock().unwrap().push(req);
                    let mut writer = stream;
                    let _ = write!(
                        writer,
                        "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
                        resp_body.len()
                    );
                    for (name, value) in headers {
                        let _ = write!(writer, "{name}: {value}\r\n");
                    }
                    let _ = write!(writer, "\r\n{resp_body}");
                    let _ = writer.flush();
                }
            });
            Self {
                origin: format!("http://127.0.0.1:{port}"),
                requests,
                handle: Some(handle),
            }
        }
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            if let Ok(mut stream) =
                std::net::TcpStream::connect(self.origin.trim_start_matches("http://"))
            {
                let _ = stream.write_all(b"SHUTDOWN / HTTP/1.1\r\n\r\n");
            }
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    #[test]
    fn extracts_only_at_and_metrics_and_validates_segment_ids() {
        let desktop = ReportingSample::Desktop(json!({
            "at": "2026-12-24T12:00:00Z",
            "metrics": [
                {"key": "cpu.usage", "label": "CPU", "unit": "%", "value": 40.0, "group": "cpu"},
                {"key": "cpu.usage", "label": "CPU dup", "unit": "%", "value": 99.0, "group": "cpu"}
            ],
            "tasks": {"processes": [{"pid": 1}]},
            "workloadControl": {"result": {}},
            "sections": {"workloads": {}},
            "backlog": {"pendingSegments": 1, "pendingSamples": 2}
        }));
        let extracted = BackfillSample::from_reporting(&desktop).unwrap();
        let wire = serde_json::to_value(&extracted).unwrap();
        assert_eq!(wire.as_object().unwrap().len(), 2);
        assert!(wire.get("at").is_some());
        assert_eq!(wire["metrics"].as_array().unwrap().len(), 1);
        assert_eq!(wire["metrics"][0]["value"], 40.0);

        let id = generate_segment_id(base_time()).unwrap();
        assert!(is_valid_segment_id(&id));
        assert!(!is_valid_segment_id(""));
        assert!(!is_valid_segment_id("../evil"));
        assert!(!is_valid_segment_id("seg with space"));
    }

    #[test]
    fn buffers_only_safe_errors_and_drops_ambiguous_post_send_errors() {
        let resp_429: ureq::Response = "HTTP/1.1 429 Too Many Requests\r\n\r\n".parse().unwrap();
        let resp_503: ureq::Response = "HTTP/1.1 503 Unavailable\r\n\r\n".parse().unwrap();
        let resp_400: ureq::Response = "HTTP/1.1 400 Bad Request\r\n\r\n".parse().unwrap();
        assert!(should_buffer_error(&ureq::Error::Status(429, resp_429)));
        assert!(should_buffer_error(&ureq::Error::Status(503, resp_503)));
        assert!(!should_buffer_error(&ureq::Error::Status(400, resp_400)));

        // Real transport errors produced by ureq:
        // 1. Closed local port -> ConnectionFailed (safe to buffer, body never sent).
        let unused = TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = unused.local_addr().unwrap().port();
        drop(unused);
        let http = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(2))
            .build();
        let conn_err = http
            .post(&format!(
                "http://127.0.0.1:{closed_port}/api/monitor/samples"
            ))
            .send_bytes(b"{}")
            .unwrap_err();
        assert_eq!(conn_err.kind(), ureq::ErrorKind::ConnectionFailed);
        assert!(should_buffer_error(&conn_err));

        // 2. Server closes socket immediately after reading request -> Io (ambiguous, must drop).
        let drop_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let drop_port = drop_listener.local_addr().unwrap().port();
        let drop_thread = thread::spawn(move || {
            if let Ok((mut stream, _)) = drop_listener.accept() {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
            }
        });
        let io_err = http
            .post(&format!("http://127.0.0.1:{drop_port}/api/monitor/samples"))
            .send_bytes(b"{}")
            .unwrap_err();
        let _ = drop_thread.join();
        assert_eq!(io_err.kind(), ureq::ErrorKind::Io);
        assert!(!should_buffer_error(&io_err));

        // 3. Server sends malformed status line after receiving request -> BadStatus (must drop).
        let bad_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let bad_port = bad_listener.local_addr().unwrap().port();
        let bad_thread = thread::spawn(move || {
            if let Ok((mut stream, _)) = bad_listener.accept() {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(b"NOT_HTTP\r\n\r\n");
            }
        });
        let bad_err = http
            .post(&format!("http://127.0.0.1:{bad_port}/api/monitor/samples"))
            .send_bytes(b"{}")
            .unwrap_err();
        let _ = bad_thread.join();
        assert_eq!(bad_err.kind(), ureq::ErrorKind::BadStatus);
        assert!(!should_buffer_error(&bad_err));
    }

    #[test]
    fn replays_two_hour_outage_newest_first_with_exact_throttle_and_caps() {
        let dir = tempfile::tempdir().unwrap();
        let start_utc = base_time();
        let start_inst = Instant::now();
        let settings = config::BacklogSettings::default();
        let mut store = Backlog::open_with(
            dir.path(),
            "node-1",
            settings,
            fast_tuning(0),
            Box::new(FixedSpace(Some(10 * 1024 * 1024 * 1024))),
            start_utc,
        );

        // Simulate 2 hours (7200s) sampled every 1s -> throttled to 1 every 10s = 720 samples.
        let mut accepted = 0usize;
        for sec in 0..7200u64 {
            let now_inst = start_inst + Duration::from_secs(sec);
            let now_utc = start_utc + time::Duration::seconds(sec as i64);
            if store.enqueue(sample_at(now_utc, (sec % 100) as f64), now_inst, now_utc) {
                accepted += 1;
            }
        }
        assert_eq!(accepted, 720);
        // 720 samples / 30 samples per 5-minute segment = 24 segments.
        let status = store.status().unwrap();
        assert_eq!(status.pending_segments, 24);
        assert_eq!(status.pending_samples, 720);
        assert_eq!(status.oldest_at, Some(start_utc));
        assert_eq!(status.uploading, Some(true));

        #[cfg(unix)]
        {
            for entry in fs::read_dir(dir.path().join(BACKLOG_DIR))
                .unwrap()
                .flatten()
            {
                let mode = fs::metadata(entry.path()).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600, "{:?} should be 0600", entry.path());
            }
        }

        let server = MockServer::start(|_| {
            (
                201,
                r#"{"status":"accepted","stored":30,"duplicate":0,"rejected":0}"#,
                vec![],
            )
        });
        let http = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(5))
            .build();
        let mut drain_clock = start_inst + Duration::from_secs(7205);
        let end_utc = start_utc + time::Duration::seconds(7205);
        let mut sent = 0usize;
        while store.status().is_some() {
            let outcome = store.drain_one_at(
                &http,
                &server.origin,
                "Bearer ns_test",
                None,
                drain_clock,
                end_utc,
            );
            assert_eq!(outcome, DrainOutcome::Sent);
            sent += 1;
            drain_clock += Duration::from_millis(60);
        }
        assert_eq!(sent, 24);
        assert!(store.status().is_none());

        let reqs = server.requests.lock().unwrap();
        assert_eq!(reqs.len(), 24);
        // Verify newest-first replay order and strict payload shape.
        let mut prev_first = None;
        let mut total_replayed = 0usize;
        for req in reqs.iter() {
            assert_eq!(req.method, "POST");
            assert_eq!(req.path, "/api/monitor/samples/backfill");
            assert_eq!(req.auth.as_deref(), Some("Bearer ns_test"));
            let samples = req.body["samples"].as_array().unwrap();
            assert!(!samples.is_empty() && samples.len() <= MAX_SAMPLES_PER_SEGMENT);
            for s in samples {
                assert_eq!(s.as_object().unwrap().len(), 2);
                assert!(s.get("at").is_some() && s.get("metrics").is_some());
            }
            let first = OffsetDateTime::parse(
                samples[0]["at"].as_str().unwrap(),
                &time::format_description::well_known::Rfc3339,
            )
            .unwrap();
            if let Some(prev) = prev_first {
                assert!(first < prev, "expected newest segment first");
            }
            prev_first = Some(first);
            total_replayed += samples.len();
        }
        assert_eq!(total_replayed, 720);
    }

    #[test]
    fn truncates_damaged_tail_and_deletes_corrupt_segment_on_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let now_utc = base_time();
        let now_inst = Instant::now();
        let mut store = Backlog::open_with(
            dir.path(),
            "node-1",
            config::BacklogSettings::default(),
            fast_tuning(0),
            Box::new(FixedSpace(Some(10 * 1024 * 1024 * 1024))),
            now_utc,
        );
        assert!(store.enqueue(sample_at(now_utc, 11.0), now_inst, now_utc));
        assert!(store.enqueue(
            sample_at(now_utc + time::Duration::seconds(10), 22.0),
            now_inst + Duration::from_secs(10),
            now_utc + time::Duration::seconds(10),
        ));
        let seg_path = store.segments[0].path.clone();
        let original_len = fs::metadata(&seg_path).unwrap().len();
        // Append partial garbage simulating a crash mid-write.
        let mut file = OpenOptions::new().append(true).open(&seg_path).unwrap();
        file.write_all(&[0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe])
            .unwrap();
        drop(file);

        // Also add a completely corrupt segment file.
        let bad_path = dir
            .path()
            .join(BACKLOG_DIR)
            .join("seg_123_deadbeefdeadbeef.ndjson.gz");
        fs::write(&bad_path, b"not gzip at all").unwrap();

        let reopened = Backlog::open_with(
            dir.path(),
            "node-1",
            config::BacklogSettings::default(),
            fast_tuning(0),
            Box::new(FixedSpace(Some(10 * 1024 * 1024 * 1024))),
            now_utc + time::Duration::seconds(20),
        );
        assert!(!bad_path.exists(), "corrupt segment must be deleted");
        assert_eq!(reopened.status().unwrap().pending_segments, 1);
        assert_eq!(reopened.status().unwrap().pending_samples, 2);
        assert_eq!(fs::metadata(&seg_path).unwrap().len(), original_len);
    }

    #[test]
    fn evicts_segments_older_than_24_hours_and_above_max_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let start_utc = base_time();
        let start_inst = Instant::now();
        let mut store = Backlog::open_with(
            dir.path(),
            "node-1",
            config::BacklogSettings::default(),
            fast_tuning(0),
            Box::new(FixedSpace(Some(10 * 1024 * 1024 * 1024))),
            start_utc,
        );

        // Add 3 segments spaced 6 minutes apart.
        for i in 0..3u64 {
            let at = start_utc + time::Duration::seconds((i * 360) as i64);
            assert!(store.enqueue(
                sample_at(at, i as f64),
                start_inst + Duration::from_secs(i * 360),
                at,
            ));
        }
        assert_eq!(store.segments.len(), 3);
        let newest_two_bytes = store.segments[1].bytes + store.segments[2].bytes;
        // Shrink max_bytes to fit exactly the two newest segments -> oldest evicted.
        store.apply_settings(
            config::BacklogSettings {
                enabled: true,
                max_bytes: newest_two_bytes,
            },
            start_utc + time::Duration::seconds(800),
        );
        assert_eq!(store.segments.len(), 2);
        assert_eq!(
            store.status().unwrap().oldest_at,
            Some(start_utc + time::Duration::seconds(360))
        );

        // Advance past 24 hours -> remaining segments evicted.
        store.prune(start_utc + time::Duration::seconds(86_400 + 800));
        assert!(store.status().is_none());
    }

    #[test]
    fn full_disk_and_read_only_state_dir_do_not_error() {
        let full_dir = tempfile::tempdir().unwrap();
        let now_utc = base_time();
        let now_inst = Instant::now();
        let mut full_store = Backlog::open_with(
            full_dir.path(),
            "node-1",
            config::BacklogSettings::default(),
            fast_tuning(500 * 1024 * 1024),
            Box::new(FixedSpace(Some(100 * 1024 * 1024))),
            now_utc,
        );
        assert!(!full_store.enqueue(sample_at(now_utc, 50.0), now_inst, now_utc));
        assert!(full_store.status().is_none());

        // Block creation of <state>/backlog by placing a regular file where the directory goes.
        let blocked_dir = tempfile::tempdir().unwrap();
        fs::write(blocked_dir.path().join(BACKLOG_DIR), b"not a directory").unwrap();
        let mut ro_store = Backlog::open_with(
            blocked_dir.path(),
            "node-1",
            config::BacklogSettings::default(),
            fast_tuning(0),
            Box::new(FixedSpace(Some(10 * 1024 * 1024 * 1024))),
            now_utc,
        );
        assert!(!ro_store.enqueue(sample_at(now_utc, 50.0), now_inst, now_utc));
        assert!(ro_store.status().is_none());
    }

    #[test]
    fn handles_404_hourly_retry_400_413_drop_and_429_backoff_without_exiting() {
        let dir = tempfile::tempdir().unwrap();
        let start_utc = base_time();
        let start_inst = Instant::now();
        let mut store = Backlog::open_with(
            dir.path(),
            "node-1",
            config::BacklogSettings::default(),
            fast_tuning(0),
            Box::new(FixedSpace(Some(10 * 1024 * 1024 * 1024))),
            start_utc,
        );
        for i in 0..4u64 {
            let at = start_utc + time::Duration::seconds((i * 360) as i64);
            assert!(store.enqueue(
                sample_at(at, i as f64),
                start_inst + Duration::from_secs(i * 360),
                at,
            ));
        }

        let http = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(5))
            .build();
        let now_utc = start_utc + time::Duration::seconds(2000);
        let mut now_inst = start_inst + Duration::from_secs(2000);

        // 404 keeps backlog and pauses for 1 hour.
        let server_404 = MockServer::start(|_| (404, r#"{"error":"not found"}"#, vec![]));
        assert_eq!(
            store.drain_one_at(
                &http,
                &server_404.origin,
                "Bearer ns",
                None,
                now_inst,
                now_utc
            ),
            DrainOutcome::PausedNotFound
        );
        assert_eq!(store.status().unwrap().pending_segments, 4);
        assert_eq!(store.status().unwrap().uploading, Some(false));
        assert_eq!(
            store.drain_one_at(
                &http,
                &server_404.origin,
                "Bearer ns",
                None,
                now_inst + Duration::from_secs(3599),
                now_utc
            ),
            DrainOutcome::Idle
        );

        // After 1 hour it retries. 400 drops one segment.
        now_inst += Duration::from_secs(3600);
        let server_400 = MockServer::start(|_| (400, r#"{"error":"bad"}"#, vec![]));
        assert_eq!(
            store.drain_one_at(
                &http,
                &server_400.origin,
                "Bearer ns",
                None,
                now_inst,
                now_utc
            ),
            DrainOutcome::Dropped
        );
        assert_eq!(store.status().unwrap().pending_segments, 3);

        // 413 drops one segment.
        now_inst += Duration::from_millis(60);
        let server_413 = MockServer::start(|_| (413, r#"{"error":"too large"}"#, vec![]));
        assert_eq!(
            store.drain_one_at(
                &http,
                &server_413.origin,
                "Bearer ns",
                None,
                now_inst,
                now_utc
            ),
            DrainOutcome::Dropped
        );
        assert_eq!(store.status().unwrap().pending_segments, 2);

        // 429 keeps segment and backs off.
        now_inst += Duration::from_millis(60);
        let server_429 = MockServer::start(|_| (429, r#"{"error":"slow down"}"#, vec![]));
        assert_eq!(
            store.drain_one_at(
                &http,
                &server_429.origin,
                "Bearer ns",
                None,
                now_inst,
                now_utc
            ),
            DrainOutcome::RetryLater
        );
        assert_eq!(store.status().unwrap().pending_segments, 2);
        assert_eq!(
            store.drain_one_at(
                &http,
                &server_429.origin,
                "Bearer ns",
                None,
                now_inst + Duration::from_millis(10),
                now_utc
            ),
            DrainOutcome::Idle
        );

        // 200 duplicate still deletes segment after final answer.
        now_inst += Duration::from_secs(1);
        let server_dup = MockServer::start(|_| {
            (
                200,
                r#"{"status":"duplicate","stored":0,"duplicate":1,"rejected":0}"#,
                vec![],
            )
        });
        assert_eq!(
            store.drain_one_at(
                &http,
                &server_dup.origin,
                "Bearer ns",
                None,
                now_inst,
                now_utc
            ),
            DrainOutcome::Sent
        );
        assert_eq!(store.status().unwrap().pending_segments, 1);
        assert_eq!(store.status().unwrap().uploading, Some(true));
    }

    #[test]
    fn clears_backlog_on_repair_and_node_id_change() {
        let dir = tempfile::tempdir().unwrap();
        let now_utc = base_time();
        let now_inst = Instant::now();
        let mut store = Backlog::open_with(
            dir.path(),
            "node-old",
            config::BacklogSettings::default(),
            fast_tuning(0),
            Box::new(FixedSpace(Some(10 * 1024 * 1024 * 1024))),
            now_utc,
        );
        assert!(store.enqueue(sample_at(now_utc, 33.0), now_inst, now_utc));
        assert_eq!(store.status().unwrap().pending_segments, 1);

        // Opening with a different node ID wipes old segments.
        let new_node = Backlog::open_with(
            dir.path(),
            "node-new",
            config::BacklogSettings::default(),
            fast_tuning(0),
            Box::new(FixedSpace(Some(10 * 1024 * 1024 * 1024))),
            now_utc,
        );
        assert!(new_node.status().is_none());

        // Explicit clear() removes the entire backlog directory.
        let mut store2 = Backlog::open_with(
            dir.path(),
            "node-new",
            config::BacklogSettings::default(),
            fast_tuning(0),
            Box::new(FixedSpace(Some(10 * 1024 * 1024 * 1024))),
            now_utc,
        );
        assert!(store2.enqueue(sample_at(now_utc, 44.0), now_inst, now_utc));
        clear(dir.path());
        assert!(!dir.path().join(BACKLOG_DIR).exists());
    }

    #[test]
    fn disabled_config_stops_buffering_new_samples() {
        let dir = tempfile::tempdir().unwrap();
        let now_utc = base_time();
        let now_inst = Instant::now();
        let mut store = Backlog::open_with(
            dir.path(),
            "node-1",
            config::BacklogSettings {
                enabled: false,
                max_bytes: 64 * 1024 * 1024,
            },
            fast_tuning(0),
            Box::new(FixedSpace(Some(10 * 1024 * 1024 * 1024))),
            now_utc,
        );
        assert!(!store.enqueue(sample_at(now_utc, 12.0), now_inst, now_utc));
        assert!(store.status().is_none());
    }

    #[test]
    fn seals_active_segment_on_drain_attempt_and_keeps_segment_on_401_403_422() {
        let dir = tempfile::tempdir().unwrap();
        let start_utc = base_time();
        let start_inst = Instant::now();
        let mut store = Backlog::open_with(
            dir.path(),
            "node-1",
            config::BacklogSettings::default(),
            fast_tuning(0),
            Box::new(FixedSpace(Some(10 * 1024 * 1024 * 1024))),
            start_utc,
        );
        assert!(store.enqueue(sample_at(start_utc, 10.0), start_inst, start_utc));
        let first_id = store.segments[0].id.clone();

        let http = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(5))
            .build();
        let server_403 = MockServer::start(|_| (403, r#"{"error":"forbidden"}"#, vec![]));
        assert_eq!(
            store.drain_one_at(
                &http,
                &server_403.origin,
                "Bearer ns",
                None,
                start_inst + Duration::from_secs(1),
                start_utc + time::Duration::seconds(1)
            ),
            DrainOutcome::RetryLater
        );
        assert_eq!(store.status().unwrap().pending_segments, 1);

        // Next outage sample within the same 5-minute window must get a fresh segmentId.
        let next_utc = start_utc + time::Duration::seconds(15);
        assert!(store.enqueue(
            sample_at(next_utc, 20.0),
            start_inst + Duration::from_secs(15),
            next_utc
        ));
        assert_eq!(store.status().unwrap().pending_segments, 2);
        assert!(store.segments.iter().any(|s| s.id != first_id));

        let server_422 = MockServer::start(|_| (422, r#"{"error":"unprocessable"}"#, vec![]));
        assert_eq!(
            store.drain_one_at(
                &http,
                &server_422.origin,
                "Bearer ns",
                None,
                start_inst + Duration::from_secs(20),
                next_utc
            ),
            DrainOutcome::RetryLater
        );
        assert_eq!(store.status().unwrap().pending_segments, 2);
    }

    #[cfg(unix)]
    #[test]
    fn chmod_read_only_state_dir_skips_writes_gracefully() {
        let dir = tempfile::tempdir().unwrap();
        let ro_path = dir.path().join("ro");
        fs::create_dir(&ro_path).unwrap();
        fs::set_permissions(&ro_path, fs::Permissions::from_mode(0o555)).unwrap();

        let now_utc = base_time();
        let now_inst = Instant::now();
        let mut store = Backlog::open_with(
            &ro_path,
            "node-1",
            config::BacklogSettings::default(),
            fast_tuning(0),
            Box::new(FixedSpace(Some(10 * 1024 * 1024 * 1024))),
            now_utc,
        );
        let enqueued = store.enqueue(sample_at(now_utc, 55.0), now_inst, now_utc);
        let is_root = fs::metadata(&ro_path).is_ok() && unsafe { libc::geteuid() } == 0;
        if !is_root {
            assert!(!enqueued);
            assert!(store.status().is_none());
        }
        fs::set_permissions(&ro_path, fs::Permissions::from_mode(0o755)).unwrap();
    }
}
