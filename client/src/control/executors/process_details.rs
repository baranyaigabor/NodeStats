//! The `processDetails` executor: inspects one process on demand for the Task Manager.
//!
//! Authorized by `Capability::ProcessRead` (read-only, mapped to `allow_task_management`, allowed
//! in read-only mode, and does not require `EngineKind::Processes`). Remote privacy gates apply
//! strictly (Decision D7): open file paths are NEVER sent remotely, and ports additionally require
//! `Capability::NetworkInventory`.

use super::{
    super::{
        denial,
        executor::{CommandExecutor, ExecutionRequest},
        outcome::Outcome,
    },
    Gate, arguments, not_a_host,
};
use crate::{
    policy::Capability,
    tasks::{self, details::DetailMode},
};
use serde::Deserialize;
use std::time::Duration;

/// The command kind of an on-demand process details request (`processDetails.v1`).
pub(crate) const KIND: &str = "processDetails";
const MAX_SNAPSHOT_AGE: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Arguments {
    pid: u32,
    started: String,
}

/// Reads on-demand details for a single process without sending open file paths remotely.
pub(crate) struct ProcessDetails {
    gate: Gate,
}

impl ProcessDetails {
    pub(crate) fn new(gate: Gate) -> Self {
        Self { gate }
    }
}

impl CommandExecutor for ProcessDetails {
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
        let authority = self.gate.authority(Duration::ZERO, MAX_SNAPSHOT_AGE);
        if let Err(refusal) = authority.authorize(Capability::ProcessRead, None, None) {
            return denial::outcome_for(refusal);
        }
        let include_ports = authority
            .policy
            .fresh()
            .allows(Capability::NetworkInventory);
        let Some(details) = tasks::inspect_process_details(
            args.pid,
            &args.started,
            DetailMode::Remote { include_ports },
        ) else {
            return Outcome::failed("invalidArguments", "The process target is malformed");
        };
        match serde_json::to_value(details) {
            Ok(payload) => Outcome::succeeded().with_process_details(payload),
            Err(_) => Outcome::failed("serializeFailed", "Could not serialize process details"),
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::{super::testing, *};
    use crate::{control::outcome::ResultStatus, engines::EngineState, policy::Flags};
    use serde_json::{Value, json};

    const REQUEST_ID: &str = "00000000-0000-4000-8000-000000000009";

    fn run(executor: &ProcessDetails, args: &Value) -> Outcome {
        executor.execute(&ExecutionRequest {
            id: REQUEST_ID,
            args,
        })
    }

    #[test]
    fn remote_process_details_works_in_read_only_mode_and_gates_paths_and_ports() {
        let flags = Flags {
            allow_task_management: true,
            read_only: true,
            ..Flags::default()
        };
        let (_dir, gate) = testing::gate(flags, true, EngineState::Denied);
        let executor = ProcessDetails::new(gate);
        let pid = std::process::id();
        let Some(started) = tasks::process_identity(pid) else {
            return;
        };

        let outcome = run(
            &executor,
            &json!({ "pid": pid, "started": started.to_string() }),
        );
        assert_eq!(outcome.status, ResultStatus::Succeeded, "{outcome:?}");
        let payload = outcome
            .output
            .as_ref()
            .and_then(|out| out.process_details.as_ref())
            .expect("processDetails payload");

        assert!(payload["openFiles"]["value"].get("paths").is_none());
        assert_eq!(payload["ports"]["ok"], false);
        assert_eq!(payload["ports"]["reason"], "permission");
    }

    #[test]
    fn remote_process_details_includes_ports_when_network_inventory_enabled() {
        let flags = Flags {
            allow_task_management: true,
            ..Flags::default()
        };
        let (dir, gate) = testing::gate(flags, true, EngineState::Available);
        let config = dir.path().join(crate::config::CONFIG_FILE);
        std::fs::write(
            &config,
            "allow_task_management = true\nallow_network_inventory = true\n",
        )
        .unwrap();

        let executor = ProcessDetails::new(gate);
        let pid = std::process::id();
        let Some(started) = tasks::process_identity(pid) else {
            return;
        };

        let outcome = run(
            &executor,
            &json!({ "pid": pid, "started": started.to_string() }),
        );
        assert_eq!(outcome.status, ResultStatus::Succeeded, "{outcome:?}");
        let payload = outcome
            .output
            .as_ref()
            .and_then(|out| out.process_details.as_ref())
            .expect("processDetails payload");

        assert!(payload["openFiles"]["value"].get("paths").is_none());
        assert_eq!(payload["ports"]["ok"], true);
    }

    #[test]
    fn remote_process_details_denies_without_task_management() {
        let (_dir, gate) = testing::gate(Flags::default(), true, EngineState::Available);
        let executor = ProcessDetails::new(gate);
        let outcome = run(&executor, &json!({ "pid": 1, "started": "1" }));
        assert_eq!(outcome.status, ResultStatus::Denied);
    }
}
