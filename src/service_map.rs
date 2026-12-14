//! The `serviceMap` section: which workloads are connected, from what the engines declare.
//!
//! The graph has nodes with stable logical identifiers (`engine/cluster/namespace/kind/name`, never
//! a runtime id) and `configured` edges: Docker network membership and Kubernetes Service to Pod
//! links taken from EndpointSlices. A restarted Pod or a recreated container is the same node with
//! a new `instance`. The graph is stamped by the `collectedAt` of the section.
//!
//! An engine that cannot be read contributes no nodes and is named in `engines`, so a missing part
//! is never presented as an empty graph, and `complete` is false.
//!
//! With the `trafficSummary` capability granted the section also carries `observed` edges, drawn
//! from the TCP connections that were established while the section was collected. They are a
//! sample: they count connections, never requests, errors or bytes, and a connection that was
//! opened and closed between two collections is not in them. `trafficAccess` says whether the
//! connections could be read (`unsupported` while the capability is not granted or the platform has
//! no source), `trafficWindow` when they were read and `traffic` how many of them could be
//! attributed to a workload, so traffic that could not be attributed is never hidden.

mod docker;
mod kube;
mod model;
mod traffic;

#[cfg(test)]
mod tests;

use crate::{
    engine_access::{
        Access, DockerEngine, Engine, EngineAccess, KubeEngine, LOCAL_CLUSTER, Link, Listing,
    },
    policy::{Capability, PolicyHandle},
    scheduler::{Availability, Context, Tier},
    section_wire::fit_entries,
    sections::{Delivery, SectionProvider},
};
use model::{Edge, EdgeKind, EngineEntry, Graph, Node};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::Duration,
};
use traffic::{Observation, Summary, Traffic, Window};

/// The section name used in the sample.
pub(crate) const SECTION: &str = "serviceMap";
/// Version of the section payload.
pub(crate) const REPORT_VERSION: u8 = 1;
/// The most nodes one report carries.
pub(crate) const MAX_NODES: usize = 400;
/// The most configured edges one report carries. Observed edges are bounded separately by the
/// traffic summary.
pub(crate) const MAX_EDGES: usize = 1000;
const REFRESH: Duration = Duration::from_secs(900);

/// The payload of the section.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    version: u8,
    engines: Vec<EngineEntry>,
    traffic_access: Access,
    #[serde(skip_serializing_if = "Option::is_none")]
    traffic_window: Option<Window>,
    #[serde(skip_serializing_if = "Option::is_none")]
    traffic: Option<Summary>,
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
    nodes.sort_by(|left, right| left.id.cmp(&right.id));
    let mut truncated = nodes.len() > MAX_NODES;
    nodes.truncate(MAX_NODES);
    let kept: BTreeSet<&str> = nodes.iter().map(|node| node.id.as_str()).collect();
    let before = graph.edges.len();
    let mut edges: Vec<Edge> = graph
        .edges
        .into_iter()
        .filter(|edge| kept.contains(edge.from.as_str()) && kept.contains(edge.to.as_str()))
        .collect();
    truncated |= edges.len() < before;
    edges.sort_by(|left, right| (left.kind, &left.id).cmp(&(right.kind, &right.id)));
    let (observed, mut configured): (Vec<Edge>, Vec<Edge>) = edges
        .into_iter()
        .partition(|edge| edge.kind == EdgeKind::Observed);
    truncated |= configured.len() > MAX_EDGES;
    configured.truncate(MAX_EDGES);
    configured.extend(observed);
    (
        Graph {
            nodes,
            edges: configured,
        },
        truncated,
    )
}

struct Topology {
    graph: Graph,
    candidates: Vec<Node>,
    access: EngineAccess,
    cluster: Option<String>,
    incomplete: bool,
}

fn topology(sources: &Sources) -> Topology {
    let mut topology = Topology {
        graph: Graph::default(),
        candidates: Vec::new(),
        access: EngineAccess::default(),
        cluster: None,
        incomplete: false,
    };
    match &sources.docker {
        Ok(docker) => {
            topology.access.docker = Access::Available;
            topology.incomplete |= docker.containers.truncated || docker.networks.truncated;
            let part = docker::graph(&docker.containers.items, &docker.networks.items);
            topology.graph.nodes.extend(part.nodes);
            topology.graph.edges.extend(part.edges);
        }
        Err(denial) => topology.access.docker = *denial,
    }
    match &sources.kubernetes {
        Ok(kubernetes) => {
            topology.access.kubernetes = Access::Available;
            topology.cluster = Some(kubernetes.cluster.clone());
            let part = kube::graph(&kubernetes.objects, &kubernetes.cluster);
            topology.graph.nodes.extend(part.nodes);
            topology.graph.edges.extend(part.edges);
            topology.candidates = kube::candidates(&kubernetes.objects, &kubernetes.cluster);
        }
        Err(denial) => topology.access.kubernetes = *denial,
    }
    topology
}

