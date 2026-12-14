//! The capabilities the agent reports to the server.
//!
//! The report follows the `capabilities` object of `docs/spec/contracts.md`. It is sent on startup,
//! whenever the policy or engine reachability changes and at least once per hour, so the server can
//! hide or reject commands the agent would refuse anyway.

use crate::{
    engines::{EngineKind, EngineState, Engines},
    policy::{Capability, Grants, Policy},
};
use serde::Serialize;
use std::time::{Duration, Instant};
use time::OffsetDateTime;

/// Version of the report schema.
pub(crate) const REPORT_VERSION: u8 = 1;
/// The longest gap between two reports of unchanged capabilities.
pub(crate) const REPORT_INTERVAL: Duration = Duration::from_secs(3600);

/// What the UI may enable: the intersection of policy, engine reachability and read-only mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Effective {
    pub process_kill: bool,
    pub docker_control: bool,
    pub kubernetes_control: bool,
    pub log_read: bool,
    pub benchmark: bool,
    pub updater: bool,
    pub cleanup: bool,
}

impl Effective {
    /// Intersects the policy with the engines it acts on.
    pub(crate) fn compute(policy: &Policy, engines: &Engines) -> Self {
        let reachable = |kind: EngineKind| engines.get(kind) == EngineState::Available;
        Self {
            process_kill: policy.allows(Capability::ProcessKill)
                && reachable(EngineKind::Processes),
            docker_control: policy.allows(Capability::DockerControl)
                && reachable(EngineKind::Docker),
            kubernetes_control: policy.allows(Capability::KubernetesControl)
                && reachable(EngineKind::Kubernetes),
            log_read: policy.allows(Capability::LogRead)
                && (reachable(EngineKind::Docker) || reachable(EngineKind::Kubernetes)),
            benchmark: policy.allows(Capability::Benchmark),
            updater: policy.allows(Capability::Updater),
            cleanup: policy.allows(Capability::Cleanup),
        }
    }
}

/// The `capabilities` object of a sample.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Capabilities {
    version: u8,
    agent_version: &'static str,
    policy_revision: String,
    read_only: bool,
    policy: Grants,
    engines: Engines,
    effective: Effective,
    #[serde(with = "time::serde::rfc3339")]
    reported_at: OffsetDateTime,
}

impl Capabilities {
    /// Builds the report of `policy` against the current `engines`.
    pub(crate) fn new(policy: &Policy, engines: &Engines, reported_at: OffsetDateTime) -> Self {
        Self {
            version: REPORT_VERSION,
            agent_version: env!("CARGO_PKG_VERSION"),
            policy_revision: policy.revision(),
            read_only: policy.read_only(),
            policy: *policy.grants(),
            engines: *engines,
            effective: Effective::compute(policy, engines),
            reported_at,
        }
    }

    /// What the UI may enable.
    #[cfg(test)]
    pub(crate) fn effective(&self) -> &Effective {
        &self.effective
    }
}

struct Sent {
    policy_revision: String,
    engines: Engines,
    at: Instant,
}

/// Decides when a capabilities report has to go out.
///
/// A report counts as sent only after [`Reporter::confirm`], so a failed upload is retried with
/// the next sample.
#[derive(Default)]
pub(crate) struct Reporter {
    sent: Option<Sent>,
}

impl Reporter {
    /// Returns a report when none was confirmed yet, the policy or engines changed, or the last
    /// confirmed report is older than [`REPORT_INTERVAL`].
    pub(crate) fn due(
        &self,
        policy: &Policy,
        engines: &Engines,
        now: Instant,
        reported_at: OffsetDateTime,
    ) -> Option<Capabilities> {
        let report = Capabilities::new(policy, engines, reported_at);
        let unchanged = self.sent.as_ref().is_some_and(|sent| {
            sent.policy_revision == report.policy_revision
                && sent.engines == report.engines
                && now.saturating_duration_since(sent.at) < REPORT_INTERVAL
        });
        (!unchanged).then_some(report)
    }

    /// Records that `report` reached its destination.
    pub(crate) fn confirm(&mut self, report: &Capabilities, now: Instant) {
        self.sent = Some(Sent {
            policy_revision: report.policy_revision.clone(),
            engines: report.engines,
            at: now,
        });
    }
}

#[cfg(test)]
mod tests;
