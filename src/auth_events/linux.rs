//! The Linux event sources: the systemd journal, `auth.log` or `secure`, and `loginctl` or utmp.
//!
//! Events come from the journal and, when the journal is not readable or holds nothing, from the
//! log file. Both are read incrementally: the journal by a cursor, the log file by inode and byte
//! offset, and the position is persisted in the ledger so a restart resumes without counting
//! anything twice.

use super::{
    Backend, Coverage, Intake, SourceStatuses,
    authlog::{Batch, read_incremental},
    journal::{Entry, Journal},
    ledger::{Ledger, Mark},
    sessions::{Inventory, Sessions},
    syslog::parse_line,
};
use crate::section_wire::SourceStatus;
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};
use time::OffsetDateTime;

const MAX_MARKS: usize = 4;
/// The most journal pages one pass reads. A first read of a busy host continues on the next pass.
const MAX_PAGES_PER_PASS: usize = 4;
/// The longest a pass keeps starting new journal pages.
const PAGING_BUDGET: Duration = Duration::from_secs(30);

/// The places the section reads from.
pub(crate) struct Sources {
    journal: Journal,
    authlog: Vec<PathBuf>,
    sessions: Sessions,
}

impl Sources {
    /// The standard Linux locations.
    #[cfg(target_os = "linux")]
    pub(crate) fn system() -> Self {
        let paths = |list: &[&str]| list.iter().map(PathBuf::from).collect::<Vec<_>>();
        Self::new(
            paths(&["/usr/bin/journalctl", "/bin/journalctl"]),
            paths(&["/var/log/auth.log", "/var/log/secure"]),
            paths(&["/usr/bin/loginctl", "/bin/loginctl"]),
            paths(&["/var/run/utmp", "/run/utmp"]),
        )
    }

    /// Sources at explicit locations.
    pub(crate) fn new(
        journalctl: Vec<PathBuf>,
        authlog: Vec<PathBuf>,
        loginctl: Vec<PathBuf>,
        utmp: Vec<PathBuf>,
    ) -> Self {
        Self {
            journal: Journal::new(journalctl),
            authlog,
            sessions: Sessions::new(loginctl, utmp),
        }
    }

    /// The same sources with a smaller journal page, so tests can cut a run cheaply.
    #[cfg(all(test, unix))]
    pub(crate) fn with_journal_page_limit(mut self, bytes: usize) -> Self {
        self.journal = self.journal.with_output_limit(bytes);
        self
    }
}

fn combine(journal: SourceStatus, authlog: SourceStatus) -> SourceStatus {
    if journal == SourceStatus::Denied || authlog == SourceStatus::Denied {
        SourceStatus::Denied
    } else if journal == SourceStatus::Unsupported && authlog == SourceStatus::Unsupported {
        SourceStatus::Unsupported
    } else {
        SourceStatus::Unknown
    }
}

/// Counts the journal pages that are new, up to [`MAX_PAGES_PER_PASS`] and [`PAGING_BUDGET`].
///
/// A page that the output limit cut ends at its last complete entry, and the next page continues
/// from that entry's cursor, so a first read of a journal larger than one page is spread over
/// pages and, when needed, passes. Each page is counted before the next is read, so a later
/// failure keeps what was counted. Only a failure of the first page is an error.
fn read_journal(
    sources: &Sources,
    ledger: &mut Ledger,
    now: OffsetDateTime,
    with_sources: bool,
) -> Result<(), SourceStatus> {
    let started = Instant::now();
    for page_number in 1..=MAX_PAGES_PER_PASS {
        let page = match sources.journal.read(ledger.journal_cursor()) {
            Ok(page) => page,
            Err(status) if page_number == 1 => return Err(status),
            Err(_) => return Ok(()),
        };
        ledger.ingest_journal(&page.entries, now, with_sources);
        if !page.more || started.elapsed() >= PAGING_BUDGET {
            break;
        }
    }
    Ok(())
}

/// Reads whatever is new from the journal, or from the log file when the journal cannot serve.
///
/// The journal is preferred once it has delivered anything. A journal that is readable but has
/// never held an authentication entry yields to a readable log file.
pub(crate) fn pull(
    sources: &Sources,
    ledger: &mut Ledger,
    now: OffsetDateTime,
    with_sources: bool,
) -> Intake {
    let journal = read_journal(sources, ledger, now, with_sources);
    match journal {
        Ok(()) if ledger.journal_cursor().is_some() => Intake {
            coverage: Coverage::Journal,
            status: SourceStatus::Ok,
            sources: SourceStatuses {
                journal: Some(SourceStatus::Ok),
                ..SourceStatuses::default()
            },
        },
        other => {
            let journal_status = other.as_ref().err().copied().unwrap_or(SourceStatus::Ok);
            match read_incremental(&sources.authlog, ledger.authlog_mark()) {
                Ok(batch) => {
                    ledger.ingest_authlog(&batch, now, with_sources);
                    Intake {
                        coverage: Coverage::Authlog,
                        status: SourceStatus::Ok,
                        sources: SourceStatuses {
                            journal: Some(journal_status),
                            authlog: Some(SourceStatus::Ok),
                            ..SourceStatuses::default()
                        },
                    }
                }
                Err(authlog_status) => Intake {
                    coverage: if other.is_ok() {
                        Coverage::Journal
                    } else {
                        Coverage::None
                    },
                    status: if other.is_ok() {
                        SourceStatus::Ok
                    } else {
                        combine(journal_status, authlog_status)
                    },
                    sources: SourceStatuses {
                        journal: Some(journal_status),
                        authlog: Some(authlog_status),
                        ..SourceStatuses::default()
                    },
                },
            }
        }
    }
}

impl Backend for Sources {
    fn pull(&mut self, ledger: &mut Ledger, now: OffsetDateTime, with_sources: bool) -> Intake {
        pull(self, ledger, now, with_sources)
    }

    fn sessions(&self) -> Result<Inventory, SourceStatus> {
        self.sessions.read()
    }
}

impl Ledger {
    /// The journal cursor after the last entry counted.
    pub(crate) fn journal_cursor(&self) -> Option<&str> {
        self.journal_cursor.as_deref()
    }

    /// The position in the log file the log path pointed to at the last pass.
    pub(crate) fn authlog_mark(&self) -> Option<Mark> {
        self.authlog.last().copied()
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
            if !self.first_sight(&entry.cursor) {
                continue;
            }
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
}
