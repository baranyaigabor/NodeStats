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
use model::WorkloadRecord;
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
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    version: u8,
    engines: EngineAccess,
    complete: bool,
    workloads: Vec<WorkloadRecord>,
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

/// Builds the report from what the engines returned.
pub(crate) fn build(sources: &Sources) -> Report {
    let mut engines = EngineAccess::default();
    let mut incomplete = false;
    let mut workloads = Vec::new();
    match &sources.docker {
        Ok(inventory) => {
            engines.docker = Access::Available;
            incomplete |= inventory.containers.truncated;
            workloads.extend(docker::records(
                &inventory.containers.items,
                &inventory.images,
            ));
        }
        Err(access) => engines.docker = *access,
    }
    match &sources.kubernetes {
        Ok(inventory) => {
            engines.kubernetes = Access::Available;
            workloads.extend(kube::records(&inventory.objects, &inventory.cluster));
        }
        Err(access) => engines.kubernetes = *access,
    }
    workloads.sort_by(|left, right| left.id.cmp(&right.id));
    for workload in &mut workloads {
        workload
            .images
            .sort_by(|left, right| left.container.cmp(&right.container));
    }
    let truncated = workloads.len() > MAX_WORKLOADS;
    workloads.truncate(MAX_WORKLOADS);
    Report {
        version: REPORT_VERSION,
        complete: engines.is_conclusive() && !incomplete && !truncated,
        engines,
        workloads,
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
