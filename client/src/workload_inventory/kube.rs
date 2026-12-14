//! The images of Kubernetes controllers and the digests their pods run.

use super::model::{ImageEntry, MAX_NAME_CHARS, MAX_REFERENCE_CHARS, WorkloadKind, WorkloadRecord};
use crate::{
    engine_access::{Engine, bounded, object_id},
    image_reference::{ImageRef, repo_digest},
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const CONTROLLERS: [(&str, WorkloadKind, &str); 3] = [
    ("Deployment", WorkloadKind::Deployment, "deployment"),
    ("StatefulSet", WorkloadKind::StatefulSet, "statefulSet"),
    ("DaemonSet", WorkloadKind::DaemonSet, "daemonSet"),
];

type Key = (String, String);
type ControllerKey = (&'static str, String, String);
type Digests = BTreeMap<ControllerKey, BTreeMap<String, BTreeSet<String>>>;

fn of_kind<'a>(objects: &'a [Value], kind: &'a str) -> impl Iterator<Item = &'a Value> {
    objects
        .iter()
        .filter(move |object| object["kind"].as_str() == Some(kind))
}

fn key_of(object: &Value) -> Option<Key> {
    let name = object["metadata"]["name"]
        .as_str()
        .filter(|name| !name.is_empty())?;
    let namespace = object["metadata"]["namespace"].as_str().unwrap_or_default();
    Some((namespace.to_owned(), name.to_owned()))
}

fn owner<'a>(object: &'a Value, kind: &str) -> Option<&'a str> {
    object["metadata"]["ownerReferences"]
        .as_array()?
        .iter()
        .find(|reference| reference["kind"].as_str() == Some(kind))
        .and_then(|reference| reference["name"].as_str())
}

fn replica_set_owners(objects: &[Value]) -> BTreeMap<Key, String> {
    of_kind(objects, "ReplicaSet")
        .filter_map(|set| {
            let deployment = owner(set, "Deployment")?;
            Some((key_of(set)?, deployment.to_owned()))
        })
        .collect()
}

fn controller_of(
    pod: &Value,
    namespace: &str,
    replica_sets: &BTreeMap<Key, String>,
) -> Option<(&'static str, String)> {
    if let Some(set) = owner(pod, "ReplicaSet") {
        let deployment = replica_sets.get(&(namespace.to_owned(), set.to_owned()))?;
        return Some(("Deployment", deployment.clone()));
    }
    ["StatefulSet", "DaemonSet"]
        .into_iter()
        .find_map(|kind| Some((kind, owner(pod, kind)?.to_owned())))
}

fn pod_digests(objects: &[Value]) -> Digests {
    let replica_sets = replica_set_owners(objects);
    let mut digests = Digests::new();
    for pod in of_kind(objects, "Pod") {
        let Some((namespace, _)) = key_of(pod) else {
            continue;
        };
        let Some((kind, name)) = controller_of(pod, &namespace, &replica_sets) else {
            continue;
        };
        let statuses = pod["status"]["containerStatuses"]
            .as_array()
            .into_iter()
            .flatten();
        for status in statuses {
            let (Some(container), Some(image_id)) =
                (status["name"].as_str(), status["imageID"].as_str())
            else {
                continue;
            };
            if let Some((_, digest)) = repo_digest(image_id) {
                digests
                    .entry((kind, namespace.clone(), name.clone()))
                    .or_default()
                    .entry(container.to_owned())
                    .or_default()
                    .insert(digest);
            }
        }
    }
    digests
}

fn image_entry(container: &Value, known: Option<&BTreeSet<String>>) -> Option<ImageEntry> {
    let name = container["name"].as_str().filter(|name| !name.is_empty())?;
    let written = container["image"]
        .as_str()
        .filter(|text| !text.is_empty())?;
    let Some(parsed) = ImageRef::parse(written) else {
        return Some(ImageEntry::unparsed(
            bounded(name, MAX_NAME_CHARS),
            bounded(written, MAX_REFERENCE_CHARS),
        ));
    };
    Some(ImageEntry {
        container: bounded(name, MAX_NAME_CHARS),
        reference: bounded(written, MAX_REFERENCE_CHARS),
        repository: Some(format!("{}/{}", parsed.registry(), parsed.repository())),
        tag: parsed.tag().map(str::to_owned),
        digest: parsed.digest().map(str::to_owned),
        known_digests: known.into_iter().flatten().cloned().collect(),
    })
}

fn record(
    controller: &Value,
    kind: (&str, WorkloadKind, &str),
    cluster: &str,
    digests: &Digests,
) -> Option<WorkloadRecord> {
    let (namespace, name) = key_of(controller)?;
    let known = digests.get(&(kind.0, namespace.clone(), name.clone()));
    let images = controller["spec"]["template"]["spec"]["containers"]
        .as_array()?
        .iter()
        .filter_map(|container| {
            let by_container = container["name"].as_str().and_then(|n| known?.get(n));
            image_entry(container, by_container)
        })
        .collect();
    Some(WorkloadRecord {
        id: object_id(Engine::Kubernetes, cluster, &namespace, kind.2, &name),
        engine: Engine::Kubernetes.name(),
        kind: kind.1,
        cluster: cluster.to_owned(),
        namespace: Some(namespace),
        name: bounded(&name, MAX_NAME_CHARS),
        images,
    })
}

/// One record per Deployment, StatefulSet and DaemonSet. The digests come from the pods that
/// belong to the controller, through their owner references.
pub(super) fn records(objects: &[Value], cluster: &str) -> Vec<WorkloadRecord> {
    let digests = pod_digests(objects);
    CONTROLLERS
        .into_iter()
        .flat_map(|kind| {
            of_kind(objects, kind.0)
                .filter_map(|controller| record(controller, kind, cluster, &digests))
                .collect::<Vec<_>>()
        })
        .collect()
}
