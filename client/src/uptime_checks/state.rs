//! The result of one probe and the state machine that turns results into a check state.

use serde::Serialize;
use std::time::Duration;
use time::OffsetDateTime;

/// What a probe learned about the certificate of an HTTPS target.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct TlsInfo {
    pub error: Option<String>,
    pub not_after: Option<OffsetDateTime>,
}

/// The result of one probe.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Outcome {
    pub ok: bool,
    pub latency: Option<Duration>,
    pub http_status: Option<u16>,
    pub error: Option<String>,
    pub tls: Option<TlsInfo>,
}

impl Outcome {
    /// A failure with a reason and nothing else known.
    pub(crate) fn failed(error: impl Into<String>) -> Self {
        Self {
            ok: false,
            latency: None,
            http_status: None,
            error: Some(error.into()),
            tls: None,
        }
    }
}

/// The confirmed state of a check.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Health {
    /// No probe has succeeded yet and the failures so far did not reach the threshold.
    Unknown,
    Up,
    Down,
}

/// Everything the section knows about one check.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CheckState {
    pub health: Health,
    pub last_probe_ok: Option<bool>,
    pub consecutive_failures: u32,
    pub checked_at: Option<OffsetDateTime>,
    pub changed_at: Option<OffsetDateTime>,
    pub latency_ms: Option<u64>,
    pub http_status: Option<u16>,
    pub error: Option<String>,
    pub tls: Option<TlsInfo>,
}

impl Default for CheckState {
    fn default() -> Self {
        Self {
            health: Health::Unknown,
            last_probe_ok: None,
            consecutive_failures: 0,
            checked_at: None,
            changed_at: None,
            latency_ms: None,
            http_status: None,
            error: None,
            tls: None,
        }
    }
}

impl CheckState {
    /// Folds one probe result in.
    ///
    /// A success makes the check `up` at once. A failure only makes it `down` once
    /// `failure_threshold` probes in a row have failed, so a single lost packet does not flap the
    /// state. Until then the confirmed state stays as it was and `consecutive_failures` shows the
    /// retry. The certificate expiry is kept across probes that never reached the handshake.
    pub(crate) fn apply(&mut self, outcome: Outcome, failure_threshold: u32, at: OffsetDateTime) {
        let before = self.health;
        self.checked_at = Some(at);
        self.last_probe_ok = Some(outcome.ok);
        self.latency_ms = outcome
            .latency
            .map(|latency| u64::try_from(latency.as_millis()).unwrap_or(u64::MAX));
        self.http_status = outcome.http_status;
        self.error = outcome.error;
        self.tls = match outcome.tls {
            Some(fresh) => Some(fresh),
            None => self.tls.take().map(|old| TlsInfo {
                error: None,
                not_after: old.not_after,
            }),
        };
        if outcome.ok {
            self.consecutive_failures = 0;
            self.health = Health::Up;
        } else {
            self.consecutive_failures = self.consecutive_failures.saturating_add(1);
            if self.consecutive_failures >= failure_threshold {
                self.health = Health::Down;
            }
        }
        if self.health != before {
            self.changed_at = Some(at);
        }
    }
}
