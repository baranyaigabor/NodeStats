//! The capabilities the agent reports to the server.
//!
//! The report follows the `capabilities` object of `docs/spec/contracts.md`. It is sent on startup,
//! whenever the policy or engine reachability changes and at least once per hour, so the server can
//! hide or reject commands the agent would refuse anyway. [`CapabilitiesSection`] is the first
//! section provider of the sample registry in [`crate::sections`].

use crate::{
    engines::{self, EngineKind, EngineState, Engines},
    policy::{Capability, Grants, Policy, PolicyHandle},
    scheduler::{Context, Handle, Tier},
    sections::{Delivery, SectionProvider},
};
use serde::Serialize;
use serde_json::Value;
use std::{sync::Arc, time::Duration};
use time::OffsetDateTime;

/// Version of the report schema.
pub(crate) const REPORT_VERSION: u8 = 1;
/// What this agent does that older ones did not, whatever its policy says. The server judges volumes beyond the root
/// volume only for an agent that names `readOnlyVolumes`, because an older one reports a full disk image as a volume.
const FEATURES: &[&str] = &["readOnlyVolumes"];
/// The longest gap between two reports of unchanged capabilities.
pub(crate) const REPORT_INTERVAL: Duration = Duration::from_secs(3600);

/// What the UI may enable: the intersection of policy, engine reachability and read-only mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Effective {
    pub process_read: bool,
    pub process_kill: bool,
    pub docker_control: bool,
    pub kubernetes_control: bool,
    pub log_read: bool,
    pub benchmark: bool,
    pub stress: bool,
    pub updater: bool,
    pub cleanup: bool,
    pub service_control: bool,
}

impl Effective {
    /// Intersects the policy with the engines it acts on.
    pub(crate) fn compute(policy: &Policy, engines: &Engines) -> Self {
        let reachable = |kind: EngineKind| engines.get(kind) == EngineState::Available;
        Self {
            process_read: policy.allows(Capability::ProcessRead),
            process_kill: policy.allows(Capability::ProcessKill)
                && reachable(EngineKind::Processes),
            docker_control: policy.allows(Capability::DockerControl)
                && reachable(EngineKind::Docker),
            kubernetes_control: policy.allows(Capability::KubernetesControl)
                && reachable(EngineKind::Kubernetes),
            log_read: policy.allows(Capability::LogRead)
                && (reachable(EngineKind::Docker) || reachable(EngineKind::Kubernetes)),
            benchmark: policy.allows(Capability::Benchmark),
            stress: policy.allows(Capability::Stress),
            updater: policy.allows(Capability::Updater),
            cleanup: policy.allows(Capability::Cleanup),
            service_control: policy.allows(Capability::ServiceControl),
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
    features: &'static [&'static str],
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
            features: FEATURES,
            reported_at,
        }
    }
}

/// The section name used in the sample.
pub(crate) const SECTION: &str = "capabilities";

/// Reports the capabilities as the `capabilities` section of a sample.
///
/// The section is sent with the first sample, whenever the policy or the engine reachability
/// changes and at least once per [`REPORT_INTERVAL`]. A report counts as sent only after the
/// registry confirmed an upload with it, so a failed upload is retried with the next sample. It runs
/// on the fast tier because it is cheap, and a change then reaches the server with the next sample.
pub(crate) struct CapabilitiesSection {
    policy: Arc<PolicyHandle>,
    engines: Handle<Engines>,
}

impl CapabilitiesSection {
    /// Reports the live `policy` against the reachability read from `engines`.
    pub(crate) fn new(policy: Arc<PolicyHandle>, engines: Handle<Engines>) -> Self {
        Self { policy, engines }
    }
}

impl SectionProvider for CapabilitiesSection {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Fast
    }

    fn delivery(&self) -> Delivery {
        Delivery::OnChange {
            ignore: &["reportedAt"],
            refresh: REPORT_INTERVAL,
        }
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        let engines = engines::current(&self.engines.read());
        let report = Capabilities::new(&self.policy.current(), &engines, OffsetDateTime::now_utc());
        serde_json::to_value(report).ok()
    }
}

#[cfg(test)]
mod tests;
