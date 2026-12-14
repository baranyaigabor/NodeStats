//! The optional traffic summary of the service map: observed edges from the established TCP
//! connections of the workloads.
//!
//! The summary is a sample, not a recording. It reads the connections that are established at the
//! moment of the read, so a connection that opens and closes between two reads is never seen, and
//! an edge only says that a connection was there. Counts are connections, never requests, and no
//! byte count is reported: no source has a counter that belongs to one connection and can be
//! attributed to a workload without privileges.
//!
//! The connections are read in the network namespace of every running workload of the snapshot and
//! mapped to the workloads through the addresses the engines reported in the same snapshot. What
//! cannot be mapped is counted as unattributed or ambiguous and never drawn.

mod aggregate;
mod index;
#[cfg(any(target_os = "linux", all(test, unix)))]
mod linux;
#[cfg(any(target_os = "macos", test))]
mod macos;
mod model;
#[cfg(test)]
mod tests;
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
mod unavailable;
#[cfg(any(windows, test))]
mod windows_table;

pub(super) use model::{Summary, Window};

use super::model::{Edge, Node, NodeKind};
use crate::engine_access::Access;
use aggregate::{Aggregation, Flow, Target, aggregate};
use index::AddressIndex;
use model::{Counters, Owner, Reading, Source, Wanted};
use std::collections::BTreeMap;
use time::OffsetDateTime;

/// The most observed edges one summary carries. The flows with the most connections are kept.
pub(super) const MAX_OBSERVED_EDGES: usize = 300;
/// The most workloads whose sockets are read in one summary.
const MAX_WORKLOADS: usize = 400;
const RUNNING_STATE: &str = "running";

/// What one sampling of the traffic produced.
#[derive(Debug)]
pub(super) struct Observation {
    pub access: Access,
    pub window: Option<Window>,
    pub summary: Option<Summary>,
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
}

impl Observation {
    fn unreadable(access: Access) -> Self {
        Self {
            access,
            window: None,
            summary: None,
            nodes: Vec::new(),
            edges: Vec::new(),
        }
    }
}

fn owner_of(node: &Node, instance: &str) -> Option<Owner> {
    match node.kind {
        NodeKind::Container => Some(Owner::Container(instance.to_owned())),
        NodeKind::Pod => Some(Owner::Pod(instance.to_owned())),
        NodeKind::Network | NodeKind::Service | NodeKind::External => None,
    }
}

fn is_running(node: &Node) -> bool {
    node.state
        .as_deref()
        .is_some_and(|state| state.eq_ignore_ascii_case(RUNNING_STATE))
}

/// The running workloads that have an address of their own. A workload without one shares the
/// network of its machine, so its sockets cannot be told from the machine's.
fn wanted_workloads(nodes: &[Node]) -> Vec<Wanted> {
    nodes
        .iter()
        .filter(|node| is_running(node) && !node.addresses.is_empty())
        .flat_map(|node| {
            node.instances.iter().filter_map(|instance| {
                Some(Wanted {
                    node: node.id.clone(),
                    owner: owner_of(node, instance)?,
                })
            })
        })
        .take(MAX_WORKLOADS)
        .collect()
}

fn target_node(target: Target, index: &AddressIndex) -> Node {
    match target {
        Target::Node(position) => index.node(position).clone(),
        Target::External(class) => Node::external(class.name()),
    }
}

fn materialize(flows: &[Flow], index: &AddressIndex) -> (Vec<Node>, Vec<Edge>) {
    let mut nodes: BTreeMap<String, Node> = BTreeMap::new();
    let mut edges = Vec::with_capacity(flows.len());
    for flow in flows {
        let from = index.node(flow.from);
        let to = target_node(flow.to, index);
        edges.push(Edge::observed(
            &from.id,
            &to.id,
            flow.port,
            flow.connections,
        ));
        nodes.entry(from.id.clone()).or_insert_with(|| from.clone());
        nodes.entry(to.id.clone()).or_insert(to);
    }
    (nodes.into_values().collect(), edges)
}

fn total_connections(reading: &Reading) -> u32 {
    let sockets: usize = reading
        .workloads
        .iter()
        .map(|workload| workload.sockets.established.len())
        .sum();
    u32::try_from(sockets)
        .unwrap_or(u32::MAX)
        .saturating_add(reading.host_connections)
}

fn summarize(
    source: &dyn Source,
    reading: &Reading,
    counters: Counters,
    truncated: bool,
) -> Summary {
    let support = source.support();
    Summary {
        method: reading.method.unwrap_or(support.method),
        attribution: support.attribution,
        workloads: u32::try_from(reading.workloads.len()).unwrap_or(u32::MAX),
        unobserved: reading.unobserved,
        connections: total_connections(reading),
        attributed: counters.attributed,
        inbound: counters.inbound,
        internal: counters.internal,
        unattributed: counters
            .unattributed
            .saturating_add(reading.host_connections),
        ambiguous: counters.ambiguous,
        truncated,
    }
}

/// Samples the established connections of the workloads of a snapshot.
pub(crate) struct Traffic {
    source: Box<dyn Source>,
    clock: fn() -> OffsetDateTime,
}

impl Traffic {
    /// A sampler that reads the connections with the means of this platform.
    pub(super) fn system() -> Self {
        Self::with_source(system_source(), OffsetDateTime::now_utc)
    }

    /// A sampler over another source and another clock.
    pub(super) fn with_source(source: Box<dyn Source>, clock: fn() -> OffsetDateTime) -> Self {
        Self { source, clock }
    }

    /// Reads the connections once and maps them to the nodes of the snapshot.
    ///
    /// `nodes` holds the workloads and the networks of one snapshot. An empty result is a result:
    /// when no connection is established there are no observed edges.
    pub(super) fn observe(&self, nodes: &[Node]) -> Observation {
        let from = (self.clock)();
        let index = AddressIndex::new(nodes);
        let reading = match self.source.read(&wanted_workloads(nodes)) {
            Ok(reading) => reading,
            Err(access) => return Observation::unreadable(access),
        };
        let Aggregation { flows, counters } = aggregate(&reading, &index);
        let kept = &flows[..flows.len().min(MAX_OBSERVED_EDGES)];
        let (nodes, edges) = materialize(kept, &index);
        Observation {
            access: Access::Available,
            window: Some(Window {
                from,
                to: (self.clock)(),
            }),
            summary: Some(summarize(
                self.source.as_ref(),
                &reading,
                counters,
                reading.truncated || kept.len() < flows.len(),
            )),
            nodes,
            edges,
        }
    }
}

#[cfg(target_os = "linux")]
fn system_source() -> Box<dyn Source> {
    Box::new(linux::ProcSource::system())
}

#[cfg(target_os = "macos")]
fn system_source() -> Box<dyn Source> {
    Box::new(macos::Macos::system())
}

#[cfg(windows)]
fn system_source() -> Box<dyn Source> {
    Box::new(windows_table::ExtendedTcpTable)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn system_source() -> Box<dyn Source> {
    Box::new(unavailable::Unavailable)
}
