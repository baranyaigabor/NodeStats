//! The wire types of the service map.

use crate::engine_access::{Engine, object_id};
use serde::Serialize;

/// The longest name a node carries.
pub(super) const MAX_NAME_CHARS: usize = 253;
/// The longest state text a node carries.
pub(super) const MAX_STATE_CHARS: usize = 64;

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
}

impl NodeKind {
    /// The `kind` segment of the stable identifier.
    pub(super) const fn segment(self) -> &'static str {
        match self {
            Self::Network => "network",
            Self::Container => "container",
            Self::Service => "service",
            Self::Pod => "pod",
        }
    }
}

/// A logical node. Its `id` outlives the runtime object, `instance` identifies the current one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Node {
    pub id: String,
    pub kind: NodeKind,
    pub engine: &'static str,
    pub cluster: String,
    pub namespace: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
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
            instance: None,
            state: None,
            driver: None,
            subnets: Vec::new(),
            service_type: None,
            unresolved_endpoints: None,
        }
    }
}

/// Whether an edge comes from the configured topology or from measured traffic.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum EdgeKind {
    /// Declared by the engine: network membership or a Service endpoint.
    Configured,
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
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Port {
    pub port: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
}

/// A connection between two nodes. It carries no traffic or error counters: those would need an
/// attributable measurement, and there is none.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Edge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub kind: EdgeKind,
    pub relation: Relation,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ports: Vec<Port>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ready: Option<bool>,
}

impl Edge {
    /// A configured edge whose identifier is derived from its ends and its relation.
    pub(super) fn configured(source: &str, relation: Relation, target: &str) -> Self {
        let name = match relation {
            Relation::Member => "member",
            Relation::Serves => "serves",
        };
        Self {
            id: format!("{source}>{name}>{target}"),
            source: source.to_owned(),
            target: target.to_owned(),
            kind: EdgeKind::Configured,
            relation,
            address: None,
            ports: Vec::new(),
            ready: None,
        }
    }
}

/// The nodes and edges one engine contributes.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Graph {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
}
