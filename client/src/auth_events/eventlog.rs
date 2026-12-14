//! The Windows event source: logon events of the Security event log, read with `wevtutil`.
//!
//! Events 4624, 4625, 4634, 4647 and 1102 are queried by an XPath filter in bounded pages. The
//! record id of the last event read is the bookmark, persisted in the ledger, so a restart resumes
//! after it and never counts an event twice. The first read takes the newest events of the last
//! day: the failed logons and the clearing of the log first, because a day of ordinary logons must
//! not crowd them out, then the logons and logoffs. A bookmark beyond the end of the log means the
//! log was recreated, and the read starts over as a first read. Reading the Security log needs administrator rights or membership in the
//! `Event Log Readers` group; without them the source is reported as denied.

pub(super) mod events;
pub(super) mod xml;

use super::{
    Backend, Coverage, Intake, Pass, SourceStatuses,
    ledger::Ledger,
    sessions::{Inventory, Lister},
    tally::WINDOW_SECS,
};
use crate::{
    section_command::{self, Limits, Outcome},
    section_wire::SourceStatus,
};
use events::{ACTIVITY_IDS, ALERT_IDS, COUNTED_IDS, Counted, Initiated, count_worthy};
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    time::Duration,
};
use time::OffsetDateTime;
use xml::{Record, parse_records};

const BUDGET: Duration = Duration::from_secs(20);
const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const LOG_NAME: &str = "Security";
const PAGE_EVENTS: usize = 500;
const MAX_PAGES: usize = 4;
const FIRST_READ_ALERTS: usize = 1000;
const FIRST_READ_ACTIVITY: usize = 2000;
const ACCESS_DENIED_EXIT_CODE: i32 = 5;

/// The record numbers a `wevtutil gli` call reports for the log.
#[derive(Debug, PartialEq, Eq)]
struct LogInfo {
    records: u64,
    oldest: u64,
}

impl LogInfo {
    /// The record id of the newest event, when the log holds any.
    fn newest(&self) -> Option<u64> {
        (self.records > 0).then(|| self.oldest + self.records - 1)
    }
}

fn parse_info(output: &str) -> Option<LogInfo> {
    let field = |name: &str| {
        output.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            (key.trim() == name)
                .then(|| value.trim().parse::<u64>().ok())
                .flatten()
        })
    };
    Some(LogInfo {
        records: field("numberOfLogRecords")?,
        oldest: field("oldestRecordNumber")?,
    })
}

fn filter(ids: &[u32], extra: &str) -> String {
    let ids = ids
        .iter()
        .map(|id| format!("EventID={id}"))
        .collect::<Vec<_>>()
        .join(" or ");
    format!("*[System[({ids}) and {extra}]]")
}

fn status_of(outcome: &Outcome) -> SourceStatus {
    if outcome.code == Some(ACCESS_DENIED_EXIT_CODE) {
        SourceStatus::Denied
    } else {
        SourceStatus::Unknown
    }
}

/// The events of one query and whether the log may hold more beyond them.
struct Page {
    records: Vec<Record>,
    more: bool,
}

/// Reads the Security event log.
pub(crate) struct EventLog {
    wevtutil: Vec<PathBuf>,
    sessions: Box<dyn Lister>,
    initiated: Initiated,
}

impl EventLog {
    /// The standard `wevtutil` location and the Windows session inventory.
    #[cfg(windows)]
    pub(crate) fn system() -> Self {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let tool = PathBuf::from(root).join("System32").join("wevtutil.exe");
        Self::new(vec![tool], super::sessions::Wts)
    }

    /// A reader over the given `wevtutil` locations and session inventory.
    pub(crate) fn new(wevtutil: Vec<PathBuf>, sessions: impl Lister) -> Self {
        Self {
            wevtutil,
            sessions: Box::new(sessions),
            initiated: Initiated::default(),
        }
    }

    fn run(tool: &Path, args: &[OsString]) -> Result<Outcome, SourceStatus> {
        section_command::run(
            tool.as_os_str(),
            args,
            Limits::new(BUDGET, MAX_OUTPUT_BYTES),
        )
        .map_err(|_| SourceStatus::Unsupported)
    }

    fn log_info(tool: &Path) -> Result<Option<LogInfo>, SourceStatus> {
        let outcome = Self::run(tool, &["gli".into(), LOG_NAME.into()])?;
        if outcome.code == Some(ACCESS_DENIED_EXIT_CODE) {
            return Err(SourceStatus::Denied);
        }
        Ok(outcome
            .succeeded()
            .then(|| parse_info(&String::from_utf8_lossy(&outcome.stdout)))
            .flatten())
    }

    fn query(
        tool: &Path,
        xpath: &str,
        count: usize,
        newest_first: bool,
    ) -> Result<Page, SourceStatus> {
        let args: [OsString; 6] = [
            "qe".into(),
            LOG_NAME.into(),
            format!("/q:{xpath}").into(),
            format!("/c:{count}").into(),
            format!("/rd:{newest_first}").into(),
            "/f:xml".into(),
        ];
        let outcome = Self::run(tool, &args)?;
        if outcome.code != Some(0) || outcome.timed_out {
            return Err(status_of(&outcome));
        }
        let records = parse_records(&String::from_utf8_lossy(&outcome.stdout));
        let more = outcome.truncated || records.len() >= count;
        Ok(Page { records, more })
    }

