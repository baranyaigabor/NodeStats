//! The images of Docker containers.

use super::model::{ImageEntry, MAX_NAME_CHARS, MAX_REFERENCE_CHARS, WorkloadKind, WorkloadRecord};
use crate::{
    engine_access::{DockerIdentity, Engine, LOCAL_CLUSTER, bounded},
    image_reference::{ImageRef, known_digest},
};
use serde_json::Value;
use std::collections::BTreeMap;

/// The ids of the images the containers use, so only those are inspected.
pub(super) fn image_ids(containers: &[Value]) -> Vec<String> {
    let mut ids: Vec<String> = containers
        .iter()
        .filter_map(|container| container["Image"].as_str().map(str::to_owned))
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

fn image_entry(
    container: &Value,
    name: &str,
    images: &BTreeMap<&str, &Value>,
) -> Option<ImageEntry> {
    let written = container["Config"]["Image"]
        .as_str()
        .filter(|text| !text.is_empty())?;
    let Some(parsed) = ImageRef::parse(written) else {
        return Some(ImageEntry::unparsed(
            bounded(name, MAX_NAME_CHARS),
            bounded(written, MAX_REFERENCE_CHARS),
        ));
    };
    let known = container["Image"]
        .as_str()
        .and_then(|id| images.get(id))
        .and_then(|image| known_digest(&parsed, &image["RepoDigests"]));
    Some(ImageEntry {
        container: bounded(name, MAX_NAME_CHARS),
        reference: bounded(written, MAX_REFERENCE_CHARS),
        repository: Some(format!("{}/{}", parsed.registry(), parsed.repository())),
        tag: parsed.tag().map(str::to_owned),
        digest: parsed.digest().map(str::to_owned),
        known_digests: known.into_iter().collect(),
    })
}

/// One record per container, whatever its state.
pub(super) fn records(containers: &[Value], images: &[Value]) -> Vec<WorkloadRecord> {
    let by_id: BTreeMap<&str, &Value> = images
        .iter()
        .filter_map(|image| Some((image["Id"].as_str()?, image)))
        .collect();
    containers
        .iter()
        .filter_map(|container| {
            let identity = DockerIdentity::of(container)?;
            let entry = image_entry(container, &identity.name, &by_id)?;
            Some(WorkloadRecord {
                id: identity.id,
                engine: Engine::Docker.name(),
                kind: WorkloadKind::Container,
                cluster: LOCAL_CLUSTER.to_owned(),
                namespace: None,
                name: bounded(&identity.name, MAX_NAME_CHARS),
                images: vec![entry],
            })
        })
        .collect()
}