fn merged(nodes: &[Node], candidates: Vec<Node>) -> Vec<Node> {
    let mut by_id: BTreeMap<String, Node> = nodes
        .iter()
        .map(|node| (node.id.clone(), node.clone()))
        .collect();
    for candidate in candidates {
        match by_id.get_mut(&candidate.id) {
            Some(known) => known.absorb(candidate),
            None => {
                by_id.insert(candidate.id.clone(), candidate);
            }
        }
    }
    by_id.into_values().collect()
}

fn with_observed_nodes(graph: &mut Graph, observed: Vec<Node>) {
    let mut by_id: BTreeMap<String, Node> = std::mem::take(&mut graph.nodes)
        .into_iter()
        .map(|node| (node.id.clone(), node))
        .collect();
    for node in observed {
        by_id.insert(node.id.clone(), node);
    }
    graph.nodes = by_id.into_values().collect();
}

fn engine_entries(access: &EngineAccess, cluster: Option<String>) -> Vec<EngineEntry> {
    [
        EngineEntry::of(
            Engine::Docker,
            Some(LOCAL_CLUSTER.to_owned()),
            access.docker,
        ),
        EngineEntry::of(Engine::Kubernetes, cluster, access.kubernetes),
    ]
    .into_iter()
    .flatten()
    .collect()
}

fn observe(graph: &mut Graph, candidates: Vec<Node>, traffic: &Traffic) -> Observation {
    let observation = traffic.observe(&merged(&graph.nodes, candidates));
    with_observed_nodes(graph, observation.nodes);
    graph.edges.extend(observation.edges);
    Observation {
        nodes: Vec::new(),
        edges: Vec::new(),
        ..observation
    }
}

/// Builds the report from what the engines returned.
///
/// With a `traffic` sampler the established connections are read once and mapped to the nodes of
/// the same snapshot. Without one the report is the configured topology only.
fn build(sources: &Sources, traffic: Option<&Traffic>) -> Report {
    let Topology {
        mut graph,
        candidates,
        access,
        cluster,
        incomplete,
    } = topology(sources);
    let observation = traffic.map(|traffic| observe(&mut graph, candidates, traffic));
    let (graph, truncated) = limit(graph);
    let (traffic_access, traffic_window, summary) = observation
        .map_or((Access::Unsupported, None, None), |observation| {
            (observation.access, observation.window, observation.summary)
        });
    Report {
        version: REPORT_VERSION,
        complete: access.is_conclusive() && !incomplete && !truncated,
        engines: engine_entries(&access, cluster),
        traffic_access,
        traffic_window,
        traffic: summary,
        nodes: graph.nodes,
        edges: graph.edges,
        access,
    }
}

impl Report {
    /// The wire value, with as many edges as fit the size budget of a section.
    ///
    /// The configured edges come first, so a crowded machine loses observed edges before
    /// configured ones, and a report that lost edges is not complete.
    fn into_value(mut self) -> Option<Value> {
        let edges = std::mem::take(&mut self.edges);
        let complete = self.complete;
        fit_entries(edges.len(), |shown| {
            self.edges = edges[..shown].to_vec();
            self.complete = complete && shown == edges.len();
            serde_json::to_value(&self).ok()
        })
        .map(|(value, _)| value)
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
pub(crate) struct ServiceMap {
    policy: Arc<PolicyHandle>,
    traffic: Traffic,
    availability: Availability,
    docker: Link<DockerEngine>,
    kubernetes: Link<KubeEngine>,
}

impl ServiceMap {
    /// A section that follows the live `trafficSummary` grant of `policy`.
    pub(crate) fn new(policy: Arc<PolicyHandle>) -> Self {
        Self::with_traffic(policy, Traffic::system())
    }

    fn with_traffic(policy: Arc<PolicyHandle>, traffic: Traffic) -> Self {
        Self {
            policy,
            traffic,
            availability: Availability::default(),
            docker: Link::default(),
            kubernetes: Link::default(),
        }
    }

    fn assemble(&self, sources: &Sources) -> Report {
        let traffic = self
            .policy
            .allows(Capability::TrafficSummary)
            .then_some(&self.traffic);
        build(sources, traffic)
    }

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
            ignore: &["trafficWindow"],
            refresh: REFRESH,
        }
    }

    fn availability(&self) -> Availability {
        self.availability
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        let sources = self.read();
        let report = self.assemble(&sources);
        self.availability = report.access.availability();
        report.into_value()
    }
}
