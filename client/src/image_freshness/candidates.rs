//! The images that run right now, with the digest each one was pulled as.

use crate::image_reference::{ImageRef, repo_digest};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// A tag reference that some container runs, with every digest it runs as.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Candidate {
    pub reference: ImageRef,
    pub running_digests: BTreeSet<String>,
    pub workloads: u32,
}

/// One running container before the grouping.
pub(super) struct Running {
    pub reference: ImageRef,
    pub digest: Option<String>,
}

/// The ids of the images that running Docker containers use, so only those get inspected.
pub(super) fn docker_image_ids(containers: &[Value]) -> Vec<String> {
    let ids: BTreeSet<String> = containers
        .iter()
        .filter(|container| container["State"]["Running"].as_bool() == Some(true))
        .filter_map(|container| container["Image"].as_str().map(str::to_owned))
        .collect();
    ids.into_iter().collect()
}

fn digest_for(reference: &ImageRef, entries: &Value) -> Option<String> {
    entries
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .filter_map(repo_digest)
        .find(|(candidate, _)| candidate.same_repository(reference))
        .map(|(_, digest)| digest)
}

/// The running Docker containers with the digest their image was pulled as.
pub(super) fn from_docker(containers: &[Value], images: &[Value]) -> Vec<Running> {
    let by_id: BTreeMap<&str, &Value> = images
        .iter()
        .filter_map(|image| Some((image["Id"].as_str()?, image)))
        .collect();
    containers
        .iter()
        .filter(|container| container["State"]["Running"].as_bool() == Some(true))
        .filter_map(|container| {
            let reference = ImageRef::parse(container["Config"]["Image"].as_str()?)?;
            let digest = container["Image"]
                .as_str()
                .and_then(|id| by_id.get(id))
                .and_then(|image| digest_for(&reference, &image["RepoDigests"]));
            Some(Running { reference, digest })
        })
        .collect()
}

/// The running containers of Kubernetes pods with the digest their image was pulled as.
pub(super) fn from_pods(pods: &[Value]) -> Vec<Running> {
    let mut running = Vec::new();
    for pod in pods {
        if pod["status"]["phase"].as_str() != Some("Running") {
            continue;
        }
        let specs = pod["spec"]["containers"].as_array();
        for status in pod["status"]["containerStatuses"]
            .as_array()
            .into_iter()
            .flatten()
        {
            if !status["state"]["running"].is_object() {
                continue;
            }
            let written = specs
                .into_iter()
                .flatten()
                .find(|spec| spec["name"] == status["name"])
                .and_then(|spec| spec["image"].as_str())
                .or_else(|| status["image"].as_str());
            let Some(reference) = written.and_then(ImageRef::parse) else {
                continue;
            };
            let digest = status["imageID"]
                .as_str()
                .and_then(repo_digest)
                .filter(|(from_id, _)| from_id.same_repository(&reference))
                .map(|(_, digest)| digest);
            running.push(Running { reference, digest });
        }
    }
    running
}

/// Groups running containers by the tag they run. References pinned to a digest cannot go stale
/// and are left out.
pub(super) fn group(running: impl IntoIterator<Item = Running>) -> Vec<Candidate> {
    let mut grouped: BTreeMap<String, Candidate> = BTreeMap::new();
    for item in running {
        if item.reference.digest().is_some() {
            continue;
        }
        let entry = grouped
            .entry(item.reference.canonical())
            .or_insert_with(|| Candidate {
                reference: item.reference.clone(),
                running_digests: BTreeSet::new(),
                workloads: 0,
            });
        entry.workloads += 1;
        entry.running_digests.extend(item.digest);
    }
    grouped.into_values().collect()
}
