//! The `workloadInventory` section: which image every workload runs.
//!
//! It lists the image reference, its tag and the digests that are known to run for every
//! Kubernetes Deployment, StatefulSet and DaemonSet and for every Docker container, in canonical
//! order. The server diffs consecutive inventories, so a collection that could not read an engine
//! is marked `complete: false`, and a missing workload in such a report never means removal.

mod docker;
mod kube;
mod model;

#[cfg(test)]
mod tests;

use crate::{
    engine_access::{Access, DockerEngine, EngineAccess, KubeEngine, Link, Listing},
    scheduler::{Availability, Context, Tier},
    sections::{Delivery, SectionProvider},
};
use model::{Deployment, EngineContainer, WorkloadRecord};
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

/// The section name used in the sample.
pub(crate) const SECTION: &str = "workloadInventory";
/// Version of the section payload.
pub(crate) const REPORT_VERSION: u8 = 1;
/// The most workloads one report lists.
pub(crate) const MAX_WORKLOADS: usize = 400;
const REFRESH: Duration = Duration::from_secs(900);
const CONTROLLER_RESOURCES: &str = "deployments,statefulsets,daemonsets,replicasets,pods";

/// The payload of the section.
///
/// `deployments` is present exactly when Kubernetes was read and `containers` exactly when Docker
/// was read, so the server only reads a list as complete when its engine was. Fields that could
/// not be read are named in `unavailable`.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    version: u8,
    engines: EngineAccess,
    complete: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unavailable: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    deployments: Option<Vec<Deployment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    containers: Option<Vec<EngineContainer>>,
}

/// What one collection read from Docker.
pub(crate) struct DockerInventory {
    pub containers: Listing,
    pub images: Vec<Value>,
}

/// What one collection read from Kubernetes.
pub(crate) struct KubeInventory {
    pub cluster: String,
    pub objects: Vec<Value>,
}

/// What one collection read from the engines, or why it could not.
pub(crate) struct Sources {
    pub docker: Result<DockerInventory, Access>,
    pub kubernetes: Result<KubeInventory, Access>,
}

fn sorted(mut records: Vec<WorkloadRecord>) -> Vec<WorkloadRecord> {
    records.sort_by(|left, right| left.id.cmp(&right.id));
    for record in &mut records {
        record
            .images
            .sort_by(|left, right| left.container.cmp(&right.container));
    }
    records
}

fn bounded<Item>(mut items: Vec<Item>) -> (Vec<Item>, bool) {
    let truncated = items.len() > MAX_WORKLOADS;
    items.truncate(MAX_WORKLOADS);
    (items, truncated)
}

fn unreadable(field: &'static str, access: Access) -> Option<&'static str> {
    (!access.is_conclusive()).then_some(field)
}

/// Builds the report from what the engines returned.
pub(crate) fn build(sources: &Sources) -> Report {
    let mut engines = EngineAccess::default();
    let mut truncated = false;
    let mut containers = None;
    let mut deployments = None;
    match &sources.docker {
        Ok(inventory) => {
            engines.docker = Access::Available;
            truncated |= inventory.containers.truncated;
            let records = docker::records(&inventory.containers.items, &inventory.images);
            let (listed, cut) = bounded(sorted(records));
            truncated |= cut;
            containers = Some(listed.iter().filter_map(EngineContainer::of).collect());
        }
        Err(access) => engines.docker = *access,
    }
    match &sources.kubernetes {
        Ok(inventory) => {
            engines.kubernetes = Access::Available;
            let records = kube::records(&inventory.objects, &inventory.cluster);
            let (listed, cut) = bounded(sorted(records));
            truncated |= cut;
            deployments = Some(listed.iter().filter_map(Deployment::of).collect());
        }
        Err(access) => engines.kubernetes = *access,
    }
    Report {
        version: REPORT_VERSION,
        complete: engines.is_conclusive() && !truncated,
        unavailable: [
            unreadable("containers", engines.docker),
            unreadable("deployments", engines.kubernetes),
        ]
        .into_iter()
        .flatten()
        .collect(),
        engines,
        deployments,
        containers,
    }
}

fn read_docker(engine: &DockerEngine) -> Result<DockerInventory, Access> {
    let containers = engine.containers()?;
    let images = engine.images(&docker::image_ids(&containers.items))?;
    Ok(DockerInventory { containers, images })
}

fn read_kubernetes(engine: &KubeEngine) -> Result<KubeInventory, Access> {
    Ok(KubeInventory {
        cluster: engine.cluster(),
        objects: engine.items(CONTROLLER_RESOURCES)?,
    })
}

/// Collects the section on the slow tier.
#[derive(Default)]
pub(crate) struct WorkloadInventory {
    availability: Availability,
    docker: Link<DockerEngine>,
    kubernetes: Link<KubeEngine>,
}

impl WorkloadInventory {
    fn read(&mut self) -> Sources {
        let docker = match self.docker.get(DockerEngine::connect) {
            Ok(engine) => read_docker(engine),
            Err(access) => Err(*access),
        };
        let kubernetes = match self.kubernetes.get(KubeEngine::connect) {
            Ok(engine) => read_kubernetes(engine),
            Err(access) => Err(*access),
        };
        if docker.is_err() {
            self.docker.reset();
        }
        if kubernetes.is_err() {
            self.kubernetes.reset();
        }
        Sources { docker, kubernetes }
    }
}

impl SectionProvider for WorkloadInventory {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Slow
    }

    fn delivery(&self) -> Delivery {
        Delivery::OnChange {
            ignore: &[],
            refresh: REFRESH,
        }
    }

    fn availability(&self) -> Availability {
        self.availability
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        let report = build(&self.read());
        self.availability = report.engines.availability();
        serde_json::to_value(report).ok()
    }
}
