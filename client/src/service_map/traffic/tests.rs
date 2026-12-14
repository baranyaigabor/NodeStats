mod addresses;
mod capability;
mod flows;
mod netstat_source;
#[cfg(unix)]
mod proc_source;
mod report;
mod sampler;
mod windows_source;

use super::model::{
    Attribution, Connection, Method, Observed, Reading, Sockets, Source, Support, Wanted,
};
use crate::{
    engine_access::{Access, Engine, LOCAL_CLUSTER, NO_NAMESPACE},
    service_map::model::{Node, NodeKind},
};
use std::{collections::BTreeSet, sync::Mutex};

const CLUSTER: &str = "local";

pub(super) fn network(name: &str, subnet: &str) -> Node {
    let mut node = Node::new(
        Engine::Docker,
        LOCAL_CLUSTER,
        NO_NAMESPACE,
        NodeKind::Network,
        name,
    );
    node.subnets = vec![subnet.to_owned()];
    node
}

pub(super) fn container(name: &str, instance: &str, addresses: &[(&str, &str)]) -> Node {
    let mut node = Node::new(
        Engine::Docker,
        LOCAL_CLUSTER,
        NO_NAMESPACE,
        NodeKind::Container,
        name,
    );
    node.instances = vec![instance.to_owned()];
    node.state = Some("running".to_owned());
    for (network, address) in addresses {
        node.add_address(network, (*address).to_owned());
    }
    node
}

pub(super) fn pod(name: &str, uid: &str, address: &str) -> Node {
    let mut node = Node::new(Engine::Kubernetes, CLUSTER, "shop", NodeKind::Pod, name);
    node.instances = vec![uid.to_owned()];
    node.state = Some("Running".to_owned());
    node.add_address(CLUSTER, address.to_owned());
    node
}

pub(super) fn service(name: &str, address: &str) -> Node {
    let mut node = Node::new(Engine::Kubernetes, CLUSTER, "shop", NodeKind::Service, name);
    node.add_address(CLUSTER, address.to_owned());
    node
}

pub(super) fn connection(local: &str, remote: &str) -> Connection {
    Connection {
        local: local.parse().unwrap(),
        remote: remote.parse().unwrap(),
    }
}

pub(super) fn sockets(listening: &[u16], established: &[(&str, &str)]) -> Sockets {
    Sockets {
        established: established
            .iter()
            .map(|(local, remote)| connection(local, remote))
            .collect(),
        listening: listening.iter().copied().collect::<BTreeSet<u16>>(),
    }
}

pub(super) fn observed(node: &Node, sockets: Sockets) -> Observed {
    Observed {
        node: node.id.clone(),
        sockets,
    }
}

pub(super) fn reading(workloads: Vec<Observed>) -> Reading {
    Reading {
        workloads,
        ..Reading::default()
    }
}

pub(super) struct Fixed {
    pub outcome: Result<Reading, Access>,
    pub support: Support,
    pub asked: Mutex<Vec<Wanted>>,
}

impl Fixed {
    pub(super) fn attributing(outcome: Result<Reading, Access>) -> Self {
        Self::with(
            outcome,
            Support {
                method: Method::ProcNetTcp,
                attribution: Attribution::Supported,
            },
        )
    }

    pub(super) fn with(outcome: Result<Reading, Access>, support: Support) -> Self {
        Self {
            outcome,
            support,
            asked: Mutex::new(Vec::new()),
        }
    }
}

impl Source for Fixed {
    fn support(&self) -> Support {
        self.support
    }

    fn read(&self, wanted: &[Wanted]) -> Result<Reading, Access> {
        self.asked.lock().unwrap().extend(wanted.iter().cloned());
        self.outcome.clone()
    }
}
