//! Service and EndpointSlice links to Pods.

use super::model::{Edge, Graph, MAX_NAME_CHARS, MAX_STATE_CHARS, Node, NodeKind, Port, Relation};
use crate::engine_access::{Engine, bounded};
use serde_json::Value;
use std::collections::BTreeMap;

const SERVICE_KIND: &str = "Service";
const POD_KIND: &str = "Pod";
const SLICE_KIND: &str = "EndpointSlice";
const SERVICE_NAME_LABEL: &str = "kubernetes.io/service-name";
const DEFAULT_PROTOCOL: &str = "tcp";
const HEADLESS_CLUSTER_IP: &str = "None";
const RUNNING_PHASE: &str = "Running";

type Key = (String, String);

fn of_kind<'a>(objects: &'a [Value], kind: &'a str) -> impl Iterator<Item = &'a Value> {
    objects
        .iter()
        .filter(move |object| object["kind"].as_str() == Some(kind))
}

fn key_of(object: &Value) -> Option<Key> {
    let name = object["metadata"]["name"]
        .as_str()
        .filter(|name| !name.is_empty())?;
    let namespace = object["metadata"]["namespace"].as_str().unwrap_or_default();
    Some((namespace.to_owned(), name.to_owned()))
}

fn service_node(service: &Value, key: &Key, cluster: &str) -> Node {
    let mut node = Node::new(
        Engine::Kubernetes,
        cluster,
        &key.0,
        NodeKind::Service,
        &bounded(&key.1, MAX_NAME_CHARS),
    );
    node.service_type = service["spec"]["type"]
        .as_str()
        .map(|kind| bounded(kind, MAX_STATE_CHARS));
    node
}

fn pod_node(pod: Option<&Value>, key: &Key, cluster: &str) -> Node {
    let mut node = Node::new(
        Engine::Kubernetes,
        cluster,
        &key.0,
        NodeKind::Pod,
        &bounded(&key.1, MAX_NAME_CHARS),
    );
    if let Some(pod) = pod {
        node.instances = pod["metadata"]["uid"]
            .as_str()
            .map(str::to_owned)
            .into_iter()
            .collect();
        node.state = pod["status"]["phase"]
            .as_str()
            .map(|phase| bounded(phase, MAX_STATE_CHARS));
    }
    node
}

fn slice_ports(slice: &Value) -> Vec<Port> {
    slice["ports"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|port| {
            Some(Port {
                port: u16::try_from(port["port"].as_u64()?).ok()?,
                protocol: Some(
                    port["protocol"]
                        .as_str()
                        .unwrap_or(DEFAULT_PROTOCOL)
                        .to_ascii_lowercase(),
                ),
            })
        })
        .collect()
}

fn pod_target(endpoint: &Value, slice_namespace: &str) -> Option<Key> {
    let target = &endpoint["targetRef"];
    if target["kind"].as_str() != Some(POD_KIND) {
        return None;
    }
    let name = target["name"].as_str().filter(|name| !name.is_empty())?;
    let namespace = target["namespace"].as_str().unwrap_or(slice_namespace);
    Some((namespace.to_owned(), name.to_owned()))
}

fn is_ready(endpoint: &Value) -> bool {
    endpoint["conditions"]["ready"].as_bool() != Some(false)
}

fn first_address(endpoint: &Value) -> Option<String> {
    endpoint["addresses"]
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .min()
        .map(str::to_owned)
}

struct Builder<'a> {
    cluster: &'a str,
    pods: BTreeMap<Key, &'a Value>,
    services: BTreeMap<String, Node>,
    served: BTreeMap<String, Node>,
    edges: BTreeMap<String, Edge>,
}

impl<'a> Builder<'a> {
    fn new(objects: &'a [Value], cluster: &'a str) -> Self {
        let services = of_kind(objects, SERVICE_KIND)
            .filter_map(|service| {
                let key = key_of(service)?;
                let node = service_node(service, &key, cluster);
                Some((node.id.clone(), node))
            })
            .collect();
        let pods = of_kind(objects, POD_KIND)
            .filter_map(|pod| Some((key_of(pod)?, pod)))
            .collect();
        Self {
            cluster,
            pods,
            services,
            served: BTreeMap::new(),
            edges: BTreeMap::new(),
        }
    }

    fn add_slice(&mut self, slice: &Value) {
        let Some((namespace, _)) = key_of(slice) else {
            return;
        };
        let Some(service_name) = slice["metadata"]["labels"][SERVICE_NAME_LABEL].as_str() else {
            return;
        };
        let service_id = Node::new(
            Engine::Kubernetes,
            self.cluster,
            &namespace,
            NodeKind::Service,
            &bounded(service_name, MAX_NAME_CHARS),
        )
        .id;
        if !self.services.contains_key(&service_id) {
            return;
        }
        let ports = slice_ports(slice);
        for endpoint in slice["endpoints"].as_array().into_iter().flatten() {
            match pod_target(endpoint, &namespace) {
                Some(key) => self.add_pod_edge(&service_id, &key, endpoint, &ports),
                None => self.count_unresolved(&service_id),
            }
        }
    }

