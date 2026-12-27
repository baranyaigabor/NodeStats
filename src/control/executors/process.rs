//! The `processForceQuit` executor: force quits one process of the user's own.
//!
//! It reuses the Task Manager implementation. The target is resolved directly against the live
//! operating system process by pid and start identity (never against a truncated snapshot), and
//! the policy is authorized again right before the signal is sent.

use super::{
    super::{
        denial,
        executor::{CommandExecutor, ExecutionRequest},
        outcome::Outcome,
    },
    Gate, TARGET_UNAVAILABLE, arguments, not_a_host,
};
use crate::{
    engines::EngineKind,
    policy::Capability,
    tasks::{
        ProcessActionCommand, ProcessActionKind, ProcessActionScope, ProcessPriority, TaskCommand,
        Tasks,
    },
};
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;

/// The command kind of a process force quit.
pub(crate) const KIND: &str = "processForceQuit";
/// The command kind of the extended process action command (`processAction.v1`).
pub(crate) const ACTION_KIND: &str = "processAction";
/// The oldest process snapshot a force quit may act on.
pub(crate) const MAX_SNAPSHOT_AGE: Duration = Duration::from_secs(5);

const KILLED: &str = "stopped";
const GONE: &str = "unavailable";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Arguments {
    pid: u32,
    started: String,
}

/// Force quits a process after the policy allowed it once more.
pub(crate) struct ProcessForceQuit {
    gate: Gate,
}

impl ProcessForceQuit {
    /// An executor behind `gate`. Agents of containers refuse every process command.
    pub(crate) fn new(gate: Gate) -> Self {
        Self { gate }
    }
}

