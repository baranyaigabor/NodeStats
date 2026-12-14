use super::{Fixed, container, network, observed, pod, reading, service, sockets};
use crate::{
    engine_access::Access,
    service_map::{
        model::{EdgeKind, Node},
        traffic::{
            MAX_OBSERVED_EDGES, Observation, Traffic,
            model::{Attribution, Method, Owner, Reading, Support},
        },
    },
};
use serde_json::json;
use std::sync::Arc;
use time::OffsetDateTime;

struct Shared(Arc<Fixed>);

impl crate::service_map::traffic::model::Source for Shared {
    fn support(&self) -> Support {
        self.0.support()
    }

    fn read(
        &self,
        wanted: &[crate::service_map::traffic::model::Wanted],
    ) -> Result<Reading, Access> {
        self.0.read(wanted)
    }
}

fn epoch() -> OffsetDateTime {
    OffsetDateTime::UNIX_EPOCH
}

fn sample(nodes: &[Node], source: Fixed) -> (Observation, Arc<Fixed>) {
    let source = Arc::new(source);
    let traffic = Traffic::with_source(Box::new(Shared(Arc::clone(&source))), epoch);
    (traffic.observe(nodes), source)
}

fn lab() -> Vec<Node> {
    vec![
        network("front", "10.0.0.0/24"),
        container("web", "aaaaaaaaaaaa", &[("front", "10.0.0.9")]),
        container("client", "bbbbbbbbbbbb", &[("front", "10.0.0.2")]),
    ]
}

#[test]
fn established_connections_become_observed_edges_with_connection_counts() {
    let nodes = lab();
    let outcome = Ok(reading(vec![
        observed(
            &nodes[2],
            sockets(
                &[],
                &[
                    ("10.0.0.2:40000", "10.0.0.9:8080"),
                    ("10.0.0.2:40001", "10.0.0.9:8080"),
                ],
            ),
        ),
        observed(
            &nodes[1],
            sockets(
                &[8080],
                &[
                    ("10.0.0.9:8080", "10.0.0.2:40000"),
                    ("10.0.0.9:8080", "10.0.0.2:40001"),
                ],
            ),
        ),
    ]));
    let (observation, _) = sample(&nodes, Fixed::attributing(outcome));
    assert_eq!(observation.access, Access::Available);
    assert_eq!(observation.edges.len(), 1);
    let edge = &observation.edges[0];
    assert_eq!(edge.kind, EdgeKind::Observed);
    assert_eq!(edge.from, nodes[2].id);
    assert_eq!(edge.to, nodes[1].id);
    assert_eq!(edge.port, Some(8080));
    assert_eq!(edge.protocol.as_deref(), Some("tcp"));
    assert_eq!(edge.connections, Some(2));
    assert!(edge.relation.is_none());
    let window = observation.window.unwrap();
    assert!(window.from <= window.to);
    let summary = observation.summary.unwrap();
    assert_eq!(summary.method, Method::ProcNetTcp);
    assert_eq!(summary.attribution, Attribution::Supported);
    assert_eq!(summary.workloads, 2);
    assert_eq!(summary.connections, 4);
    assert_eq!((summary.attributed, summary.inbound), (2, 2));
    assert!(!summary.truncated);
}

#[test]
fn an_observed_edge_carries_no_bytes_requests_or_errors() {
    let nodes = lab();
    let outcome = Ok(reading(vec![observed(
        &nodes[2],
        sockets(&[], &[("10.0.0.2:40000", "10.0.0.9:8080")]),
    )]));
    let (observation, _) = sample(&nodes, Fixed::attributing(outcome));
    let wire = serde_json::to_value(&observation.edges[0]).unwrap();
    assert_eq!(wire["type"], "observed");
    assert_eq!(wire["protocol"], "tcp");
    assert_eq!(wire["connections"], 1);
    for field in ["bytes", "requests", "errors", "relation", "ready"] {
        assert!(wire.get(field).is_none(), "{field}");
    }
}

#[test]
fn an_empty_window_means_no_edges_but_is_still_a_reading() {
    let nodes = lab();
    let outcome = Ok(reading(vec![
        observed(&nodes[1], sockets(&[8080], &[])),
        observed(&nodes[2], sockets(&[], &[])),
    ]));
    let (observation, _) = sample(&nodes, Fixed::attributing(outcome));
    assert_eq!(observation.access, Access::Available);
    assert!(observation.edges.is_empty());
    assert!(observation.nodes.is_empty());
    assert!(observation.window.is_some());
    let summary = observation.summary.unwrap();
    assert_eq!(summary.connections, 0);
    assert_eq!(summary.attributed, 0);
}

#[test]
fn denied_access_is_reported_and_never_shown_as_an_empty_window() {
    let nodes = lab();
    let (observation, _) = sample(&nodes, Fixed::attributing(Err(Access::Denied)));
    assert_eq!(observation.access, Access::Denied);
    assert!(observation.window.is_none());
    assert!(observation.summary.is_none());
    assert!(observation.edges.is_empty());
}

#[test]
fn every_failure_keeps_its_own_access_state() {
    let nodes = lab();
    for access in [Access::Unsupported, Access::Unavailable, Access::Unknown] {
        let (observation, _) = sample(&nodes, Fixed::attributing(Err(access)));
        assert_eq!(observation.access, access);
        assert!(observation.summary.is_none());
    }
}

