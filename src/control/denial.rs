//! Translates a local refusal into the exact outcome the protocol knows.
//!
//! The error code of a refused command is one of the refusal reasons of the capability gate in
//! `docs/spec/control-protocol.md`: `readOnly`, `capabilityMissing`, `engineUnavailable`,
//! `engineDenied` or `engineUnknown`. A state that is too old for the command reports
//! `staleState`, an expired command the status `expired`.

use super::outcome::Outcome;
use crate::{
    engines::EngineState,
    policy::{Capability, Denial},
};

/// The refusal reason of a capability that read-only mode blocks.
pub(crate) const READ_ONLY: &str = "readOnly";
/// The refusal reason of a capability the policy does not grant.
pub(crate) const CAPABILITY_MISSING: &str = "capabilityMissing";
/// The refusal reason of an engine that cannot be reached.
pub(crate) const ENGINE_UNAVAILABLE: &str = "engineUnavailable";
/// The refusal reason of an engine this account may not use.
pub(crate) const ENGINE_DENIED: &str = "engineDenied";
/// The refusal reason of an engine nobody probed yet.
pub(crate) const ENGINE_UNKNOWN: &str = "engineUnknown";
/// The code of a command whose target state is too old to act on.
pub(crate) const STALE_STATE: &str = "staleState";

/// The outcome to report for a refusal at execution time.
pub(crate) fn outcome_for(denial: Denial) -> Outcome {
    let message = denial.to_string();
    match denial {
        Denial::ReadOnly(_) => Outcome::denied(READ_ONLY, &message),
        Denial::NotGranted(capability) => {
            Outcome::denied(CAPABILITY_MISSING, &describe(capability, &message))
        }
        Denial::Expired => Outcome::expired(),
        Denial::StaleState => Outcome::unavailable(STALE_STATE, &message),
        Denial::EngineUnreachable(_, EngineState::Denied) => {
            Outcome::denied(ENGINE_DENIED, &message)
        }
        Denial::EngineUnreachable(_, EngineState::Unknown) => {
            Outcome::unavailable(ENGINE_UNKNOWN, &message)
        }
        Denial::EngineUnreachable(_, EngineState::Unavailable | EngineState::Available) => {
            Outcome::unavailable(ENGINE_UNAVAILABLE, &message)
        }
    }
}

fn describe(capability: Capability, message: &str) -> String {
    format!(
        "{message}; enable {} in the agent configuration",
        capability.name()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{control::outcome::ResultStatus, engines::EngineKind};

    fn code(outcome: &Outcome) -> &str {
        outcome
            .failure
            .as_ref()
            .map(|failure| failure.code())
            .unwrap_or_default()
    }

    #[test]
    fn read_only_and_missing_grants_are_denied_with_their_refusal_reason() {
        let read_only = outcome_for(Denial::ReadOnly(Capability::ProcessKill));
        assert_eq!(
            (read_only.status, code(&read_only)),
            (ResultStatus::Denied, "readOnly")
        );
        let missing = outcome_for(Denial::NotGranted(Capability::DockerControl));
        assert_eq!(
            (missing.status, code(&missing)),
            (ResultStatus::Denied, "capabilityMissing")
        );
    }

    #[test]
    fn engine_states_keep_their_distinct_reasons() {
        let denied = outcome_for(Denial::EngineUnreachable(
            EngineKind::Docker,
            EngineState::Denied,
        ));
        assert_eq!(
            (denied.status, code(&denied)),
            (ResultStatus::Denied, "engineDenied")
        );
        let unknown = outcome_for(Denial::EngineUnreachable(
            EngineKind::Docker,
            EngineState::Unknown,
        ));
        assert_eq!(
            (unknown.status, code(&unknown)),
            (ResultStatus::Unavailable, "engineUnknown")
        );
        let gone = outcome_for(Denial::EngineUnreachable(
            EngineKind::Kubernetes,
            EngineState::Unavailable,
        ));
        assert_eq!(
            (gone.status, code(&gone)),
            (ResultStatus::Unavailable, "engineUnavailable")
        );
    }

    #[test]
    fn stale_state_and_expiry_are_not_policy_refusals() {
        let stale = outcome_for(Denial::StaleState);
        assert_eq!(
            (stale.status, code(&stale)),
            (ResultStatus::Unavailable, "staleState")
        );
        let expired = outcome_for(Denial::Expired);
        assert_eq!(
            (expired.status, code(&expired)),
            (ResultStatus::Expired, "commandExpired")
        );
    }
}
