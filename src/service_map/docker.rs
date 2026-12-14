//! Network membership of Docker containers.

use super::model::{Edge, Graph, MAX_NAME_CHARS, MAX_STATE_CHARS, Node, NodeKind, Relation};
use crate::engine_access::{DockerIdentity, Engine, LOCAL_CLUSTER, NO_NAMESPACE, bounded};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Clone)]
struct NetworkInfo {
    name: String,
    driver: Option<String>,
    subnets: Vec<String>,
}

fn networks_by_id(networks: &[Value]) -> BTreeMap<String, NetworkInfo> {
    networks
        .iter()
        .filter_map(|network| {
            let id = network["Id"].as_str()?;
            let name = network["Name"].as_str().filter(|name| !name.is_empty())?;
            let subnets = network["IPAM"]["Config"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|pool| pool["Subnet"].as_str())
                .map(str::to_owned)
                .collect();
            Some((
                id.to_owned(),
                NetworkInfo {
                    name: name.to_owned(),
                    driver: network["Driver"].as_str().map(str::to_owned),
                    subnets,
                },
            ))
        })
        .collect()
}

fn network_node(info: &NetworkInfo) -> Node {
    let mut node = Node::new(
        Engine::Docker,
        LOCAL_CLUSTER,
        NO_NAMESPACE,
        NodeKind::Network,
        &bounded(&info.name, MAX_NAME_CHARS),
    );
    node.driver = info.driver.clone();
    node.subnets = info.subnets.clone();
    node
}

fn container_node(identity: &DockerIdentity, inspect: &Value) -> Node {
    let mut node = Node::new(
        Engine::Docker,
        LOCAL_CLUSTER,
        namespace_of(&identity.id),
        NodeKind::Container,
        &bounded(&identity.name, MAX_NAME_CHARS),
    );
    node.instances = vec![identity.instance.clone()];
    node.state = inspect["State"]["Status"]
        .as_str()
        .map(|status| bounded(status, MAX_STATE_CHARS));
    node
}

fn namespace_of(container_id: &str) -> &str {
    container_id.split('/').nth(2).unwrap_or(NO_NAMESPACE)
}

fn addresses_of(endpoint: &Value) -> impl Iterator<Item = String> + '_ {
    ["IPAddress", "GlobalIPv6Address"]
        .into_iter()
        .filter_map(|key| endpoint[key].as_str())
        .filter(|address| !address.is_empty())
        .map(str::to_owned)
}

fn attachments(inspect: &Value) -> Vec<(&String, &Value)> {
    inspect["NetworkSettings"]["Networks"]
        .as_object()
        .map(|attached| attached.iter().collect())
        .unwrap_or_default()
}

fn network_info(known: &BTreeMap<String, NetworkInfo>, key: &str, endpoint: &Value) -> NetworkInfo {
    endpoint["NetworkID"]
        .as_str()
        .and_then(|id| known.get(id))
        .cloned()
        .unwrap_or_else(|| NetworkInfo {
            name: key.to_owned(),
            driver: None,
            subnets: Vec::new(),
        })
}

/// Builds the graph of container-to-network memberships.
///
/// The membership is read on the container side, so stopped containers keep their networks. An
/// address belongs to one membership only: two networks may hand out the same address, and nothing
/// here ever links two containers because their addresses look alike.
pub(super) fn graph(containers: &[Value], networks: &[Value]) -> Graph {
    let known = networks_by_id(networks);
    let mut nodes = BTreeMap::new();
    let mut edges = BTreeMap::new();
    for inspect in containers {
        let Some(identity) = DockerIdentity::of(inspect) else {
            continue;
        };
        let attached = attachments(inspect);
        if attached.is_empty() {
            continue;
        }
        let mut container = container_node(&identity, inspect);
        for (key, endpoint) in attached {
            let network = network_node(&network_info(&known, key, endpoint));
            let edge = Edge::configured(&network.id, Relation::Member, &container.id);
            edges.insert(edge.id.clone(), edge);
            for address in addresses_of(endpoint) {
                container.add_address(&network.name, address);
            }
            nodes.insert(network.id.clone(), network);
        }
        nodes.entry(container.id.clone()).or_insert(container);
    }
    Graph {
        nodes: nodes.into_values().collect(),
        edges: edges.into_values().collect(),
    }
}