    fn first_read(
        &mut self,
        tool: &Path,
        ledger: &mut Ledger,
        newest_in_log: Option<u64>,
        pass: Pass,
    ) -> Result<(), SourceStatus> {
        let window = format!(
            "TimeCreated[timediff(@SystemTime) <= {}]",
            WINDOW_SECS * 1000
        );
        let mut alerts = Self::query(tool, &filter(&ALERT_IDS, &window), FIRST_READ_ALERTS, true)?;
        let mut activity = Self::query(
            tool,
            &filter(&ACTIVITY_IDS, &window),
            FIRST_READ_ACTIVITY,
            true,
        )?;
        alerts.records.reverse();
        activity.records.reverse();
        let newest = alerts
            .records
            .iter()
            .chain(&activity.records)
            .map(|record| record.record_id)
            .max();
        let counted_alerts = count_worthy(&alerts.records, &mut self.initiated);
        let counted_activity = count_worthy(&activity.records, &mut self.initiated);
        ledger.ingest_eventlog(counted_alerts, None, pass);
        ledger.ingest_eventlog(counted_activity, newest.max(newest_in_log), pass);
        Ok(())
    }

    fn resume(
        &mut self,
        tool: &Path,
        ledger: &mut Ledger,
        newest_in_log: Option<u64>,
        pass: Pass,
    ) -> Result<(), SourceStatus> {
        for _ in 0..MAX_PAGES {
            let bookmark = ledger.eventlog_bookmark().unwrap_or(0);
            let xpath = filter(&COUNTED_IDS, &format!("(EventRecordID>{bookmark})"));
            let page = Self::query(tool, &xpath, PAGE_EVENTS, false)?;
            let last = page.records.iter().map(|record| record.record_id).max();
            let next = if page.more {
                last
            } else {
                last.max(newest_in_log)
            };
            let counted = count_worthy(&page.records, &mut self.initiated);
            ledger.ingest_eventlog(counted, next, pass);
            if !page.more {
                break;
            }
        }
        Ok(())
    }

    fn read(&mut self, tool: &Path, ledger: &mut Ledger, pass: Pass) -> Result<(), SourceStatus> {
        let info = Self::log_info(tool)?;
        let newest = info.as_ref().and_then(LogInfo::newest);
        if let (Some(bookmark), Some(newest)) = (ledger.eventlog_bookmark(), newest)
            && bookmark > newest
        {
            ledger.reset_eventlog();
        }
        if ledger.eventlog_bookmark().is_some() {
            self.resume(tool, ledger, newest, pass)
        } else {
            self.first_read(tool, ledger, newest, pass)
        }
    }
}

impl Backend for EventLog {
    fn pull(&mut self, ledger: &mut Ledger, now: OffsetDateTime, with_sources: bool) -> Intake {
        let tool = self.wevtutil.iter().find(|path| path.is_file()).cloned();
        let status = match tool {
            Some(tool) => self
                .read(&tool, ledger, Pass { now, with_sources })
                .err()
                .unwrap_or(SourceStatus::Ok),
            None => SourceStatus::Unsupported,
        };
        Intake {
            coverage: if status == SourceStatus::Ok {
                Coverage::Eventlog
            } else {
                Coverage::None
            },
            status,
            sources: SourceStatuses {
                eventlog: Some(status),
                ..SourceStatuses::default()
            },
        }
    }

    fn sessions(&self) -> Result<Inventory, SourceStatus> {
        self.sessions.list()
    }
}

impl Ledger {
    /// The record id of the last event of the Security log that was read.
    pub(crate) fn eventlog_bookmark(&self) -> Option<u64> {
        self.eventlog_bookmark
    }

    /// Forgets the bookmark, so the next read starts over as a first read.
    pub(crate) fn reset_eventlog(&mut self) {
        self.eventlog_bookmark = None;
        self.dirty = true;
    }

    /// Counts the events after the bookmark and moves the bookmark to `bookmark` when that is
    /// further. Returns how many events counted.
    pub(crate) fn ingest_eventlog(
        &mut self,
        counted: Vec<Counted>,
        bookmark: Option<u64>,
        pass: Pass,
    ) -> usize {
        let floor = self.eventlog_bookmark.unwrap_or(0);
        let mut total = 0;
        for item in counted.into_iter().filter(|item| item.record_id > floor) {
            total += usize::from(self.record(item.at, item.event, pass.now, pass.with_sources));
        }
        if let Some(next) = bookmark.filter(|next| Some(*next) > self.eventlog_bookmark) {
            self.eventlog_bookmark = Some(next);
            self.dirty = true;
        }
        self.prune(pass.now);
        total
    }
}
