//! The `workloadAction` and `workloadLogs` executors for containers, deployments and pods.
//!
//! Both reuse the Workload Control implementation of the ingest path. The target must be part of
//! the inventory the latest sample reported, and the capability, the read-only switch, the age of
//! that inventory and the engine are checked again right before anything runs.

use super::{
    super::{
        denial,
        executor::{CommandExecutor, ExecutionRequest},
        inventory::WorkloadInventory,
        outcome::Outcome,
        wire::MAX_LOG_CHARS,
    },
    Gate, TARGET_UNAVAILABLE, arguments, not_a_host,
};
use crate::workload_control::{Command, Refusal};
use serde::Deserialize;
use serde_json::json;
use std::{sync::Arc, time::Duration};

/// The command kind of a start, stop or restart.
pub(crate) const ACTION_KIND: &str = "workloadAction";
/// The command kind of a log read.
pub(crate) const LOGS_KIND: &str = "workloadLogs";
/// The oldest workload inventory a command may act on.
pub(crate) const MAX_INVENTORY_AGE: Duration = Duration::from_secs(60);

const INVENTORY_MISSING: &str = "inventoryMissing";
const OPERATION_FAILED: &str = "operationFailed";
const LONGEST_TARGET: usize = 200;

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum ActionOperation {
    Start,
    Stop,
    Restart,
}

