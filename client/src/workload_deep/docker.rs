//! Exit and restart details from `docker inspect` documents.

use super::model::{ContainerState, Exit, MAX_MESSAGE_CHARS, MAX_NAME_CHARS, RunState};
use crate::engine_access::{
    Engine, LOCAL_CLUSTER, NO_NAMESPACE, bounded, bounded_tail, object_id, short_id, timestamp,
};
use serde_json::Value;

const COMPOSE_PROJECT_LABEL: &str = "com.docker.compose.project";
const REASON_OOM: &str = "OOMKilled";
const REASON_ERROR: &str = "Error";
const REASON_COMPLETED: &str = "Completed";

/// Reads one container. Returns `None` for a document without an id or a name.
pub(super) fn container(inspect: &Value) -> Option<ContainerState> {
    let instance = short_id(inspect["Id"].as_str()?);
    let name = inspect["Name"].as_str()?.trim_start_matches('/');
    if instance.is_empty() || name.is_empty() {
        return None;
    }
    let project = inspect["Config"]["Labels"][COMPOSE_PROJECT_LABEL]
        .as_str()
        .filter(|project| !project.is_empty())
        .unwrap_or(NO_NAMESPACE);
    let state = &inspect["State"];
    Some(ContainerState {
        id: object_id(Engine::Docker, LOCAL_CLUSTER, project, "container", name),
        engine: Engine::Docker.name(),
        namespace: None,
        name: bounded(name, MAX_NAME_CHARS),
        instance,
        state: run_state(state["Status"].as_str()),
        restart_count: inspect["RestartCount"]
            .as_u64()
            .and_then(|count| u32::try_from(count).ok()),
        started_at: state["StartedAt"].as_str().and_then(timestamp),
        waiting: None,
        last_exit: last_exit(state),
    })
}

fn run_state(status: Option<&str>) -> RunState {
    match status {
        Some("created") => RunState::Created,
        Some("running") => RunState::Running,
        Some("paused") => RunState::Paused,
        Some("restarting") => RunState::Restarting,
        Some("removing") => RunState::Removing,
        Some("exited") => RunState::Exited,
        Some("dead") => RunState::Dead,
        _ => RunState::Unknown,
    }
}

/// The exit of the last finished run. A running or paused container has none: Docker keeps no
/// record of an earlier run, so its absence means unknown, not a clean exit.
fn last_exit(state: &Value) -> Option<Exit> {
    if state["Running"].as_bool() == Some(true) {
        return None;
    }
    let finished_at = state["FinishedAt"].as_str().and_then(timestamp);
    let oom_killed = state["OOMKilled"].as_bool() == Some(true);
    let error = state["Error"].as_str().filter(|text| !text.is_empty());
    if finished_at.is_none() && error.is_none() && !oom_killed {
        return None;
    }
    let code = state["ExitCode"]
        .as_i64()
        .and_then(|code| i32::try_from(code).ok())?;
    Some(Exit {
        code,
        reason: reason(oom_killed, error.is_some(), code).to_owned(),
        oom_killed,
        signal: None,
        message: error.map(|text| bounded_tail(text, MAX_MESSAGE_CHARS)),
        finished_at,
    })
}

fn reason(oom_killed: bool, failed_to_run: bool, code: i32) -> &'static str {
    if oom_killed {
        REASON_OOM
    } else if failed_to_run || code != 0 {
        REASON_ERROR
    } else {
        REASON_COMPLETED
    }
}

/// Reads every container document of a listing and skips the malformed ones.
pub(super) fn containers(inspects: &[Value]) -> Vec<ContainerState> {
    inspects.iter().filter_map(container).collect()
}