impl CommandExecutor for ProcessForceQuit {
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
        let preflight = self.gate.authority(Duration::ZERO, MAX_SNAPSHOT_AGE);
        if let Err(refusal) =
            preflight.authorize(Capability::ProcessKill, Some(EngineKind::Processes), None)
        {
            return denial::outcome_for(refusal);
        }
        let Ok(command) = serde_json::from_value::<TaskCommand>(json!({
            "id": request.id,
            "pid": args.pid,
            "started": args.started,
        })) else {
            return Outcome::failed("invalidArguments", "The process target is malformed");
        };
        let authority = self.gate.authority(Duration::ZERO, MAX_SNAPSHOT_AGE);
        match Tasks::new().force_quit(command, &authority).status {
            KILLED => Outcome::succeeded(),
            GONE => Outcome::unavailable(
                TARGET_UNAVAILABLE,
                "The process is gone, changed or may not be quit",
            ),
            _ => Outcome::failed(
                "killFailed",
                "The operating system refused to stop the process",
            ),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ActionArguments {
    pid: u32,
    started: String,
    action: ProcessActionKind,
    #[serde(default)]
    scope: ProcessActionScope,
    #[serde(default)]
    priority: Option<ProcessPriority>,
}

/// Runs `processAction` (`quit`, `forceQuit`, `suspend`, `resume`, `setPriority`) for a process
/// or its descendant tree after authorizing against the live policy.
pub(crate) struct ProcessAction {
    gate: Gate,
}

impl ProcessAction {
    /// An executor behind `gate`. Agents of containers refuse every process command.
    pub(crate) fn new(gate: Gate) -> Self {
        Self { gate }
    }
}

impl CommandExecutor for ProcessAction {
    fn kind(&self) -> &'static str {
        ACTION_KIND
    }

    fn execute(&self, request: &ExecutionRequest<'_>) -> Outcome {
        if !self.gate.is_host() {
            return not_a_host();
        }
        let args: ActionArguments = match arguments(request.args) {
            Ok(args) => args,
            Err(outcome) => return outcome,
        };
        if args.action == ProcessActionKind::SetPriority && args.priority.is_none() {
            return Outcome::failed("invalidArguments", "priority is required for setPriority");
        }
        if args.action != ProcessActionKind::SetPriority && args.priority.is_some() {
            return Outcome::failed(
                "invalidArguments",
                "priority is only allowed for setPriority",
            );
        }
        let preflight = self.gate.authority(Duration::ZERO, MAX_SNAPSHOT_AGE);
        if let Err(refusal) =
            preflight.authorize(Capability::ProcessKill, Some(EngineKind::Processes), None)
        {
            return denial::outcome_for(refusal);
        }
        let command = ProcessActionCommand {
            id: request.id.to_owned(),
            pid: args.pid,
            started: args.started,
            action: args.action,
            scope: args.scope,
            priority: args.priority,
            expires_at: None,
        };
        let authority = self.gate.authority(Duration::ZERO, MAX_SNAPSHOT_AGE);
        let result = Tasks::new().process_action(command, &authority);
        let mut payload = json!({ "status": result.status });
        if let Some(counts) = result.counts {
            payload["counts"] = json!(counts);
        }
        if let Some(ref reason) = result.reason {
            payload["reason"] = json!(reason);
        }
        let message = result
            .reason
            .as_deref()
            .unwrap_or("The process action could not be completed");
        match result.status {
            "exited" | "stillRunning" | "done" => Outcome::succeeded().with_process_action(payload),
            "unavailable" => {
                Outcome::unavailable(TARGET_UNAVAILABLE, message).with_process_action(payload)
            }
            "notSupported" => {
                Outcome::unavailable(super::NOT_SUPPORTED, message).with_process_action(payload)
            }
            "denied" => Outcome::denied("policyDenied", message).with_process_action(payload),
            _ => Outcome::failed("actionFailed", message).with_process_action(payload),
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::{super::testing, *};
    use crate::{control::outcome::ResultStatus, engines::EngineState, policy::Flags};
    use serde_json::Value;
    use std::{
        process::{Child, Command, Stdio},
        time::Instant,
    };

    const REQUEST_ID: &str = "00000000-0000-4000-8000-000000000001";

    fn spawn_idle_process() -> Option<(Child, String)> {
        let executable = if cfg!(target_os = "macos") {
            "/bin/sleep"
        } else {
            "/usr/bin/sleep"
        };
        let child = Command::new(executable)
            .arg("30")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let started = crate::tasks::process_identity(child.id())?.to_string();
        Some((child, started))
    }

    fn run(executor: &ProcessForceQuit, args: &Value) -> Outcome {
        executor.execute(&ExecutionRequest {
            id: REQUEST_ID,
            args,
        })
    }

    fn target(child: &Child, started: &str) -> Value {
        json!({"pid": child.id(), "started": started})
    }

    fn summary(outcome: &Outcome) -> (ResultStatus, String) {
        let code = outcome
            .failure
            .as_ref()
            .map(|failure| failure.code().to_owned())
            .unwrap_or_default();
        (outcome.status, code)
    }

    fn grant() -> Flags {
        Flags {
            allow_task_management: true,
            ..Flags::default()
        }
    }

    fn stop(mut child: Child) {
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn a_granted_force_quit_stops_exactly_the_reported_process() {
        let (_dir, gate) = testing::gate(grant(), true, EngineState::Available);
        let executor = ProcessForceQuit::new(gate);
        let Some((mut child, started)) = spawn_idle_process() else {
            return;
        };
        let outcome = run(&executor, &target(&child, &started));
        assert_eq!(outcome.status, ResultStatus::Succeeded, "{outcome:?}");
        assert!(child.wait().is_ok());
    }

    #[test]
    fn a_revoked_policy_refuses_with_the_exact_reason_and_the_process_survives() {
        let (dir, gate) = testing::gate(Flags::default(), true, EngineState::Available);
        let executor = ProcessForceQuit::new(gate);
        let Some((mut child, started)) = spawn_idle_process() else {
            return;
        };
        let args = target(&child, &started);
        let config = dir.path().join(crate::config::CONFIG_FILE);

        std::fs::write(
            &config,
            "allow_task_management = true\nallow_process_kill = false\n",
        )
        .unwrap();
        assert_eq!(
            summary(&run(&executor, &args)),
            (ResultStatus::Denied, "capabilityMissing".to_owned())
        );

        std::fs::write(&config, "allow_task_management = true\nread_only = true\n").unwrap();
        assert_eq!(
            summary(&run(&executor, &args)),
            (ResultStatus::Denied, "readOnly".to_owned())
        );

        std::fs::write(&config, "read_only = false\n").unwrap();
        assert_eq!(
            summary(&run(&executor, &args)),
            (ResultStatus::Denied, "capabilityMissing".to_owned())
        );

        assert!(child.try_wait().unwrap().is_none());
        stop(child);
    }

    #[test]
    fn an_engine_that_cannot_signal_refuses_before_any_snapshot() {
        let (_dir, gate) = testing::gate(grant(), true, EngineState::Denied);
        let executor = ProcessForceQuit::new(gate);
        let started = Instant::now();
        assert_eq!(
            summary(&run(&executor, &json!({"pid": 1, "started": "1"}))),
            (ResultStatus::Denied, "engineDenied".to_owned())
        );
        assert!(started.elapsed() < Duration::from_millis(300));
    }

    #[test]
    fn a_process_that_changed_identity_is_unavailable_and_survives() {
        let (_dir, gate) = testing::gate(grant(), true, EngineState::Available);
        let executor = ProcessForceQuit::new(gate);
        let Some((mut child, started)) = spawn_idle_process() else {
            return;
        };
        let other = (started.parse::<u64>().unwrap() + 1).to_string();
        assert_eq!(
            summary(&run(&executor, &target(&child, &other))),
            (ResultStatus::Unavailable, "targetUnavailable".to_owned())
        );
        assert!(child.try_wait().unwrap().is_none());
        stop(child);
    }

    #[test]
    fn malformed_arguments_and_container_agents_are_refused_without_acting() {
        let (_dir, gate) = testing::gate(grant(), true, EngineState::Available);
        let host = ProcessForceQuit::new(gate);
        assert_eq!(
            summary(&run(&host, &json!({"pid": "one"}))),
            (ResultStatus::Failed, "invalidArguments".to_owned())
        );
        assert_eq!(
            summary(&run(
                &host,
                &json!({"pid": 1, "started": "1", "extra": true})
            )),
            (ResultStatus::Failed, "invalidArguments".to_owned())
        );
        let (_dir, gate) = testing::gate(grant(), false, EngineState::Available);
        let container = ProcessForceQuit::new(gate);
        assert_eq!(
            summary(&run(&container, &json!({"pid": 1, "started": "1"}))),
            (ResultStatus::Unavailable, "notSupported".to_owned())
        );
    }

    #[test]
    fn process_action_executor_validates_args_and_returns_typed_payload() {
        let (_dir, gate) = testing::gate(grant(), true, EngineState::Available);
        let executor = ProcessAction::new(gate);
        assert_eq!(executor.kind(), ACTION_KIND);

        let run_action = |args: &Value| {
            executor.execute(&ExecutionRequest {
                id: REQUEST_ID,
                args,
            })
        };

        assert_eq!(
            summary(&run_action(
                &json!({"pid": 42, "started": "1", "action": "setPriority"})
            )),
            (ResultStatus::Failed, "invalidArguments".to_owned())
        );
        assert_eq!(
            summary(&run_action(
                &json!({"pid": 42, "started": "1", "action": "quit", "priority": "low"})
            )),
            (ResultStatus::Failed, "invalidArguments".to_owned())
        );

        let Some((mut child, started)) = spawn_idle_process() else {
            return;
        };
        let outcome = run_action(&json!({
            "pid": child.id(),
            "started": started,
            "action": "quit",
            "scope": "process"
        }));
        assert_eq!(outcome.status, ResultStatus::Succeeded, "{outcome:?}");
        assert_eq!(
            outcome
                .output
                .as_ref()
                .and_then(|out| out.process_action.as_ref())
                .and_then(|pa| pa.get("status"))
                .and_then(Value::as_str),
            Some("exited")
        );
        let _ = child.wait();
    }
}
