//! The `authEvents` section: active login sessions and aggregated authentication events.
//!
//! It is a medium tier section and opt-in through the `auditEvents` capability. Each platform has
//! its own event source, behind the [`Backend`] trait: the systemd journal and `auth.log` on
//! Linux, the Security event log on Windows and the unified log on macOS. Every source is read
//! incrementally and its position is persisted in the agent state directory, so a restart resumes
//! without counting anything twice. Events are reported as absolute counts per five minute bucket
//! over the last day, with the kind of event and the channel only. User names and addresses leave
//! the process only when `audit.include_sources = true` is set in `config.toml`.

mod classify;
mod ledger;
mod sessions;
mod tally;

#[cfg(any(target_os = "linux", test))]
mod authlog;
#[cfg(any(target_os = "linux", target_os = "macos", test))]
mod clock;
#[cfg(any(windows, test))]
mod eventlog;
#[cfg(any(target_os = "linux", test))]
mod journal;
#[cfg(any(target_os = "linux", test))]
mod linux;
#[cfg(any(target_os = "linux", test))]
mod syslog;
#[cfg(any(target_os = "macos", all(test, unix)))]
mod unifiedlog;

#[cfg(test)]
mod tests;

use crate::{
    policy::{Capability, PolicyHandle},
    scheduler::{Context, Grant, Tier},
    section_wire::{SourceStatus, fit_entries},
    sections::{Delivery, SectionProvider},
};
use classify::{Kind, Service};
use ledger::Ledger;
use serde::Serialize;
use serde_json::Value;
use sessions::{Inventory, Session, SessionSource};
use std::{sync::Arc, time::Duration};
use tally::{BUCKET_SECS, Bucket, Named, WINDOW_SECS};
use time::OffsetDateTime;

#[cfg(windows)]
pub(crate) use eventlog::EventLog;
#[cfg(any(target_os = "linux", test))]
pub(crate) use linux::Sources;
#[cfg(target_os = "macos")]
pub(crate) use unifiedlog::UnifiedLog;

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
    #[cfg(any(target_os = "linux", test))]
    Journal,
    #[cfg(any(target_os = "linux", test))]
    Authlog,
    #[cfg(any(windows, test))]
    Eventlog,
    #[cfg(any(target_os = "macos", all(test, unix)))]
    Unifiedlog,
    None,
}

/// When a pass over the event sources runs and whether names and addresses are kept.
#[cfg(any(windows, target_os = "macos", test))]
#[derive(Clone, Copy, Debug)]
pub(crate) struct Pass {
    pub now: OffsetDateTime,
    pub with_sources: bool,
}

/// What one pass over the event sources found out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Intake {
    pub coverage: Coverage,
    pub status: SourceStatus,
    pub sources: SourceStatuses,
}

/// The state of every event source the platform has. A source the platform does not have is absent.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourceStatuses {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub journal: Option<SourceStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authlog: Option<SourceStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eventlog: Option<SourceStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unifiedlog: Option<SourceStatus>,
}

/// The event sources and the session inventory of one platform.
pub(crate) trait Backend: Send + 'static {
    /// Reads what is new since the last pass into the ledger and says how it went.
    fn pull(&mut self, ledger: &mut Ledger, now: OffsetDateTime, with_sources: bool) -> Intake;

    /// Lists the active sessions, or says why it could not.
    fn sessions(&self) -> Result<Inventory, SourceStatus>;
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

/// Why `eventsStatus` is not the plain result of reading the source.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Reason {
    /// The reading position and the counts could not be saved in the state directory, so a restart
    /// would lose them.
    StateNotWritable,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
    version: u8,
    coverage: Coverage,
    events_status: SourceStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    events_reason: Option<Reason>,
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
    backend: Box<dyn Backend>,
    ledger: Option<Ledger>,
    last_ok: Option<OffsetDateTime>,
}

impl AuthEvents {
    /// A provider over the standard sources of this platform and the live policy.
    #[cfg(target_os = "linux")]
    pub(crate) fn new(policy: Arc<PolicyHandle>) -> Self {
        Self::with_sources(policy, Sources::system())
    }

    /// A provider over the standard sources of this platform and the live policy.
    #[cfg(windows)]
    pub(crate) fn new(policy: Arc<PolicyHandle>) -> Self {
        Self::with_sources(policy, EventLog::system())
    }

    /// A provider over the standard sources of this platform and the live policy.
    #[cfg(target_os = "macos")]
    pub(crate) fn new(policy: Arc<PolicyHandle>) -> Self {
        Self::with_sources(policy, UnifiedLog::system())
    }

    /// A provider over the given sources and the live policy.
    pub(crate) fn with_sources(policy: Arc<PolicyHandle>, backend: impl Backend) -> Self {
        Self {
            policy,
            backend: Box::new(backend),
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
        let mut intake = self.backend.pull(ledger, now, include_sources);
        let mut reason = None;
        if ledger.save().is_err() {
            reason = Some(Reason::StateNotWritable);
            if intake.status == SourceStatus::Ok {
                intake.status = SourceStatus::Unknown;
            }
        }
        match intake.status {
            SourceStatus::Ok => self.last_ok = Some(now),
            SourceStatus::Unknown if self.last_ok.is_some() => intake.status = SourceStatus::Stale,
            _ => {}
        }
        let inventory = self.backend.sessions();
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
                events_reason: reason,
                source_status: intake.sources,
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

    fn grant(&self) -> Grant {
        Grant::of(self.policy.allows(Capability::AuditEvents))
    }

    /// Returns `None` while `auditEvents` is not granted.
    fn collect(&mut self, _context: &Context) -> Option<Value> {
        self.collect_at(OffsetDateTime::now_utc())
    }
}
