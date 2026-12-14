//! Exit and waiting details from Kubernetes pod container statuses.

use super::model::{
    ContainerState, Exit, MAX_MESSAGE_CHARS, MAX_NAME_CHARS, MAX_REASON_CHARS, RunState, Waiting,
};
use crate::engine_access::{Engine, bounded, object_id, timestamp};
use serde_json::Value;

const REASON_OOM: &str = "OOMKilled";
const REASON_ERROR: &str = "Error";
const REASON_COMPLETED: &str = "Completed";
const STATUS_LISTS: [&str; 2] = ["containerStatuses", "initContainerStatuses"];

/// Reads every container status of every pod. Pods and statuses that lack a name are skipped.
pub(super) fn containers(pods: &[Value], cluster: &str) -> Vec<ContainerState> {
    pods.iter()
        .flat_map(|pod| pod_containers(pod, cluster))
        .collect()
}

fn pod_containers(pod: &Value, cluster: &str) -> Vec<ContainerState> {
    let (Some(namespace), Some(pod_name), Some(uid)) = (
        pod["metadata"]["namespace"].as_str(),
        pod["metadata"]["name"].as_str(),
        pod["metadata"]["uid"].as_str(),
    ) else {
        return Vec::new();
    };
    let pod_id = object_id(Engine::Kubernetes, cluster, namespace, "pod", pod_name);
    STATUS_LISTS
        .into_iter()
        .filter_map(|list| pod["status"][list].as_array())
        .flatten()
        .filter_map(|status| container(status, &pod_id, namespace, pod_name, uid))
        .collect()
}

fn container(
    status: &Value,
    pod_id: &str,
    namespace: &str,
    pod_name: &str,
    uid: &str,
) -> Option<ContainerState> {
    let name = status["name"].as_str().filter(|name| !name.is_empty())?;
    let (run_state, started_at) = run_state(&status["state"]);
    let terminated = object(&status["state"]["terminated"])
        .or_else(|| object(&status["lastState"]["terminated"]));
    Some(ContainerState {
        id: format!("{pod_id}/{name}"),
        engine: Engine::Kubernetes.name(),
        namespace: Some(namespace.to_owned()),
        name: bounded(&format!("{pod_name}/{name}"), MAX_NAME_CHARS),
        instance: uid.to_owned(),
        state: run_state,
        restart_count: status["restartCount"]
            .as_u64()
            .and_then(|count| u32::try_from(count).ok()),
        started_at,
        waiting: waiting(&status["state"]["waiting"]),
        last_exit: terminated.and_then(exit),
    })
}

fn object(value: &Value) -> Option<&Value> {
    value.is_object().then_some(value)
}

fn run_state(state: &Value) -> (RunState, Option<String>) {
    if state["running"].is_object() {
        let started = state["running"]["startedAt"].as_str().and_then(timestamp);
        (RunState::Running, started)
    } else if state["waiting"].is_object() {
        (RunState::Waiting, None)
    } else if state["terminated"].is_object() {
        (RunState::Terminated, None)
    } else {
        (RunState::Unknown, None)
    }
}

fn waiting(waiting: &Value) -> Option<Waiting> {
    let reason = waiting["reason"]
        .as_str()
        .filter(|reason| !reason.is_empty())?;
    Some(Waiting {
        reason: bounded(reason, MAX_REASON_CHARS),
        message: text(&waiting["message"]),
    })
}

fn exit(terminated: &Value) -> Option<Exit> {
    let code = terminated["exitCode"]
        .as_i64()
        .and_then(|code| i32::try_from(code).ok())?;
    let reason = terminated["reason"]
        .as_str()
        .filter(|reason| !reason.is_empty())
        .map(|reason| bounded(reason, MAX_REASON_CHARS))
        .unwrap_or_else(|| default_reason(code).to_owned());
    Some(Exit {
        code,
        oom_killed: reason == REASON_OOM,
        reason,
        signal: terminated["signal"]
            .as_i64()
            .and_then(|signal| i32::try_from(signal).ok())
            .filter(|signal| *signal > 0),
        message: text(&terminated["message"]),
        finished_at: terminated["finishedAt"].as_str().and_then(timestamp),
    })
}

fn default_reason(code: i32) -> &'static str {
    if code == 0 {
        REASON_COMPLETED
    } else {
        REASON_ERROR
    }
}

fn text(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|text| !text.is_empty())
        .map(|text| bounded(text, MAX_MESSAGE_CHARS))
}
