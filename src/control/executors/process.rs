//! The `processForceQuit` executor: force quits one process of the user's own.
//!
//! It reuses the Task Manager implementation. A fresh process snapshot decides whether the target
//! is still the same process (pid and start identity) and may be quit at all, and the policy is
//! authorized again right before the signal is sent. The snapshot is taken twice, a short while
//! apart, so the processes are ranked by real CPU use like the list the user picked the target from.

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
    tasks::{TaskCommand, Tasks},
};
use serde::Deserialize;
use serde_json::json;
use std::{
    thread,
    time::{Duration, Instant},
};

/// The command kind of a process force quit.
pub(crate) const KIND: &str = "processForceQuit";
/// The oldest process snapshot a force quit may act on.
pub(crate) const MAX_SNAPSHOT_AGE: Duration = Duration::from_secs(5);
/// The pause between the two snapshots, long enough for the CPU counters to move.
pub(crate) const CPU_SETTLE: Duration = Duration::from_millis(300);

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
        let mut tasks = Tasks::new();
        tasks.snapshot();
        thread::sleep(CPU_SETTLE);
        let processes = tasks.snapshot();
        let snapshot_taken = Instant::now();
        let Ok(command) = serde_json::from_value::<TaskCommand>(json!({
            "id": request.id,
            "pid": args.pid,
            "started": args.started,
        })) else {
            return Outcome::failed("invalidArguments", "The process target is malformed");
        };
        let authority = self
            .gate
            .authority(snapshot_taken.elapsed(), MAX_SNAPSHOT_AGE);
        match tasks.force_quit(command, &processes, &authority).status {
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

#[cfg(all(test, unix))]
mod tests {
    use super::{super::testing, *};
    use crate::{control::outcome::ResultStatus, engines::EngineState, policy::Flags};
    use serde_json::Value;
    use std::process::{Child, Command, Stdio};

    const REQUEST_ID: &str = "00000000-0000-4000-8000-000000000001";

    fn spawn_busy_process() -> Option<(Child, String)> {
        let child = Command::new("/bin/sh")
            .args(["-c", "while :; do :; done"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let mut tasks = Tasks::new();
        tasks.snapshot();
        thread::sleep(CPU_SETTLE);
        let started = tasks
            .snapshot()
            .into_iter()
            .filter_map(|process| serde_json::to_value(process).ok())
            .find(|process| process["pid"] == child.id() && process["canQuit"] == true)
            .and_then(|process| process["started"].as_str().map(str::to_owned))?;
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
        let Some((mut child, started)) = spawn_busy_process() else {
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
        let Some((mut child, started)) = spawn_busy_process() else {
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
        assert!(started.elapsed() < CPU_SETTLE);
    }

    #[test]
    fn a_process_that_changed_identity_is_unavailable_and_survives() {
        let (_dir, gate) = testing::gate(grant(), true, EngineState::Available);
        let executor = ProcessForceQuit::new(gate);
        let Some((mut child, started)) = spawn_busy_process() else {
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
}
