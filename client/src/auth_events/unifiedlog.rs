//! The macOS event source: authentication events of the unified log, read with `log show`.
//!
//! `log show` is slow, so every pass reads a bounded time range and a pass runs at most once a
//! minute. The query selects the sign in notifications of `loginwindow`, the failed authorizations
//! of `authd`, the outcome lines of `sshd`, `sudo`, `su` and `login`. The time of the last read,
//! kept in the ledger, starts the next one with a short overlap, and entries seen twice because of
//! the overlap are recognised and counted once. The first read covers a short time only, because
//! the log can not be read quickly for a whole day. Reading the log needs administrator rights;
//! without them the source is reported as denied.

pub(super) mod ndjson;

use super::{
    Backend, Coverage, Intake, Pass, SourceStatuses,
    ledger::Ledger,
    sessions::{Inventory, Lister},
};
use crate::{
    section_command::{self, Limits},
    section_wire::SourceStatus,
};
use ndjson::{LogEvent, parse_events};
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};
use time::OffsetDateTime;

const BUDGET: Duration = Duration::from_secs(30);
const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const FIRST_LOOKBACK_SECS: i64 = 15 * 60;
const MAX_LOOKBACK_SECS: i64 = 30 * 60;
const OVERLAP_SECS: i64 = 15;
#[cfg(target_os = "macos")]
const MIN_INTERVAL: Duration = Duration::from_secs(60);
const DENIED_MARKERS: [&str; 5] = [
    "not permitted",
    "permission",
    "privilege",
    "must be admin",
    "not allowed",
];
const PREDICATE: &str = concat!(
    r#"(process == "loginwindow" AND eventMessage CONTAINS "ess_notify_lw_session_")"#,
    r#" OR (process == "authd" AND eventMessage BEGINSWITH "Failed to authorize right")"#,
    r#" OR ((process == "sshd" OR process == "sshd-session") AND (eventMessage BEGINSWITH "Accepted ""#,
    r#" OR eventMessage BEGINSWITH "Failed " OR eventMessage BEGINSWITH "Invalid user "))"#,
    r#" OR (process == "sudo" AND (eventMessage CONTAINS "COMMAND=""#,
    r#" OR eventMessage CONTAINS "incorrect password" OR eventMessage CONTAINS "NOT in sudoers""#,
    r#" OR eventMessage CONTAINS "command not allowed"))"#,
    r#" OR process == "su" OR process == "login""#,
);

fn denied(stderr: &str) -> bool {
    let text = stderr.to_ascii_lowercase();
    DENIED_MARKERS.iter().any(|marker| text.contains(marker))
}

/// Reads the unified log.
pub(crate) struct UnifiedLog {
    tool: Vec<PathBuf>,
    sessions: Box<dyn Lister>,
    interval: Duration,
    last: Option<(Instant, Intake)>,
}

impl UnifiedLog {
    /// The standard location of `log` and the `who` session inventory.
    #[cfg(target_os = "macos")]
    pub(crate) fn system() -> Self {
        Self::new(
            vec![PathBuf::from("/usr/bin/log")],
            super::sessions::Who::system(),
            MIN_INTERVAL,
        )
    }

    /// A reader over the given `log` locations that runs at most once per `interval`.
    pub(crate) fn new(tool: Vec<PathBuf>, sessions: impl Lister, interval: Duration) -> Self {
        Self {
            tool,
            sessions: Box::new(sessions),
            interval,
            last: None,
        }
    }

    fn read(&self, ledger: &mut Ledger, pass: Pass) -> Result<(), SourceStatus> {
        let tool = self
            .tool
            .iter()
            .find(|path| path.is_file())
            .ok_or(SourceStatus::Unsupported)?;
        let started = pass.now.unix_timestamp();
        let since = ledger
            .unified_cursor()
            .map_or(started - FIRST_LOOKBACK_SECS, |cursor| {
                cursor.max(started - MAX_LOOKBACK_SECS)
            });
        let args = [
            "show".to_owned(),
            "--style".to_owned(),
            "ndjson".to_owned(),
            "--predicate".to_owned(),
            PREDICATE.to_owned(),
            "--start".to_owned(),
            format!("@{since}"),
        ];
        let outcome = section_command::run(
            tool.as_os_str(),
            &args,
            Limits::new(BUDGET, MAX_OUTPUT_BYTES),
        )
        .map_err(|_| SourceStatus::Unknown)?;
        if outcome.timed_out {
            return Err(SourceStatus::Unknown);
        }
        if outcome.code != Some(0) {
            return Err(if denied(&outcome.stderr_text()) {
                SourceStatus::Denied
            } else {
                SourceStatus::Unknown
            });
        }
        let events = parse_events(&String::from_utf8_lossy(&outcome.stdout));
        let cursor = if outcome.truncated {
            events.last().map_or(since, |event| event.at)
        } else {
            started - OVERLAP_SECS
        };
        ledger.ingest_unified(events, cursor, pass);
        Ok(())
    }
}

impl Backend for UnifiedLog {
    fn pull(&mut self, ledger: &mut Ledger, now: OffsetDateTime, with_sources: bool) -> Intake {
        if let Some((at, intake)) = self.last
            && at.elapsed() < self.interval
        {
            return intake;
        }
        let status = self
            .read(ledger, Pass { now, with_sources })
            .err()
            .unwrap_or(SourceStatus::Ok);
        let intake = Intake {
            coverage: if status == SourceStatus::Ok {
                Coverage::Unifiedlog
            } else {
                Coverage::None
            },
            status,
            sources: SourceStatuses {
                unifiedlog: Some(status),
                ..SourceStatuses::default()
            },
        };
        self.last = Some((Instant::now(), intake));
        intake
    }

    fn sessions(&self) -> Result<Inventory, SourceStatus> {
        self.sessions.list()
    }
}

impl Ledger {
    /// The time up to which the unified log was read.
    pub(crate) fn unified_cursor(&self) -> Option<i64> {
        self.unified_cursor
    }

    /// Counts the entries not seen before and moves the cursor forward to `cursor`. Returns how
    /// many entries counted.
    pub(crate) fn ingest_unified(
        &mut self,
        events: Vec<LogEvent>,
        cursor: i64,
        pass: Pass,
    ) -> usize {
        let mut counted = 0;
        for event in events {
            if self.first_sight(&event.key) {
                counted += usize::from(self.count(
                    event.at,
                    &event.process,
                    &event.message,
                    pass.now,
                    pass.with_sources,
                ));
            }
        }
        let next = self
            .unified_cursor
            .map_or(cursor, |known| known.max(cursor));
        if self.unified_cursor != Some(next) {
            self.unified_cursor = Some(next);
            self.dirty = true;
        }
        self.prune(pass.now);
        counted
    }
}
