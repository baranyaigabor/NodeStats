//! The `uptimeChecks` section: admin-configured HTTP and TCP probes run by the agent.
//!
//! Checks come from `[[uptime.check]]` tables in `config.toml`; without them the section does not
//! exist. A bounded pool of worker threads probes every check at its own interval and the section
//! reports the latest state of each: whether it is up, the latency, the HTTP status, the
//! consecutive failures, a short text for the last failure and, for HTTPS targets, the certificate
//! expiry. A check turns `down` only after its failure threshold, so one lost probe does not flap
//! the state. The query string of a target never leaves the process, because it often carries a
//! token.

mod guard;
mod probe;
mod runner;
mod state;
mod tls;

#[cfg(test)]
mod tests;

use crate::{
    network_config::{CheckKind, RejectedCheck, Target, UptimeCheck},
    policy::PolicyHandle,
    scheduler::{Context, Tier},
    sections::{Delivery, SectionProvider},
};
use probe::Prober;
use runner::Runner;
use serde::Serialize;
use serde_json::Value;
use state::{CheckState, Health};
use std::{sync::Arc, time::Duration};
use time::OffsetDateTime;

/// The section name used in the sample.
pub(crate) const SECTION: &str = "uptimeChecks";
/// The version of the section layout.
pub(crate) const SECTION_VERSION: u8 = 1;
const REFRESH: Duration = Duration::from_secs(60);
const SECONDS_PER_DAY: i64 = 86_400;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TlsReport<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a str>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    not_after: Option<OffsetDateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    days_remaining: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CheckReport<'a> {
    name: &'a str,
    kind: &'static str,
    target: String,
    interval_seconds: u64,
    timeout_seconds: u64,
    failure_threshold: u32,
    state: Health,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_probe_ok: Option<bool>,
    consecutive_failures: u32,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    checked_at: Option<OffsetDateTime>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    changed_at: Option<OffsetDateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tls: Option<TlsReport<'a>>,
}

#[derive(Serialize)]
struct RejectedReport<'a> {
    name: &'a str,
    reason: &'a str,
}

#[derive(Serialize)]
struct Report<'a> {
    version: u8,
    checks: Vec<CheckReport<'a>>,
    rejected: Vec<RejectedReport<'a>>,
}

/// The target as it may be reported: no credentials, query string or fragment.
fn display_target(target: &Target) -> String {
    match target {
        Target::Url(url) => {
            let mut shown = url.clone();
            shown.set_query(None);
            shown.set_fragment(None);
            shown.to_string()
        }
        Target::Socket { host, port } if host.contains(':') => format!("[{host}]:{port}"),
        Target::Socket { host, port } => format!("{host}:{port}"),
    }
}

fn check_report<'a>(
    check: &'a UptimeCheck,
    state: &'a CheckState,
    now: OffsetDateTime,
) -> CheckReport<'a> {
    CheckReport {
        name: &check.name,
        kind: match check.kind {
            CheckKind::Http => "http",
            CheckKind::Tcp => "tcp",
        },
        target: display_target(&check.target),
        interval_seconds: check.interval.as_secs(),
        timeout_seconds: check.timeout.as_secs(),
        failure_threshold: check.failure_threshold,
        state: state.health,
        last_probe_ok: state.last_probe_ok,
        consecutive_failures: state.consecutive_failures,
        checked_at: state.checked_at,
        changed_at: state.changed_at,
        latency_ms: state.latency_ms,
        http_status: state.http_status,
        error: state.error.as_deref(),
        tls: state.tls.as_ref().map(|tls| TlsReport {
            error: tls.error.as_deref(),
            not_after: tls.not_after,
            days_remaining: tls
                .not_after
                .map(|at| (at - now).whole_seconds().div_euclid(SECONDS_PER_DAY)),
        }),
    }
}

/// Renders the checks with their state as the section value, judging expiry at `now`.
pub(crate) fn render(
    snapshot: &[(UptimeCheck, CheckState)],
    rejected: &[RejectedCheck],
    now: OffsetDateTime,
) -> Option<Value> {
    serde_json::to_value(Report {
        version: SECTION_VERSION,
        checks: snapshot
            .iter()
            .map(|(check, state)| check_report(check, state, now))
            .collect(),
        rejected: rejected
            .iter()
            .map(|entry| RejectedReport {
                name: &entry.name,
                reason: &entry.reason,
            })
            .collect(),
    })
    .ok()
}

/// Runs the configured checks and reports their state.
pub(crate) struct UptimeChecks {
    policy: Arc<PolicyHandle>,
    runner: Option<Runner>,
    reporting: bool,
}

impl UptimeChecks {
    /// A provider that trusts the public web PKI roots and follows the live configuration.
    pub(crate) fn new(policy: Arc<PolicyHandle>) -> Self {
        Self {
            policy,
            runner: Prober::system().map(Runner::new),
            reporting: false,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_prober(policy: Arc<PolicyHandle>, prober: Prober) -> Self {
        Self {
            policy,
            runner: Some(Runner::new(prober)),
            reporting: false,
        }
    }
}

impl SectionProvider for UptimeChecks {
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

    /// Returns `None` while no check is configured. The section appears with the first check and
    /// is sent once more, empty, when the last check is removed.
    fn collect(&mut self, _context: &Context) -> Option<Value> {
        let settings = self.policy.network();
        let uptime = &settings.uptime;
        let configured = !uptime.checks.is_empty() || !uptime.rejected.is_empty();
        if !configured && !self.reporting {
            return None;
        }
        self.reporting = configured;
        let runner = self.runner.as_mut()?;
        runner.sync(&uptime.checks);
        render(
            &runner.snapshot(),
            &uptime.rejected,
            OffsetDateTime::now_utc(),
        )
    }
}