    fn add_pod_edge(&mut self, service_id: &str, key: &Key, endpoint: &Value, ports: &[Port]) {
        let pod = pod_node(self.pods.get(key).copied(), key, self.cluster);
        let base = Edge::configured(service_id, Relation::Serves, &pod.id);
        let shares_node_address = self.pods.get(key).is_some_and(|pod| is_host_network(pod));
        let served = self.served.entry(pod.id.clone()).or_insert(pod);
        if let Some(address) = first_address(endpoint).filter(|_| !shares_node_address) {
            served.add_address(self.cluster, address);
        }
        let ready = is_ready(endpoint);
        for mut edge in per_port(base, ports) {
            edge.ready = Some(ready);
            self.insert_edge(edge);
        }
    }

    fn insert_edge(&mut self, edge: Edge) {
        match self.edges.get_mut(&edge.id) {
            Some(existing) => merge(existing, &edge),
            None => {
                self.edges.insert(edge.id.clone(), edge);
            }
        }
    }

    fn count_unresolved(&mut self, service_id: &str) {
        if let Some(service) = self.services.get_mut(service_id) {
            service.unresolved_endpoints = Some(service.unresolved_endpoints.unwrap_or(0) + 1);
        }
    }

    fn finish(self) -> Graph {
        Graph {
            nodes: self
                .services
                .into_values()
                .chain(self.served.into_values())
                .collect(),
            edges: self.edges.into_values().collect(),
        }
    }
}

fn per_port(base: Edge, ports: &[Port]) -> Vec<Edge> {
    if ports.is_empty() {
        vec![base]
    } else {
        ports
            .iter()
            .map(|port| base.clone().on_port(port))
            .collect()
    }
}

fn merge(existing: &mut Edge, other: &Edge) {
    existing.ready = Some(existing.ready.unwrap_or(false) || other.ready.unwrap_or(false));
}

/// Builds the graph of Services and the Pods their EndpointSlices point to.
///
/// A Pod is found through the `targetRef` of an endpoint, never through its address: Pod
/// addresses are reused and host network Pods share their node's address. An endpoint without a
/// Pod reference stays unresolved and is only counted on its Service. A Service that selects
/// nothing keeps its node and has no edges.
pub(super) fn graph(objects: &[Value], cluster: &str) -> Graph {
    let mut builder = Builder::new(objects, cluster);
    for slice in of_kind(objects, SLICE_KIND) {
        builder.add_slice(slice);
    }
    builder.finish()
}

fn is_running(pod: &Value) -> bool {
    pod["status"]["phase"].as_str() == Some(RUNNING_PHASE)
}

fn is_host_network(pod: &Value) -> bool {
    pod["spec"]["hostNetwork"].as_bool() == Some(true)
}

fn service_addresses(service: &Value) -> Vec<&str> {
    service["spec"]["clusterIPs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .chain(service["spec"]["clusterIP"].as_str())
        .filter(|address| !address.is_empty() && *address != HEADLESS_CLUSTER_IP)
        .collect()
}

fn pod_addresses(pod: &Value) -> Vec<&str> {
    pod["status"]["podIPs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry["ip"].as_str())
        .chain(pod["status"]["podIP"].as_str())
        .filter(|address| !address.is_empty())
        .collect()
}

fn with_addresses(mut node: Node, cluster: &str, addresses: Vec<&str>) -> Option<Node> {
    if addresses.is_empty() {
        return None;
    }
    for address in addresses {
        node.add_address(cluster, address.to_owned());
    }
    Some(node)
}

/// Builds the nodes the traffic summary maps connection addresses to.
///
/// A Service answers on its cluster addresses and a running Pod on its Pod addresses, both inside
/// the cluster. A Pod that is not running has given its address back, and a host network Pod
/// answers on the address of its node, which it shares with the node itself, so neither is a
/// candidate. These nodes only join the graph when an observed edge ends
/// at them, which keeps the configured graph independent of the traffic summary.
pub(super) fn candidates(objects: &[Value], cluster: &str) -> Vec<Node> {
    let services = of_kind(objects, SERVICE_KIND).filter_map(|service| {
        let node = service_node(service, &key_of(service)?, cluster);
        with_addresses(node, cluster, service_addresses(service))
    });
    let pods = of_kind(objects, POD_KIND)
        .filter(|pod| !is_host_network(pod) && is_running(pod))
        .filter_map(|pod| {
            let node = pod_node(Some(pod), &key_of(pod)?, cluster);
            with_addresses(node, cluster, pod_addresses(pod))
        });
    services.chain(pods).collect()
}
