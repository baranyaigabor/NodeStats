//! The `cleanupInventory` section and the cleanup engine behind it.
//!
//! The inventory lists concrete, selectable objects: unused Docker images, dangling layers,
//! volumes, build cache records and stopped containers, the Kubernetes objects that can be told
//! apart read-only, and the size of the systemd journal. Every entry has a stable id, a kind, an
//! estimated reclaimable size and an `inUse` hint. It never offers a general prune: only exact
//! targets.
//!
//! The [`engine`] removes the targets a user selected. Right before it acts it validates every
//! selection again, skips what became used or disappeared meanwhile, and reports one result per
//! item so a partial failure can be retried item by item.

mod docker;
pub(crate) mod engine;
pub(crate) mod executor;
mod facts;
mod inspect;
pub(crate) mod job;
mod journal;
mod kube;
mod model;

#[cfg(test)]
mod facts_tests;
#[cfg(test)]
mod tests;

use crate::{
    engine_access::{
        Access, DockerEngine, Engine, EngineAccess, KubeEngine, LOCAL_CLUSTER, Link, NO_NAMESPACE,
        object_id,
    },
    scheduler::{Availability, Context, Tier},
    sections::{Delivery, SectionProvider},
    workloads::{output, tool},
};
use inspect::Inspected;
pub(crate) use model::ResourceKind;
use model::{KindSummary, ProjectFacts, RepositoryFacts, Resource};
use serde::Serialize;
use serde_json::Value;
use std::{collections::BTreeMap, time::Duration};

/// The section name used in the sample.
pub(crate) const SECTION: &str = "cleanupInventory";
/// Version of the section payload. Version 2 adds the `facts` of every resource and the
/// `projects` and `repositories` lists.
pub(crate) const REPORT_VERSION: u8 = 2;
/// The most resources one report lists. The totals in `summary` always cover every candidate.
pub(crate) const MAX_RESOURCES: usize = 300;
const REFRESH: Duration = Duration::from_secs(900);
const JOURNAL_NAME: &str = "journald";

/// The payload of the section.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    version: u8,
    engines: EngineAccess,
    system_log: Access,
    complete: bool,
    summary: Vec<KindSummary>,
    resources: Vec<Resource>,
    /// The compose projects of Docker, left out when Docker could not be read.
    #[serde(skip_serializing_if = "Option::is_none")]
    projects: Option<Vec<ProjectFacts>>,
    /// The image repositories of Docker, left out when Docker could not be read.
    #[serde(skip_serializing_if = "Option::is_none")]
    repositories: Option<Vec<RepositoryFacts>>,
}

/// What one collection read from Kubernetes.
pub(crate) struct KubeObjects {
    pub cluster: String,
    pub objects: Vec<Value>,
}

/// What one collection read, or why it could not.
pub(crate) struct Sources {
    pub docker: Result<Value, Access>,
    /// What the batched `docker inspect` calls returned; empty when they failed.
    pub docker_inspected: Inspected,
    pub kubernetes: Result<KubeObjects, Access>,
    pub journal_bytes: Result<u64, Access>,
}

fn journal_resource(bytes: u64) -> Resource {
    Resource {
        id: object_id(
            Engine::System,
            LOCAL_CLUSTER,
            NO_NAMESPACE,
            ResourceKind::SystemLog.segment(),
            JOURNAL_NAME,
        ),
        kind: ResourceKind::SystemLog,
        engine: Engine::System.name(),
        name: JOURNAL_NAME.to_owned(),
        instance: JOURNAL_NAME.to_owned(),
        estimated_bytes: Some(bytes),
        in_use: true,
        executable: ResourceKind::SystemLog.executable(),
        facts: None,
    }
}

fn summarize(resources: &[Resource]) -> Vec<KindSummary> {
    let mut by_kind: BTreeMap<ResourceKind, KindSummary> = BTreeMap::new();
    for resource in resources {
        let entry = by_kind.entry(resource.kind).or_insert(KindSummary {
            kind: resource.kind,
            count: 0,
            in_use_count: 0,
            reclaimable_bytes: 0,
        });
        entry.count += 1;
        if resource.in_use {
            entry.in_use_count += 1;
        } else {
            entry.reclaimable_bytes += resource.estimated_bytes.unwrap_or(0);
        }
    }
    by_kind.into_values().collect()
}

fn order(resources: &mut [Resource]) {
    resources.sort_by(|left, right| {
        left.in_use
            .cmp(&right.in_use)
            .then_with(|| right.estimated_bytes.cmp(&left.estimated_bytes))
            .then_with(|| left.id.cmp(&right.id))
    });
}

/// Builds the report from what the engines returned.
pub(crate) fn build(sources: &Sources) -> Report {
    let mut engines = EngineAccess::default();
    let mut resources = Vec::new();
    let mut projects = None;
    let mut repositories = None;
    match &sources.docker {
        Ok(usage) => {
            engines.docker = Access::Available;
            let inventory = docker::inventory(usage, &sources.docker_inspected);
            resources.extend(inventory.resources);
            projects = Some(inventory.projects);
            repositories = Some(inventory.repositories);
        }
        Err(access) => engines.docker = *access,
    }
    match &sources.kubernetes {
        Ok(snapshot) => {
            engines.kubernetes = Access::Available;
            resources.extend(kube::resources(&snapshot.objects, &snapshot.cluster));
        }
        Err(access) => engines.kubernetes = *access,
    }
    let system_log = match sources.journal_bytes {
        Ok(bytes) => {
            resources.push(journal_resource(bytes));
            Access::Available
        }
        Err(access) => access,
    };
    let summary = summarize(&resources);
    order(&mut resources);
    let truncated = resources.len() > MAX_RESOURCES;
    resources.truncate(MAX_RESOURCES);
    Report {
        version: REPORT_VERSION,
        complete: engines.is_conclusive() && system_log.is_conclusive() && !truncated,
        engines,
        system_log,
        summary,
        resources,
        projects,
        repositories,
    }
}

fn read_journal() -> Result<u64, Access> {
    if !cfg!(target_os = "linux") {
        return Err(Access::Unsupported);
    }
    let cli = tool("journalctl").ok_or(Access::Unavailable)?;
    let text = output(&cli, &["--disk-usage"]).ok_or(Access::Unknown)?;
    journal::parse_disk_usage(&text).ok_or(Access::Unknown)
}

fn read_kubernetes(engine: &KubeEngine) -> Result<KubeObjects, Access> {
    Ok(KubeObjects {
        cluster: engine.cluster(),
        objects: engine.items("pods,persistentvolumeclaims")?,
    })
}

/// Collects the section on the slow tier.
#[derive(Default)]
pub(crate) struct CleanupInventory {
    availability: Availability,
    docker: Link<DockerEngine>,
    kubernetes: Link<KubeEngine>,
}

impl CleanupInventory {
    fn read(&mut self) -> Sources {
        let mut docker_inspected = Inspected::default();
        let docker = match self.docker.get(DockerEngine::connect) {
            Ok(engine) => docker::read_usage(engine).inspect(|usage| {
                docker_inspected = inspect::read(engine, usage);
            }),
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
        Sources {
            docker,
            docker_inspected,
            kubernetes,
            journal_bytes: read_journal(),
        }
    }
}

impl SectionProvider for CleanupInventory {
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
