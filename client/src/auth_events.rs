//! The `authEvents` section: active login sessions and aggregated authentication events (Linux).
//!
//! It is a medium tier section and opt-in through the `auditEvents` capability. Events come from
//! the systemd journal and, when the journal is not readable or holds nothing, from `auth.log` or
//! `secure`. Both are read incrementally: the journal by a cursor, the log file by inode and byte
//! offset, and the position is persisted in the agent state directory so a restart resumes without
//! counting anything twice. Events are reported as absolute counts per five minute bucket over the
//! last day, with the kind of event and the kind of program only. User names and addresses leave
//! the process only when `audit.include_sources = true` is set in `config.toml`.

mod authlog;
mod classify;
mod journal;
mod ledger;
mod sessions;
mod syslog;
mod tally;

#[cfg(test)]
mod tests;

use crate::{
    policy::{Capability, PolicyHandle},
    scheduler::{Context, Tier},
    section_wire::{SourceStatus, fit_entries},
    sections::{Delivery, SectionProvider},
};
use authlog::read_incremental;
use classify::{Kind, Service};
use journal::Journal;
use ledger::Ledger;
use serde::Serialize;
use serde_json::Value;
use sessions::{Inventory, Session, SessionSource, Sessions};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tally::{BUCKET_SECS, Bucket, Named, WINDOW_SECS};
use time::OffsetDateTime;

/// The section name used in the sample.
pub(crate) const SECTION: &str = "authEvents";
/// The version of the section layout.
pub(crate) const SECTION_VERSION: u8 = 1;
/// The most buckets one delivery lists. Older buckets only raise `eventsDropped`.
pub(crate) const MAX_REPORTED_BUCKETS: usize = 512;
const REFRESH: Duration = Duration::from_secs(300);

/// Which source the events of the section come from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Coverage {
    Journal,
    Authlog,
    None,
}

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
}

/// What one pass over the event sources found out.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Intake {
    pub coverage: Coverage,
    pub status: SourceStatus,
    pub journal: SourceStatus,
    pub authlog: Option<SourceStatus>,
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
    let journal = sources.journal.read(ledger.journal_cursor());
    match journal {
        Ok(entries) if !entries.is_empty() || ledger.journal_cursor().is_some() => {
            ledger.ingest_journal(&entries, now, with_sources);
            Intake {
                coverage: Coverage::Journal,
                status: SourceStatus::Ok,
                journal: SourceStatus::Ok,
                authlog: None,
            }
        }
        other => {
            let journal_status = other.as_ref().err().copied().unwrap_or(SourceStatus::Ok);
            match read_incremental(&sources.authlog, ledger.authlog_mark()) {
                Ok(batch) => {
                    ledger.ingest_authlog(&batch, now, with_sources);
                    Intake {
                        coverage: Coverage::Authlog,
                        status: SourceStatus::Ok,
                        journal: journal_status,
                        authlog: Some(SourceStatus::Ok),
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
                    journal: journal_status,
                    authlog: Some(authlog_status),
                },
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SourceStatuses {
    journal: SourceStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    authlog: Option<SourceStatus>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EventEntry<'a> {
    kind: Kind,
    service: Service,
    #[serde(with = "time::serde::rfc3339")]
    bucket_start: OffsetDateTime,
    count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    users: Option<Vec<NamedEntry<'a>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    addresses: Option<Vec<NamedEntry<'a>>>,
}

#[derive(Serialize)]
struct NamedEntry<'a> {
    name: &'a str,
    count: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionEntry<'a> {
    id: &'a str,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    kind: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    class: Option<&'a str>,
    remote: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    service: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<&'a str>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    started_at: Option<OffsetDateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    remote_host: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionsReport<'a> {
    status: SourceStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<SessionSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    items: Option<Vec<SessionEntry<'a>>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
    version: u8,
    coverage: Coverage,
    events_status: SourceStatus,
    source_status: SourceStatuses,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    last_ok_at: Option<OffsetDateTime>,
    bucket_seconds: i64,
    window_seconds: i64,
    include_sources: bool,
    events: Vec<EventEntry<'a>>,
    events_dropped: usize,
    sessions: SessionsReport<'a>,
}

fn named<'a>(list: &'a [Named], include: bool) -> Option<Vec<NamedEntry<'a>>> {
    (include && !list.is_empty()).then(|| {
        list.iter()
            .map(|entry| NamedEntry {
                name: &entry.name,
                count: entry.count,
            })
            .collect()
    })
}

fn event_entry(bucket: &Bucket, include_sources: bool) -> Option<EventEntry<'_>> {
    Some(EventEntry {
        kind: bucket.kind,
        service: bucket.service,
        bucket_start: OffsetDateTime::from_unix_timestamp(bucket.start).ok()?,
        count: bucket.count,
        users: named(&bucket.users, include_sources),
        addresses: named(&bucket.addresses, include_sources),
    })
}

fn session_entry(session: &Session, include_sources: bool) -> SessionEntry<'_> {
    SessionEntry {
        id: &session.id,
        kind: session.kind.as_deref(),
        class: session.class.as_deref(),
        remote: session.remote,
        service: session.service.as_deref(),
        state: session.state.as_deref(),
        started_at: session
            .started_at
            .and_then(|at| OffsetDateTime::from_unix_timestamp(at).ok()),
        user: session.user.as_deref().filter(|_| include_sources),
        remote_host: session.remote_host.as_deref().filter(|_| include_sources),
    }
}

