//! The wire types of the service map.

use crate::engine_access::{Access, Engine, NO_NAMESPACE, object_id};
use serde::Serialize;

/// The longest name a node carries.
pub(super) const MAX_NAME_CHARS: usize = 253;
/// The only transport the traffic summary reads.
pub(super) const OBSERVED_PROTOCOL: &str = "tcp";
/// The longest state text a node carries.
pub(super) const MAX_STATE_CHARS: usize = 64;
/// The engine segment of the nodes that stand for endpoints outside every known network.
pub(super) const EXTERNAL_ENGINE: &str = "external";

/// What a node of the graph stands for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum NodeKind {
    /// A Docker network that has at least one member.
    Network,
    /// A Docker container.
    Container,
    /// A Kubernetes Service.
    Service,
    /// A Kubernetes Pod that a Service serves through.
    Pod,
    /// A class of endpoints outside every known network, such as the public internet.
    External,
}

impl NodeKind {
    /// The `kind` segment of the stable identifier.
    pub(super) const fn segment(self) -> &'static str {
        match self {
            Self::Network => "network",
            Self::Container => "container",
            Self::Service => "service",
            Self::Pod => "pod",
            Self::External => "endpoint",
        }
    }
}

/// An address of a node inside one network. The same address in two networks belongs to two
/// different things, so the network is part of it.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub(super) struct Address {
    pub network: String,
    pub address: String,
}

/// A logical node. Its `id` outlives the runtime object, `instances` name the current ones.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Node {
    pub id: String,
    pub kind: NodeKind,
    pub engine: &'static str,
    pub cluster: String,
    pub namespace: String,
    pub name: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub instances: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub addresses: Vec<Address>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub subnets: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unresolved_endpoints: Option<u32>,
}

impl Node {
    /// A node with the identifier derived from where it lives and what it is called.
    pub(super) fn new(
        engine: Engine,
        cluster: &str,
        namespace: &str,
        kind: NodeKind,
        name: &str,
    ) -> Self {
        Self {
            id: object_id(engine, cluster, namespace, kind.segment(), name),
            kind,
            engine: engine.name(),
            cluster: cluster.to_owned(),
            namespace: namespace.to_owned(),
            name: name.to_owned(),
            instances: Vec::new(),
            addresses: Vec::new(),
            state: None,
            driver: None,
            subnets: Vec::new(),
            service_type: None,
            unresolved_endpoints: None,
        }
    }

    /// The node that stands for one class of endpoints outside every known network.
    pub(super) fn external(class: &str) -> Self {
        Self {
            id: [
                EXTERNAL_ENGINE,
                NO_NAMESPACE,
                NO_NAMESPACE,
                "endpoint",
                class,
            ]
            .join("/"),
            kind: NodeKind::External,
            engine: EXTERNAL_ENGINE,
            cluster: NO_NAMESPACE.to_owned(),
            namespace: NO_NAMESPACE.to_owned(),
            name: class.to_owned(),
            instances: Vec::new(),
            addresses: Vec::new(),
            state: None,
            driver: None,
            subnets: Vec::new(),
            service_type: None,
            unresolved_endpoints: None,
        }
    }

    /// Takes over what another description of the same node knows and this one lacks.
    pub(super) fn absorb(&mut self, other: Self) {
        for address in other.addresses {
            self.add_address(&address.network, address.address);
        }
        if self.instances.is_empty() {
            self.instances = other.instances;
        }
        if self.state.is_none() {
            self.state = other.state;
        }
    }

    /// Remembers an address of the node once, keeping the addresses in canonical order.
    pub(super) fn add_address(&mut self, network: &str, address: String) {
        let entry = Address {
            network: network.to_owned(),
            address,
        };
        if let Err(position) = self.addresses.binary_search(&entry) {
            self.addresses.insert(position, entry);
        }
    }
}

/// Whether an edge comes from the configured topology or from measured traffic.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum EdgeKind {
    /// Declared by the engine: network membership or a Service endpoint.
    Configured,
    /// Seen as at least one established connection while the traffic was sampled.
    Observed,
}

/// How the source of an edge relates to its target.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Relation {
    /// A container is attached to a network.
    Member,
    /// A Service routes to a Pod.
    Serves,
}

/// A port a Service routes to.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Port {
    pub port: u16,
    pub protocol: Option<String>,
}

/// A connection between two nodes. It carries no request, error or byte counters: those would
/// need a measurement that is attributable to the edge. An observed edge only counts the
/// established connections it was seen with.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Edge {
    pub id: String,
    pub from: String,
    pub to: String,
    #[serde(rename = "type")]
    pub kind: EdgeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation: Option<Relation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ready: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connections: Option<u32>,
}

impl Edge {
    /// A configured edge whose identifier is derived from its ends and its relation.
    pub(super) fn configured(from: &str, relation: Relation, to: &str) -> Self {
        let name = match relation {
            Relation::Member => "member",
            Relation::Serves => "serves",
        };
        Self {
            id: format!("{from}>{name}>{to}"),
            from: from.to_owned(),
            to: to.to_owned(),
            kind: EdgeKind::Configured,
            relation: Some(relation),
            protocol: None,
            port: None,
            ready: None,
            connections: None,
        }
    }

    /// An observed TCP edge to `port` of the target, counting the connections it was seen with.
    pub(super) fn observed(from: &str, to: &str, port: u16, connections: u32) -> Self {
        Self {
            id: format!("{from}>observed>{to}:{OBSERVED_PROTOCOL}/{port}"),
            from: from.to_owned(),
            to: to.to_owned(),
            kind: EdgeKind::Observed,
            relation: None,
            protocol: Some(OBSERVED_PROTOCOL.to_owned()),
            port: Some(port),
            ready: None,
            connections: Some(connections),
        }
    }

    /// The edge restricted to one port, so every port of a link is an edge of its own.
    pub(super) fn on_port(mut self, port: &Port) -> Self {
        let protocol = port.protocol.as_deref().unwrap_or_default();
        self.id = format!("{}:{protocol}/{}", self.id, port.port);
        self.protocol.clone_from(&port.protocol);
        self.port = Some(port.port);
        self
    }
}

/// The nodes and edges one engine contributes.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Graph {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
}

/// Whether an engine could be read, in the vocabulary of the section registry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum EngineStatus {
    Ok,
    Denied,
    Unsupported,
    Unknown,
}

/// The access to one engine of the node. An engine that is not `ok` contributes no nodes, and the
/// server keeps what it knew of that engine instead of reading the gap as an empty map.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(super) struct EngineEntry {
    pub engine: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cluster: Option<String>,
    pub status: EngineStatus,
}

impl EngineEntry {
    /// The entry of an engine, or nothing for an engine that is absent or stopped: it has no
    /// objects, so the empty list of its nodes is the whole truth and needs no access state.
    pub(super) fn of(engine: Engine, cluster: Option<String>, access: Access) -> Option<Self> {
        let status = match access {
            Access::Available => EngineStatus::Ok,
            Access::Unavailable => return None,
            Access::Denied => EngineStatus::Denied,
            Access::Unsupported => EngineStatus::Unsupported,
            Access::Unknown => EngineStatus::Unknown,
        };
        Some(Self {
            engine: engine.name(),
            cluster,
            status,
        })
    }
}
