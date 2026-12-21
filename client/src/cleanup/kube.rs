//! Cleanup candidates that can be detected read-only in Kubernetes.
//!
//! They are listed so an administrator sees them. This release never removes them: that would need
//! the Kubernetes control capability and an executor of its own.

use super::model::{Resource, ResourceKind};
use crate::{
    engine_access::{Engine, bounded, object_id},
    workload_deep::claims::quantity_bytes,
};
use serde_json::Value;
use std::collections::BTreeSet;

const MAX_NAME_CHARS: usize = 253;
const FINISHED_PHASES: [&str; 2] = ["Succeeded", "Failed"];
const CLAIM_PHASE_BOUND: &str = "Bound";

type ClaimKey = (String, String);

fn of_kind<'a>(objects: &'a [Value], kind: &'a str) -> impl Iterator<Item = &'a Value> {
    objects
        .iter()
        .filter(move |object| object["kind"].as_str() == Some(kind))
}

fn name_and_namespace(object: &Value) -> Option<(String, String)> {
    let name = object["metadata"]["name"]
        .as_str()
        .filter(|name| !name.is_empty())?;
    let namespace = object["metadata"]["namespace"].as_str().unwrap_or_default();
    Some((namespace.to_owned(), name.to_owned()))
}

fn resource(
    kind: ResourceKind,
    cluster: &str,
    object: &Value,
    bytes: Option<u64>,
) -> Option<Resource> {
    let (namespace, name) = name_and_namespace(object)?;
    Some(Resource {
        id: object_id(
            Engine::Kubernetes,
            cluster,
            &namespace,
            kind.segment(),
            &name,
        ),
        kind,
        engine: Engine::Kubernetes.name(),
        name: bounded(&name, MAX_NAME_CHARS),
        instance: object["metadata"]["uid"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        estimated_bytes: bytes,
        in_use: false,
        executable: kind.executable(),
        facts: None,
    })
}

fn is_finished(pod: &Value) -> bool {
    pod["status"]["phase"]
        .as_str()
        .is_some_and(|phase| FINISHED_PHASES.contains(&phase))
}

fn mounted_claims(pods: &[Value]) -> BTreeSet<ClaimKey> {
    pods.iter()
        .filter(|pod| !is_finished(pod))
        .flat_map(|pod| {
            let namespace = pod["metadata"]["namespace"].as_str().unwrap_or_default();
            pod["spec"]["volumes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(move |volume| {
                    let claim = volume["persistentVolumeClaim"]["claimName"].as_str()?;
                    Some((namespace.to_owned(), claim.to_owned()))
                })
        })
        .collect()
}

fn capacity(claim: &Value) -> Option<u64> {
    claim["status"]["capacity"]["storage"]
        .as_str()
        .and_then(quantity_bytes)
}

/// The finished pods and the bound claims that no pod mounts.
///
/// A claim a pod that is still pending or running mounts is never listed, and neither is a claim
/// that is not bound yet.
pub(super) fn resources(objects: &[Value], cluster: &str) -> Vec<Resource> {
    let pods: Vec<Value> = of_kind(objects, "Pod").cloned().collect();
    let mounted = mounted_claims(&pods);
    let finished = pods
        .iter()
        .filter(|pod| is_finished(pod))
        .filter_map(|pod| resource(ResourceKind::FinishedPod, cluster, pod, None));
    let unused = of_kind(objects, "PersistentVolumeClaim")
        .filter(|claim| claim["status"]["phase"].as_str() == Some(CLAIM_PHASE_BOUND))
        .filter(|claim| name_and_namespace(claim).is_some_and(|key| !mounted.contains(&key)))
        .filter_map(|claim| resource(ResourceKind::UnusedClaim, cluster, claim, capacity(claim)));
    finished.chain(unused).collect()
}
