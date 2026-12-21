//! The cleanup of the local desktop collector.
//!
//! The desktop app reaches the collector through its command channel on stdin instead of the
//! control channel of a server. The job is the same one the control channel runs: the [`Cleanup`]
//! executor behind the same [`Gate`], so the `cleanup` and `dockerControl` capabilities, the
//! read-only mode, the engine probe and the check of every selected object right before its
//! removal apply unchanged. Only the transport differs: the result carries the command identifier
//! the app chose and the outcome in the shape of the control protocol.

use super::{Cleanup, DockerCleaner};
use crate::{
    control::{
        executor::{CommandExecutor, ExecutionRequest},
        executors::Gate,
        outcome::Outcome,
    },
    policy::PolicyHandle,
};
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::Arc;

/// The error code of a job that was refused because another cleanup is still running.
pub(crate) const CLEANUP_RUNNING: &str = "cleanupRunning";

/// What the local collector answers to one cleanup command.
#[derive(Debug, Serialize)]
pub(crate) struct LocalResult {
    id: String,
    #[serde(flatten)]
    outcome: Outcome,
}

/// Runs the cleanup of the selected `items` on this machine, or only checks them when `dry_run`.
///
/// `items` are the selections of the inventory exactly as the executor reads them. Nothing that is
/// not named is ever removed.
pub(crate) fn run(
    policy: Arc<PolicyHandle>,
    id: &str,
    dry_run: bool,
    items: Vec<Value>,
) -> LocalResult {
    run_with(
        &Cleanup::new(Gate::system(policy, true), DockerCleaner),
        id,
        dry_run,
        items,
    )
}

/// The answer to a cleanup command that arrived while another cleanup is still running.
pub(crate) fn busy(id: &str) -> LocalResult {
    LocalResult {
        id: id.to_owned(),
        outcome: Outcome::unavailable(
            CLEANUP_RUNNING,
            "Another cleanup is still running on this machine",
        ),
    }
}

/// Runs the cleanup with `executor`, so tests can replace the engine behind it.
pub(super) fn run_with(
    executor: &Cleanup,
    id: &str,
    dry_run: bool,
    items: Vec<Value>,
) -> LocalResult {
    let args = json!({"items": items, "dryRun": dry_run});
    LocalResult {
        id: id.to_owned(),
        outcome: executor.execute(&ExecutionRequest { id, args: &args }),
    }
}