#[test]
fn a_platform_without_attribution_only_counts_what_it_cannot_attribute() {
    let nodes = lab();
    let outcome = Ok(Reading {
        host_connections: 7,
        ..Reading::default()
    });
    let support = Support {
        method: Method::Netstat,
        attribution: Attribution::Unsupported,
    };
    let (observation, _) = sample(&nodes, Fixed::with(outcome, support));
    assert_eq!(observation.access, Access::Available);
    assert!(observation.edges.is_empty());
    let summary = observation.summary.unwrap();
    assert_eq!(summary.method, Method::Netstat);
    assert_eq!(summary.attribution, Attribution::Unsupported);
    assert_eq!(summary.connections, 7);
    assert_eq!(summary.unattributed, 7);
    assert_eq!(summary.workloads, 0);
}

#[test]
fn only_running_workloads_with_an_address_are_read() {
    let mut stopped = container("stopped", "cccccccccccc", &[("front", "10.0.0.5")]);
    stopped.state = Some("exited".to_owned());
    let host_network = container("host", "dddddddddddd", &[]);
    let mut nodes = lab();
    nodes.extend([
        stopped,
        host_network,
        pod("api-1", "uid-1", "10.244.0.5"),
        service("api", "10.96.0.10"),
    ]);
    let (_, source) = sample(&nodes, Fixed::attributing(Ok(Reading::default())));
    let mut asked: Vec<String> = source
        .asked
        .lock()
        .unwrap()
        .iter()
        .map(|wanted| wanted.node.clone())
        .collect();
    asked.sort();
    assert_eq!(
        asked,
        vec![
            nodes[2].id.clone(),
            nodes[1].id.clone(),
            "kubernetes/local/shop/pod/api-1".to_owned(),
        ]
    );
}

#[test]
fn a_restarted_pod_is_the_same_node_with_its_new_instance() {
    let before = vec![pod("api-1", "uid-old", "10.244.0.5")];
    let after = vec![pod("api-1", "uid-new", "10.244.0.5")];
    let (_, first) = sample(&before, Fixed::attributing(Ok(Reading::default())));
    let (_, second) = sample(&after, Fixed::attributing(Ok(Reading::default())));
    let first = first.asked.lock().unwrap()[0].clone();
    let second = second.asked.lock().unwrap()[0].clone();
    assert_eq!(first.node, second.node);
    assert_eq!(first.owner, Owner::Pod("uid-old".to_owned()));
    assert_eq!(second.owner, Owner::Pod("uid-new".to_owned()));
}

#[test]
fn a_restarted_pod_keeps_the_edge_identifier() {
    let client = |uid: &str| {
        vec![
            pod("web-1", uid, "10.244.0.5"),
            pod("api-1", "uid-api", "10.244.0.6"),
        ]
    };
    let edge_id = |nodes: Vec<Node>| {
        let outcome = Ok(reading(vec![observed(
            &nodes[0],
            sockets(&[], &[("10.244.0.5:40000", "10.244.0.6:8080")]),
        )]));
        sample(&nodes, Fixed::attributing(outcome)).0.edges[0]
            .id
            .clone()
    };
    assert_eq!(edge_id(client("uid-1")), edge_id(client("uid-2")));
}

#[test]
fn a_workload_that_could_not_be_read_is_counted_not_hidden() {
    let nodes = lab();
    let outcome = Ok(Reading {
        unobserved: 2,
        ..reading(vec![observed(&nodes[2], sockets(&[], &[]))])
    });
    let (observation, _) = sample(&nodes, Fixed::attributing(outcome));
    assert_eq!(observation.summary.unwrap().unobserved, 2);
}

#[test]
fn the_flows_with_the_most_connections_survive_the_edge_limit() {
    let nodes = lab();
    let mut connections: Vec<(String, String)> = (1..=(MAX_OBSERVED_EDGES + 50))
        .map(|port| ("10.0.0.2:40000".to_owned(), format!("93.184.216.34:{port}")))
        .collect();
    connections
        .extend((0..5).map(|_| ("10.0.0.2:40001".to_owned(), "93.184.216.34:9999".to_owned())));
    let pairs: Vec<(&str, &str)> = connections
        .iter()
        .map(|(local, remote)| (local.as_str(), remote.as_str()))
        .collect();
    let outcome = Ok(reading(vec![observed(&nodes[2], sockets(&[], &pairs))]));
    let (observation, _) = sample(&nodes, Fixed::attributing(outcome));
    assert_eq!(observation.edges.len(), MAX_OBSERVED_EDGES);
    assert!(observation.summary.unwrap().truncated);
    let busiest = observation
        .edges
        .iter()
        .find(|edge| edge.port == Some(9999))
        .unwrap();
    assert_eq!(busiest.connections, Some(5));
}

#[test]
fn the_nodes_of_the_flows_come_back_once_each() {
    let nodes = lab();
    let outcome = Ok(reading(vec![observed(
        &nodes[2],
        sockets(
            &[],
            &[
                ("10.0.0.2:40000", "10.0.0.9:80"),
                ("10.0.0.2:40001", "10.0.0.9:443"),
                ("10.0.0.2:40002", "93.184.216.34:443"),
            ],
        ),
    )]));
    let (observation, _) = sample(&nodes, Fixed::attributing(outcome));
    let mut ids: Vec<&str> = observation
        .nodes
        .iter()
        .map(|node| node.id.as_str())
        .collect();
    ids.sort_unstable();
    assert_eq!(
        ids,
        vec![
            nodes[2].id.as_str(),
            nodes[1].id.as_str(),
            "external/_/_/endpoint/public",
        ]
    );
    let external = observation
        .nodes
        .iter()
        .find(|node| node.id.starts_with("external/"))
        .unwrap();
    let wire = serde_json::to_value(external).unwrap();
    assert_eq!(wire["kind"], json!("external"));
    assert_eq!(wire["name"], json!("public"));
    assert!(wire.get("addresses").is_none());
}