impl ActionOperation {
    const fn name(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Restart => "restart",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ActionArguments {
    target: String,
    operation: ActionOperation,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LogsArguments {
    target: String,
    max_chars: Option<usize>,
}

/// Runs a workload command against the newest published inventory.
#[derive(Clone)]
struct WorkloadRunner {
    gate: Gate,
    inventory: Arc<WorkloadInventory>,
}

impl WorkloadRunner {
    fn run(&self, id: &str, target: &str, operation: &str) -> Result<RunOutput, Outcome> {
        if !self.gate.is_host() {
            return Err(not_a_host());
        }
        if target.len() > LONGEST_TARGET {
            return Err(Outcome::failed(
                super::INVALID_ARGUMENTS,
                "The workload target is too long",
            ));
        }
        let Ok(command) = serde_json::from_value::<Command>(
            json!({"id": id, "target": target, "operation": operation}),
        ) else {
            return Err(Outcome::failed(
                super::INVALID_ARGUMENTS,
                "The workload command is malformed",
            ));
        };
        let Some(snapshot) = self.inventory.latest() else {
            return Err(Outcome::unavailable(
                INVENTORY_MISSING,
                "No workload inventory has been reported yet",
            ));
        };
        let authority = self.gate.authority(snapshot.age, MAX_INVENTORY_AGE);
        match command.refusal(&snapshot.metrics, &authority) {
            Some(Refusal::UnknownTarget) => {
                return Err(Outcome::unavailable(
                    TARGET_UNAVAILABLE,
                    "The target is not part of the reported workload inventory",
                ));
            }
            Some(Refusal::Denied(refusal)) => return Err(denial::outcome_for(refusal)),
            None => {}
        }
        let result = command.execute(&snapshot.metrics, &authority);
        match result.status() {
            "done" => Ok(RunOutput {
                logs: result.into_logs(),
            }),
            "failed" => Err(Outcome::failed(
                OPERATION_FAILED,
                "The container engine reported a failure",
            )),
            _ => Err(Outcome::unavailable(
                TARGET_UNAVAILABLE,
                "The target is gone or may not be controlled",
            )),
        }
    }
}

struct RunOutput {
    logs: Option<String>,
}

/// Starts, stops or restarts a workload.
pub(crate) struct WorkloadAction {
    runner: WorkloadRunner,
}

impl WorkloadAction {
    /// An executor that resolves targets in `inventory`.
    pub(crate) fn new(gate: Gate, inventory: Arc<WorkloadInventory>) -> Self {
        Self {
            runner: WorkloadRunner { gate, inventory },
        }
    }
}

impl CommandExecutor for WorkloadAction {
    fn kind(&self) -> &'static str {
        ACTION_KIND
    }

    fn execute(&self, request: &ExecutionRequest<'_>) -> Outcome {
        let args: ActionArguments = match arguments(request.args) {
            Ok(args) => args,
            Err(outcome) => return outcome,
        };
        match self
            .runner
            .run(request.id, &args.target, args.operation.name())
        {
            Ok(_) => Outcome::succeeded(),
            Err(outcome) => outcome,
        }
    }
}

/// Reads a bounded excerpt of the logs of a workload.
pub(crate) struct WorkloadLogs {
    runner: WorkloadRunner,
}

impl WorkloadLogs {
    /// An executor that resolves targets in `inventory`.
    pub(crate) fn new(gate: Gate, inventory: Arc<WorkloadInventory>) -> Self {
        Self {
            runner: WorkloadRunner { gate, inventory },
        }
    }
}

impl CommandExecutor for WorkloadLogs {
    fn kind(&self) -> &'static str {
        LOGS_KIND
    }

    fn execute(&self, request: &ExecutionRequest<'_>) -> Outcome {
        let args: LogsArguments = match arguments(request.args) {
            Ok(args) => args,
            Err(outcome) => return outcome,
        };
        let limit = args.max_chars.unwrap_or(MAX_LOG_CHARS);
        if limit == 0 || limit > MAX_LOG_CHARS {
            return Outcome::failed(
                super::INVALID_ARGUMENTS,
                "maxChars must be between 1 and 12000",
            );
        }
        match self.runner.run(request.id, &args.target, "logs") {
            Ok(output) => {
                Outcome::succeeded_with_logs(output.logs.unwrap_or_default()).with_log_limit(limit)
            }
            Err(outcome) => outcome,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{super::testing, *};
    use crate::{control::outcome::ResultStatus, engines::EngineState, policy::Flags};
    use serde_json::Value;

    const TARGET: &str = "workload.docker.0123456789ab";

    fn inventory() -> Arc<WorkloadInventory> {
        let inventory = Arc::new(WorkloadInventory::new());
        inventory.publish(vec![
            json!({"key": format!("{TARGET}.present"), "value": 1, "scope": "Workload inventory"}),
            json!({"key": format!("{TARGET}.control"), "value": 1}),
        ]);
        inventory
    }

    fn run(executor: &dyn CommandExecutor, args: &Value) -> Outcome {
        executor.execute(&ExecutionRequest {
            id: "00000000-0000-4000-8000-000000000002",
            args,
        })
    }

    fn summary(outcome: &Outcome) -> (ResultStatus, String) {
        let code = outcome
            .failure
            .as_ref()
            .map(|failure| failure.code().to_owned())
            .unwrap_or_default();
        (outcome.status, code)
    }

    fn workload_grant() -> Flags {
        Flags {
            allow_workload_management: true,
            ..Flags::default()
        }
    }

    fn action(flags: Flags, engines: EngineState) -> (tempfile::TempDir, WorkloadAction) {
        let (dir, gate) = testing::gate(flags, true, engines);
        (dir, WorkloadAction::new(gate, inventory()))
    }

    #[test]
    fn a_missing_grant_is_denied_with_capability_missing() {
        let (_dir, executor) = action(Flags::default(), EngineState::Available);
        let outcome = run(
            &executor,
            &json!({"target": TARGET, "operation": "restart"}),
        );
        assert_eq!(
            summary(&outcome),
            (ResultStatus::Denied, "capabilityMissing".to_owned())
        );
    }

    #[test]
    fn read_only_mode_wins_over_a_granted_capability() {
        let flags = Flags {
            read_only: true,
            ..workload_grant()
        };
        let (_dir, executor) = action(flags, EngineState::Available);
        let outcome = run(&executor, &json!({"target": TARGET, "operation": "stop"}));
        assert_eq!(
            summary(&outcome),
            (ResultStatus::Denied, "readOnly".to_owned())
        );
    }

    #[test]
    fn an_engine_that_is_not_reachable_is_reported_with_its_state() {
        for (state, expected, status) in [
            (
                EngineState::Unavailable,
                "engineUnavailable",
                ResultStatus::Unavailable,
            ),
            (EngineState::Denied, "engineDenied", ResultStatus::Denied),
            (
                EngineState::Unknown,
                "engineUnknown",
                ResultStatus::Unavailable,
            ),
        ] {
            let (_dir, executor) = action(workload_grant(), state);
            let outcome = run(&executor, &json!({"target": TARGET, "operation": "start"}));
            assert_eq!(summary(&outcome), (status, expected.to_owned()));
        }
    }

    #[test]
    fn a_target_outside_the_inventory_is_unavailable() {
        let (_dir, executor) = action(workload_grant(), EngineState::Available);
        let outcome = run(
            &executor,
            &json!({"target": "workload.docker.ffffffffffff", "operation": "start"}),
        );
        assert_eq!(
            summary(&outcome),
            (ResultStatus::Unavailable, "targetUnavailable".to_owned())
        );
    }

    #[test]
    fn without_any_inventory_no_target_resolves() {
        let (_dir, gate) = testing::gate(workload_grant(), true, EngineState::Available);
        let executor = WorkloadAction::new(gate, Arc::new(WorkloadInventory::new()));
        let outcome = run(&executor, &json!({"target": TARGET, "operation": "start"}));
        assert_eq!(
            summary(&outcome),
            (ResultStatus::Unavailable, "inventoryMissing".to_owned())
        );
    }

    #[test]
    fn an_inventory_older_than_the_window_is_stale() {
        let inventory = Arc::new(WorkloadInventory::new());
        inventory.publish_aged(
            vec![json!({"key": format!("{TARGET}.present"), "value": 1})],
            MAX_INVENTORY_AGE + Duration::from_secs(1),
        );
        let (_dir, gate) = testing::gate(workload_grant(), true, EngineState::Available);
        let executor = WorkloadAction::new(gate, inventory);
        let outcome = run(&executor, &json!({"target": TARGET, "operation": "start"}));
        assert_eq!(
            summary(&outcome),
            (ResultStatus::Unavailable, "staleState".to_owned())
        );
    }

    #[test]
    fn malformed_arguments_never_reach_the_engine() {
        let (_dir, executor) = action(workload_grant(), EngineState::Available);
        for args in [
            json!({"target": TARGET, "operation": "logs"}),
            json!({"target": TARGET, "operation": "delete"}),
            json!({"target": TARGET}),
            json!({"target": TARGET, "operation": "start", "extra": 1}),
            json!({"target": "x".repeat(300), "operation": "start"}),
        ] {
            assert_eq!(
                summary(&run(&executor, &args)),
                (ResultStatus::Failed, "invalidArguments".to_owned()),
                "{args}"
            );
        }
    }

    #[test]
    fn containers_agents_refuse_workload_commands() {
        let (_dir, gate) = testing::gate(workload_grant(), false, EngineState::Available);
        let executor = WorkloadAction::new(gate, inventory());
        let outcome = run(&executor, &json!({"target": TARGET, "operation": "start"}));
        assert_eq!(
            summary(&outcome),
            (ResultStatus::Unavailable, "notSupported".to_owned())
        );
    }

    #[test]
    fn log_reads_need_the_log_read_capability_and_a_valid_limit() {
        let (_dir, gate) = testing::gate(Flags::default(), true, EngineState::Available);
        let executor = WorkloadLogs::new(gate, inventory());
        assert_eq!(
            summary(&run(&executor, &json!({"target": TARGET}))),
            (ResultStatus::Denied, "capabilityMissing".to_owned())
        );
        for limit in [0, 12_001] {
            assert_eq!(
                summary(&run(
                    &executor,
                    &json!({"target": TARGET, "maxChars": limit})
                )),
                (ResultStatus::Failed, "invalidArguments".to_owned())
            );
        }
    }
}