fn sessions_report(
    inventory: &Result<Inventory, SourceStatus>,
    include_sources: bool,
) -> SessionsReport<'_> {
    match inventory {
        Ok(found) => SessionsReport {
            status: SourceStatus::Ok,
            source: Some(found.source),
            total: Some(found.total),
            items: Some(
                found
                    .sessions
                    .iter()
                    .map(|session| session_entry(session, include_sources))
                    .collect(),
            ),
        },
        Err(status) => SessionsReport {
            status: *status,
            source: None,
            total: None,
            items: None,
        },
    }
}

/// Reports sessions and authentication events while the policy grants `auditEvents`.
pub(crate) struct AuthEvents {
    policy: Arc<PolicyHandle>,
    sources: Sources,
    ledger: Option<Ledger>,
    last_ok: Option<OffsetDateTime>,
}

impl AuthEvents {
    /// A provider over the standard Linux sources and the live policy.
    #[cfg(target_os = "linux")]
    pub(crate) fn new(policy: Arc<PolicyHandle>) -> Self {
        Self::with_sources(policy, Sources::system())
    }

    pub(crate) fn with_sources(policy: Arc<PolicyHandle>, sources: Sources) -> Self {
        Self {
            policy,
            sources,
            ledger: None,
            last_ok: None,
        }
    }

    /// Runs one pass at `now` and renders the section.
    pub(crate) fn collect_at(&mut self, now: OffsetDateTime) -> Option<Value> {
        if !self.policy.allows(Capability::AuditEvents) {
            return None;
        }
        let include_sources = self.policy.network().audit.include_sources;
        let state_dir = self.policy.state_dir();
        let ledger = self.ledger.get_or_insert_with(|| Ledger::load(state_dir));
        if !include_sources {
            ledger.strip_sources();
        }
        let mut intake = pull(&self.sources, ledger, now, include_sources);
        if ledger.save().is_err() {
            intake.status = SourceStatus::Unknown;
        }
        match intake.status {
            SourceStatus::Ok => self.last_ok = Some(now),
            SourceStatus::Unknown if self.last_ok.is_some() => intake.status = SourceStatus::Stale,
            _ => {}
        }
        let inventory = self.sources.sessions.read();
        let tally = ledger.tally();
        let last_ok_at = self
            .last_ok
            .filter(|_| intake.status == SourceStatus::Stale);
        fit_entries(MAX_REPORTED_BUCKETS, |limit| {
            let (buckets, dropped) = tally.newest(limit);
            serde_json::to_value(Report {
                version: SECTION_VERSION,
                coverage: intake.coverage,
                events_status: intake.status,
                source_status: SourceStatuses {
                    journal: intake.journal,
                    authlog: intake.authlog,
                },
                last_ok_at,
                bucket_seconds: BUCKET_SECS,
                window_seconds: WINDOW_SECS,
                include_sources,
                events: buckets
                    .into_iter()
                    .filter_map(|bucket| event_entry(bucket, include_sources))
                    .collect(),
                events_dropped: dropped,
                sessions: sessions_report(&inventory, include_sources),
            })
            .ok()
        })
        .map(|(value, _)| value)
    }
}

impl SectionProvider for AuthEvents {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Medium
    }

    fn delivery(&self) -> Delivery {
        Delivery::OnChange {
            ignore: &[],
            refresh: REFRESH,
        }
    }

    /// Returns `None` while `auditEvents` is not granted.
    fn collect(&mut self, _context: &Context) -> Option<Value> {
        self.collect_at(OffsetDateTime::now_utc())
    }
}
