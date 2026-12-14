//! The `workloadDeep` section: why containers stopped and how full their volumes are.
//!
//! It extends the existing Docker and Kubernetes readers on the medium tier. Docker `State` and
//! Kubernetes container statuses keep the last exit (code, reason, `OOMKilled`) apart from the
//! current waiting reason, so an out-of-memory kill and a crash loop stay distinguishable. A
//! recreated container keeps its logical `id` but gets a new `instance`, which starts a new
//! generation. Persistent volume claims report a saturation only from real volume statistics.
//!
//! The section is delivered when it changes and at the latest every five minutes. The registry
//! freshness of the images lives in its own section, [`crate::image_freshness`], so a slow registry
//! can never delay this one.

pub(crate) mod claims;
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
use model::{ClaimState, ContainerState};
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

/// The section name used in the sample.
pub(crate) const SECTION: &str = "workloadDeep";
/// Version of the section payload.
pub(crate) const REPORT_VERSION: u8 = 1;
/// The most container records one report carries. The ones that need attention come first.
pub(crate) const MAX_CONTAINER_RECORDS: usize = 200;
/// The most claim records one report carries.
pub(crate) const MAX_CLAIM_RECORDS: usize = 60;
/// The longest gap between two deliveries of an unchanged report.
const REFRESH: Duration = Duration::from_secs(300);
const POD_KIND: &str = "Pod";
const CLAIM_KIND: &str = "PersistentVolumeClaim";

/// The payload of the section.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    version: u8,
    engines: EngineAccess,
    complete: bool,
    containers: Vec<ContainerState>,
    claims: Vec<ClaimState>,
}

/// What one collection read from Kubernetes.
pub(crate) struct KubeSnapshot {
    pub cluster: String,
    pub objects: Vec<Value>,
    pub summary: Option<Value>,
}

/// What one collection read from the engines, or why it could not.
pub(crate) struct Sources {
    pub docker: Result<Listing, Access>,
    pub kubernetes: Result<KubeSnapshot, Access>,
}

fn of_kind(objects: &[Value], kind: &str) -> Vec<Value> {
    objects
        .iter()
        .filter(|object| object["kind"].as_str() == Some(kind))
        .cloned()
        .collect()
}

fn order_and_cap<T>(
    mut records: Vec<T>,
    limit: usize,
    attention: impl Fn(&T) -> bool,
    id: impl Fn(&T) -> &str,
) -> (Vec<T>, bool) {
    records.sort_by(|left, right| {
        attention(right)
            .cmp(&attention(left))
            .then_with(|| id(left).cmp(id(right)))
    });
    let truncated = records.len() > limit;
    records.truncate(limit);
    (records, truncated)
}

/// Builds the report from what the engines returned.
pub(crate) fn build(sources: &Sources) -> Report {
    let mut engines = EngineAccess::default();
    let mut incomplete = false;
    let mut containers = Vec::new();
    let mut claim_records = Vec::new();
    match &sources.docker {
        Ok(listing) => {
            engines.docker = Access::Available;
            incomplete |= listing.truncated;
            containers.extend(docker::containers(&listing.items));
        }
        Err(access) => engines.docker = *access,
    }
    match &sources.kubernetes {
        Ok(snapshot) => {
            engines.kubernetes = Access::Available;
            let pods = of_kind(&snapshot.objects, POD_KIND);
            let objects = of_kind(&snapshot.objects, CLAIM_KIND);
            containers.extend(kube::containers(&pods, &snapshot.cluster));
            claim_records = claims::claims(
                &objects,
                &pods,
                snapshot.summary.as_ref(),
                &snapshot.cluster,
            );
        }
        Err(access) => engines.kubernetes = *access,
    }
    let (containers, containers_truncated) = order_and_cap(
        containers,
        MAX_CONTAINER_RECORDS,
        ContainerState::needs_attention,
        |container| &container.id,
    );
    let (claims, claims_truncated) = order_and_cap(
        claim_records,
        MAX_CLAIM_RECORDS,
        |claim| claim.mounted,
        |claim| &claim.id,
    );
    Report {
        version: REPORT_VERSION,
        complete: engines.is_conclusive()
            && !incomplete
            && !containers_truncated
            && !claims_truncated,
        engines,
        containers,
        claims,
    }
}

fn read_kubernetes(engine: &KubeEngine) -> Result<KubeSnapshot, Access> {
    let objects = engine.items("pods,persistentvolumeclaims")?;
    let has_claims = objects
        .iter()
        .any(|object| object["kind"].as_str() == Some(CLAIM_KIND));
    Ok(KubeSnapshot {
        cluster: engine.cluster(),
        summary: has_claims.then(|| engine.stats_summary().ok()).flatten(),
        objects,
    })
}

/// Collects the section on the medium tier.
#[derive(Default)]
pub(crate) struct WorkloadDeep {
    availability: Availability,
    docker: Link<DockerEngine>,
    kubernetes: Link<KubeEngine>,
}

impl WorkloadDeep {
    fn read(&mut self) -> Sources {
        let docker = match self.docker.get(DockerEngine::connect) {
            Ok(engine) => engine.containers(),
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

impl SectionProvider for WorkloadDeep {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Medium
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
