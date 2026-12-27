//! The `startupItemAction` executor: enables, disables, starts, stops, or restarts user-scope
//! startup items and services after re-checking `serviceControl` and protection rules.

use super::{
    super::{
        denial,
        executor::{CommandExecutor, ExecutionRequest},
        outcome::Outcome,
    },
    Gate, NOT_SUPPORTED, TARGET_UNAVAILABLE, arguments, not_a_host,
};
use crate::{
    policy::Capability,
    startup_items::{self, StartupItemAction, StartupItemActionCommand},
};
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;

/// The command kind of a startup item or service action (`startupItemAction.v1`).
pub(crate) const KIND: &str = "startupItemAction";
const MAX_STATE_AGE: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Arguments {
    id: String,
    action: StartupItemAction,
}

/// Executes `startupItemAction` commands after authorizing against the live policy.
pub(crate) struct StartupItemActionExecutor {
    gate: Gate,
}

impl StartupItemActionExecutor {
    /// An executor behind `gate`. Agents of containers refuse every startup item command.
    pub(crate) fn new(gate: Gate) -> Self {
        Self { gate }
    }
}

impl CommandExecutor for StartupItemActionExecutor {
    fn kind(&self) -> &'static str {
        KIND
    }

    fn execute(&self, request: &ExecutionRequest<'_>) -> Outcome {
        if !self.gate.is_host() {
            return not_a_host();
        }
        let args: Arguments = match arguments(request.args) {
            Ok(args) => args,
            Err(outcome) => return outcome,
        };
        if args.id.trim().is_empty() || args.id.chars().count() > 128 {
            return Outcome::failed("invalidArguments", "Startup item id is invalid");
        }
        let preflight = self.gate.authority(Duration::ZERO, MAX_STATE_AGE);
        if let Err(refusal) = preflight.authorize(Capability::ServiceControl, None, None) {
            return denial::outcome_for(refusal);
        }
        let authority = self.gate.authority(Duration::ZERO, MAX_STATE_AGE);
        let result = startup_items::execute_action(
            StartupItemActionCommand {
                id: args.id,
                action: args.action,
            },
            &authority,
        );
        let mut payload = json!({
            "status": result.status,
            "itemId": result.item_id,
            "action": result.action,
        });
        if let Some(ref observed) = result.observed {
            payload["observed"] = json!(observed);
        }
        if let Some(ref reason) = result.reason {
            payload["reason"] = json!(reason);
        }
        let message = result
            .reason
            .as_deref()
            .unwrap_or("The startup item action could not be completed");
        match result.status {
            "done" => Outcome::succeeded().with_startup_item_action(payload),
            "unavailable" => {
                Outcome::unavailable(TARGET_UNAVAILABLE, message).with_startup_item_action(payload)
            }
            "notSupported" => {
                Outcome::unavailable(NOT_SUPPORTED, message).with_startup_item_action(payload)
            }
            "denied" => Outcome::denied("policyDenied", message).with_startup_item_action(payload),
            _ => Outcome::failed("actionFailed", message).with_startup_item_action(payload),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{super::testing, *};
    use crate::{control::outcome::ResultStatus, engines::EngineState, policy::Flags};

    const REQUEST_ID: &str = "00000000-0000-4000-8000-000000000099";

    #[test]
    fn refuses_without_service_control_and_in_read_only_mode() {
        let (dir, gate) = testing::gate(Flags::default(), true, EngineState::Available);
        let executor = StartupItemActionExecutor::new(gate);
        assert_eq!(executor.kind(), KIND);

        let args = json!({ "id": "launchAgent:0123456789abcdef", "action": "disable" });
        let missing = executor.execute(&ExecutionRequest {
            id: REQUEST_ID,
            args: &args,
        });
        assert_eq!(missing.status, ResultStatus::Denied);
        assert_eq!(
            missing.failure.as_ref().map(|f| f.code()),
            Some("capabilityMissing")
        );

        let config = dir.path().join(crate::config::CONFIG_FILE);
        std::fs::write(&config, "allow_service_control = true\nread_only = true\n").unwrap();
        let read_only = executor.execute(&ExecutionRequest {
            id: REQUEST_ID,
            args: &args,
        });
        assert_eq!(read_only.status, ResultStatus::Denied);
        assert_eq!(
            read_only.failure.as_ref().map(|f| f.code()),
            Some("readOnly")
        );
    }

    #[test]
    fn rejects_invalid_arguments_and_container_agents() {
        let (_dir, gate) = testing::gate(Flags::default(), true, EngineState::Available);
        let executor = StartupItemActionExecutor::new(gate);
        for bad in [
            json!({ "id": "", "action": "disable" }),
            json!({ "id": "launchAgent:abc", "action": "delete" }),
            json!({ "id": "launchAgent:abc", "action": "disable", "extra": true }),
        ] {
            let outcome = executor.execute(&ExecutionRequest {
                id: REQUEST_ID,
                args: &bad,
            });
            assert_eq!(outcome.status, ResultStatus::Failed);
            assert_eq!(
                outcome.failure.as_ref().map(|f| f.code()),
                Some("invalidArguments")
            );
        }

        let (_dir, container_gate) = testing::gate(Flags::default(), false, EngineState::Available);
        let container = StartupItemActionExecutor::new(container_gate);
        let outcome = container.execute(&ExecutionRequest {
            id: REQUEST_ID,
            args: &json!({ "id": "launchAgent:abc", "action": "disable" }),
        });
        assert_eq!(outcome.status, ResultStatus::Unavailable);
        assert_eq!(
            outcome.failure.as_ref().map(|f| f.code()),
            Some(NOT_SUPPORTED)
        );
    }
}
