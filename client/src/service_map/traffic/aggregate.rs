//! Turns the established connections of the workloads into observed flows.
//!
//! Every connection is counted once, at its client end. The server end of a connection of a
//! listening port is skipped, because its client is either another workload that counts it or a
//! machine the snapshot does not know. A connection is never guessed into a flow: when an end
//! belongs to no workload of the snapshot, to more than one, or when the direction cannot be told,
//! it is counted as unattributed or ambiguous instead.

use super::{
    index::{AddressIndex, Resolution, canonical, is_loopback, is_unspecified},
    model::{Connection, Counters, ExternalClass, Observed, Reading},
};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet, HashSet},
};

/// The far end of a flow.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Target {
    /// A workload of the snapshot, by its position in the index.
    Node(usize),
    /// An endpoint outside every known network.
    External(ExternalClass),
}

/// The established connections from one workload to one port of one target.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Flow {
    pub from: usize,
    pub to: Target,
    pub port: u16,
    pub connections: u32,
}

/// The flows of one reading and what became of every other connection.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Aggregation {
    pub flows: Vec<Flow>,
    pub counters: Counters,
}

type FlowKey = (usize, Target, u16);

enum Verdict {
    Flow(FlowKey),
    Inbound,
    Internal,
    Unattributed,
    Ambiguous,
}

fn bump(counter: &mut u32) {
    *counter = counter.saturating_add(1);
}

impl Counters {
    fn record(&mut self, verdict: &Verdict) {
        match verdict {
            Verdict::Flow(_) => bump(&mut self.attributed),
            Verdict::Inbound => bump(&mut self.inbound),
            Verdict::Internal => bump(&mut self.internal),
            Verdict::Unattributed => bump(&mut self.unattributed),
            Verdict::Ambiguous => bump(&mut self.ambiguous),
        }
    }
}

fn is_client_end(connection: &Connection, listening: &BTreeSet<u16>) -> bool {
    !listening.contains(&connection.local.port())
}

fn client_ends(workloads: &[Observed]) -> HashSet<Connection> {
    workloads
        .iter()
        .flat_map(|workload| {
            workload
                .sockets
                .established
                .iter()
                .filter(|connection| is_client_end(connection, &workload.sockets.listening))
                .copied()
        })
        .collect()
}

fn classify(
    workload: usize,
    connection: &Connection,
    clients: &HashSet<Connection>,
    index: &AddressIndex,
) -> Verdict {
    let (local, remote) = (connection.local.ip(), connection.remote.ip());
    if is_loopback(local) || is_loopback(remote) || canonical(local) == canonical(remote) {
        return Verdict::Internal;
    }
    if is_unspecified(local) || is_unspecified(remote) {
        return Verdict::Unattributed;
    }
    let Some(network) = index.local_network(workload, local) else {
        return Verdict::Unattributed;
    };
    if clients.contains(&connection.reversed()) {
        return Verdict::Ambiguous;
    }
    let port = connection.remote.port();
    match index.resolve(network, remote) {
        Resolution::Node(target) if target == workload => Verdict::Internal,
        Resolution::Node(target) => Verdict::Flow((workload, Target::Node(target), port)),
        Resolution::Ambiguous => Verdict::Ambiguous,
        Resolution::Unknown if index.in_range(network, remote) => Verdict::Unattributed,
        Resolution::Unknown => {
            Verdict::Flow((workload, Target::External(ExternalClass::of(remote)), port))
        }
    }
}

/// Counts every connection of the reading into a flow or into the reason it is not one.
pub(super) fn aggregate(reading: &Reading, index: &AddressIndex) -> Aggregation {
    let clients = client_ends(&reading.workloads);
    let mut counters = Counters::default();
    let mut flows: BTreeMap<FlowKey, u32> = BTreeMap::new();
    for observed in &reading.workloads {
        let workload = index.position(&observed.node);
        for connection in &observed.sockets.established {
            let verdict = if is_client_end(connection, &observed.sockets.listening) {
                workload.map_or(Verdict::Unattributed, |workload| {
                    classify(workload, connection, &clients, index)
                })
            } else {
                Verdict::Inbound
            };
            counters.record(&verdict);
            if let Verdict::Flow(key) = verdict {
                bump(flows.entry(key).or_default());
            }
        }
    }
    let mut flows: Vec<Flow> = flows
        .into_iter()
        .map(|((from, to, port), connections)| Flow {
            from,
            to,
            port,
            connections,
        })
        .collect();
    flows.sort_by_key(|flow| (Reverse(flow.connections), flow.from, flow.to, flow.port));
    Aggregation { flows, counters }
}
