//! The `serviceMap` section: which workloads are connected, from what the engines declare.
//!
//! The graph has nodes with stable logical identifiers (`engine/cluster/namespace/kind/name`, never
//! a runtime id) and `configured` edges: Docker network membership and Kubernetes Service to Pod
//! links taken from EndpointSlices. A restarted Pod or a recreated container is the same node with
//! a new `instance`. The graph is stamped by the `collectedAt` of the section.
//!
//! An engine that cannot be read contributes no nodes and is named in `engines`, so a missing part
//! is never presented as an empty graph, and `complete` is false. Edges carry no traffic or error
//! counters, because no attributable traffic measurement exists yet: `trafficAccess` is
//! `unsupported` until one does.

mod docker;
mod kube;
mod model;

#[cfg(test)]
mod tests;

use crate::{
    engine_access::{
        Access, DockerEngine, Engine, EngineAccess, KubeEngine, LOCAL_CLUSTER, Link, Listing,
    },
    scheduler::{Availability, Context, Tier},
    sections::{Delivery, SectionProvider},
};
use model::{Edge, EngineEntry, Graph, Node};
use serde::Serialize;
use serde_json::Value;
use std::{collections::BTreeSet, time::Duration};

/// The section name used in the sample.
pub(crate) const SECTION: &str = "serviceMap";
/// Version of the section payload.
pub(crate) const REPORT_VERSION: u8 = 1;
/// The most nodes one report carries.
pub(crate) const MAX_NODES: usize = 400;
/// The most edges one report carries.
pub(crate) const MAX_EDGES: usize = 1000;
const REFRESH: Duration = Duration::from_secs(900);

/// The payload of the section.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    version: u8,
    engines: Vec<EngineEntry>,
    traffic_access: Access,
    complete: bool,
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    #[serde(skip)]
    access: EngineAccess,
}

/// What one collection read from Docker.
pub(crate) struct DockerTopology {
    pub containers: Listing,
    pub networks: Listing,
}

/// What one collection read from Kubernetes.
pub(crate) struct KubeTopology {
    pub cluster: String,
    pub objects: Vec<Value>,
}

/// What one collection read from the engines, or why it could not.
pub(crate) struct Sources {
    pub docker: Result<DockerTopology, Access>,
    pub kubernetes: Result<KubeTopology, Access>,
}

fn limit(graph: Graph) -> (Graph, bool) {
    let mut nodes = graph.nodes;
    let mut edges = graph.edges;
    nodes.sort_by(|left, right| left.id.cmp(&right.id));
    edges.sort_by(|left, right| left.id.cmp(&right.id));
    let mut truncated = nodes.len() > MAX_NODES;
    nodes.truncate(MAX_NODES);
    let kept: BTreeSet<&str> = nodes.iter().map(|node| node.id.as_str()).collect();
    let before = edges.len();
    edges.retain(|edge| kept.contains(edge.from.as_str()) && kept.contains(edge.to.as_str()));
    truncated |= edges.len() < before || edges.len() > MAX_EDGES;
    edges.truncate(MAX_EDGES);
    (Graph { nodes, edges }, truncated)
}

/// Builds the report from what the engines returned.
pub(crate) fn build(sources: &Sources) -> Report {
    let mut access = EngineAccess::default();
    let mut cluster = None;
    let mut incomplete = false;
    let mut graph = Graph::default();
    match &sources.docker {
        Ok(topology) => {
            access.docker = Access::Available;
            incomplete |= topology.containers.truncated || topology.networks.truncated;
            let part = docker::graph(&topology.containers.items, &topology.networks.items);
            graph.nodes.extend(part.nodes);
            graph.edges.extend(part.edges);
        }
        Err(denial) => access.docker = *denial,
    }
    match &sources.kubernetes {
        Ok(topology) => {
            access.kubernetes = Access::Available;
            cluster = Some(topology.cluster.clone());
            let part = kube::graph(&topology.objects, &topology.cluster);
            graph.nodes.extend(part.nodes);
            graph.edges.extend(part.edges);
        }
        Err(denial) => access.kubernetes = *denial,
    }
    let (graph, truncated) = limit(graph);
    let engines = [
        EngineEntry::of(
            Engine::Docker,
            Some(LOCAL_CLUSTER.to_owned()),
            access.docker,
        ),
        EngineEntry::of(Engine::Kubernetes, cluster, access.kubernetes),
    ]
    .into_iter()
    .flatten()
    .collect();
    Report {
        version: REPORT_VERSION,
        complete: access.is_conclusive() && !incomplete && !truncated,
        engines,
        traffic_access: Access::Unsupported,
        nodes: graph.nodes,
        edges: graph.edges,
        access,
    }
}

fn read_docker(engine: &DockerEngine) -> Result<DockerTopology, Access> {
    Ok(DockerTopology {
        containers: engine.containers()?,
        networks: engine.networks()?,
    })
}

fn read_kubernetes(engine: &KubeEngine) -> Result<KubeTopology, Access> {
    Ok(KubeTopology {
        cluster: engine.cluster(),
        objects: engine.items("services,endpointslices.discovery.k8s.io,pods")?,
    })
}

/// Collects the section on the slow tier.
#[derive(Default)]
pub(crate) struct ServiceMap {
    availability: Availability,
    docker: Link<DockerEngine>,
    kubernetes: Link<KubeEngine>,
}

impl ServiceMap {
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

impl SectionProvider for ServiceMap {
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
        self.availability = report.access.availability();
        serde_json::to_value(report).ok()
    }
}
