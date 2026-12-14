use super::{Fixed, sockets};
use crate::{
    engine_access::Access,
    section_wire::SECTION_BUDGET_BYTES,
    service_map::{
        KubeTopology, Report, Sources, build, kube,
        model::{Edge, EdgeKind},
        tests::{
            CONTAINER_API, CONTAINER_WEB, NETWORK_BACK, NETWORK_FRONT, docker_sources,
            kube_objects_from,
        },
        traffic::{
            Traffic,
            model::{Observed, Reading, Sockets},
        },
    },
};
use serde_json::{Value, json};
use time::OffsetDateTime;

const KUBE_TRAFFIC: &str = include_str!("../../fixtures/kube_traffic.json");
const GOLDEN: &str = include_str!("../../fixtures/service_map_traffic.golden.json");
const WEB_POD: &str = "kubernetes/local/shop/pod/web-5c8-bbb";
const API_POD: &str = "kubernetes/local/shop/pod/api-7d9-aaa";
const API_SERVICE: &str = "kubernetes/local/shop/service/api";
const API_POD_UID: &str = "11111111-1111-4111-8111-111111111111";
const EXTERNAL_PUBLIC: &str = "external/_/_/endpoint/public";
const EXTERNAL_PRIVATE: &str = "external/_/_/endpoint/private";

fn epoch() -> OffsetDateTime {
    OffsetDateTime::UNIX_EPOCH
}

fn traffic_over(workloads: Vec<(&str, Sockets)>) -> Traffic {
    let workloads = workloads
        .into_iter()
        .map(|(node, sockets)| Observed {
            node: node.to_owned(),
            sockets,
        })
        .collect();
    let outcome = Ok(Reading {
        workloads,
        ..Reading::default()
    });
    Traffic::with_source(Box::new(Fixed::attributing(outcome)), epoch)
}

fn docker_traffic() -> Traffic {
    traffic_over(vec![
        (
            CONTAINER_WEB,
            sockets(
                &[],
                &[
                    ("10.231.2.10:40000", "10.231.2.11:8080"),
                    ("10.231.2.10:40001", "10.231.2.11:8080"),
                    ("10.231.1.10:40002", "93.184.216.34:443"),
                ],
            ),
        ),
        (
            CONTAINER_API,
            sockets(
                &[8080],
                &[
                    ("10.231.2.11:8080", "10.231.2.10:40000"),
                    ("10.231.2.11:8080", "10.231.2.10:40001"),
                ],
            ),
        ),
    ])
}

fn kube_sources(text: &str) -> Sources {
    Sources {
        docker: Err(Access::Unavailable),
        kubernetes: Ok(KubeTopology {
            cluster: "local".to_owned(),
            objects: kube_objects_from(text),
        }),
    }
}

fn kube_traffic() -> Traffic {
    traffic_over(vec![(
        WEB_POD,
        sockets(
            &[],
            &[
                ("10.244.0.5:40000", "10.96.0.10:80"),
                ("10.244.0.5:40001", "10.244.0.6:8080"),
                ("10.244.0.5:40002", "192.168.68.5:9100"),
                ("10.244.0.5:40003", "10.244.0.9:5432"),
            ],
        ),
    )])
}

fn observed_edges(report: &Report) -> Vec<&Edge> {
    report
        .edges
        .iter()
        .filter(|edge| edge.kind == EdgeKind::Observed)
        .collect()
}

fn find<'a>(report: &'a Report, from: &str, to: &str) -> &'a Edge {
    observed_edges(report)
        .into_iter()
        .find(|edge| edge.from == from && edge.to == to)
        .unwrap_or_else(|| panic!("missing observed edge {from} -> {to}"))
}

fn has_node(report: &Report, id: &str) -> bool {
    report.nodes.iter().any(|node| node.id == id)
}

#[test]
fn observed_edges_differ_from_the_configured_ones() {
    let traffic = docker_traffic();
    let report = build(&docker_sources(), Some(&traffic));

    let configured: Vec<&Edge> = report
        .edges
        .iter()
        .filter(|edge| edge.kind == EdgeKind::Configured)
        .collect();
    assert_eq!(configured.len(), 4);
    assert!(
        configured
            .iter()
            .all(|edge| edge.from.contains("/network/"))
    );
    assert!(
        configured
            .iter()
            .any(|edge| edge.from == NETWORK_BACK && edge.to == CONTAINER_WEB)
    );
    assert!(
        configured
            .iter()
            .any(|edge| edge.from == NETWORK_FRONT && edge.to == CONTAINER_WEB)
    );

    let observed = observed_edges(&report);
    assert_eq!(observed.len(), 2);
    assert!(observed.iter().all(|edge| edge.from == CONTAINER_WEB));
    assert_eq!(
        find(&report, CONTAINER_WEB, CONTAINER_API).connections,
        Some(2)
    );
    assert_eq!(find(&report, CONTAINER_WEB, CONTAINER_API).port, Some(8080));
    assert_eq!(
        find(&report, CONTAINER_WEB, EXTERNAL_PUBLIC).port,
        Some(443)
    );
    assert!(has_node(&report, EXTERNAL_PUBLIC));
    assert!(report.complete);
}

#[test]
fn the_wire_format_names_the_window_and_the_attribution() {
    let traffic = docker_traffic();
    let wire = serde_json::to_value(build(&docker_sources(), Some(&traffic))).unwrap();
    assert_eq!(wire["trafficAccess"], "available");
    assert_eq!(wire["trafficWindow"]["from"], "1970-01-01T00:00:00Z");
    assert_eq!(wire["trafficWindow"]["to"], "1970-01-01T00:00:00Z");
    let summary = &wire["traffic"];
    assert_eq!(summary["method"], "procNetTcp");
    assert_eq!(summary["attribution"], "supported");
    assert_eq!(summary["connections"], 5);
    assert_eq!(summary["attributed"], 3);
    assert_eq!(summary["inbound"], 2);
    assert_eq!(summary["truncated"], false);
    let edge = wire["edges"]
        .as_array()
        .unwrap()
        .iter()
        .find(|edge| edge["type"] == "observed" && edge["to"] == json!(CONTAINER_API))
        .unwrap();
    assert_eq!(edge["protocol"], "tcp");
    assert_eq!(edge["connections"], 2);
    assert!(edge.get("bytes").is_none());
}

#[test]
fn without_the_capability_the_report_is_the_configured_topology_only() {
    let report = build(&docker_sources(), None);
    assert!(observed_edges(&report).is_empty());
    assert_eq!(report.traffic_access, Access::Unsupported);
    let wire = serde_json::to_value(&report).unwrap();
    assert_eq!(wire["trafficAccess"], "unsupported");
    assert!(wire.get("traffic").is_none());
    assert!(wire.get("trafficWindow").is_none());
    assert_eq!(report.edges.len(), 4);
}

#[test]
fn pods_and_services_are_found_through_the_addresses_of_the_same_snapshot() {
    let traffic = kube_traffic();
    let report = build(&kube_sources(KUBE_TRAFFIC), Some(&traffic));
    assert_eq!(find(&report, WEB_POD, API_SERVICE).port, Some(80));
    assert_eq!(find(&report, WEB_POD, API_POD).port, Some(8080));
    assert_eq!(
        find(&report, WEB_POD, EXTERNAL_PRIVATE).connections,
        Some(1)
    );
    let web = report.nodes.iter().find(|node| node.id == WEB_POD).unwrap();
    assert_eq!(web.state.as_deref(), Some("Running"));
    assert_eq!(
        web.instances,
        vec!["22222222-2222-4222-8222-222222222222".to_owned()]
    );
    assert!(has_node(&report, EXTERNAL_PRIVATE));
}

#[test]
fn a_host_network_pod_and_a_finished_pod_are_never_named() {
    let traffic = kube_traffic();
    let report = build(&kube_sources(KUBE_TRAFFIC), Some(&traffic));
    assert!(!has_node(
        &report,
        "kubernetes/local/shop/pod/node-agent-ccc"
    ));
    assert!(!has_node(&report, "kubernetes/local/shop/pod/job-done-ddd"));
    let private: Vec<u16> = observed_edges(&report)
        .into_iter()
        .filter(|edge| edge.to == EXTERNAL_PRIVATE)
        .filter_map(|edge| edge.port)
        .collect();
    assert_eq!(private, vec![5432, 9100]);
}

#[test]
fn only_services_with_a_cluster_address_and_running_pods_are_candidates() {
    let names: Vec<String> = kube::candidates(&kube_objects_from(KUBE_TRAFFIC), "local")
        .into_iter()
        .map(|node| node.name)
        .collect();
    assert_eq!(names, vec!["api", "api-7d9-aaa", "web-5c8-bbb"]);
}

#[test]
fn a_restarted_pod_keeps_its_edges_and_changes_its_instance() {
    let restarted = KUBE_TRAFFIC.replace(API_POD_UID, "99999999-9999-4999-8999-999999999999");
    let traffic = kube_traffic();
    let before = build(&kube_sources(KUBE_TRAFFIC), Some(&traffic));
    let after = build(&kube_sources(&restarted), Some(&traffic));
    assert_eq!(observed_edges(&before), observed_edges(&after));
    let instance = |report: &Report| {
        report
            .nodes
            .iter()
            .find(|node| node.id == API_POD)
            .unwrap()
            .instances
            .clone()
    };
    assert_ne!(instance(&before), instance(&after));
}

#[test]
fn traffic_that_could_not_be_read_leaves_the_topology_untouched_and_says_why() {
    let source = Fixed::attributing(Err(Access::Denied));
    let traffic = Traffic::with_source(Box::new(source), epoch);
    let report = build(&docker_sources(), Some(&traffic));
    assert_eq!(report.traffic_access, Access::Denied);
    assert!(observed_edges(&report).is_empty());
    assert_eq!(report.edges.len(), 4);
    let wire = serde_json::to_value(&report).unwrap();
    assert!(wire.get("traffic").is_none());
    assert!(wire.get("trafficWindow").is_none());
}

fn crowded_report() -> Report {
    let traffic = docker_traffic();
    let mut report = build(&docker_sources(), Some(&traffic));
    report
        .edges
        .extend((0..6000).map(|port| Edge::observed(CONTAINER_WEB, CONTAINER_API, 1000 + port, 1)));
    report
}

#[test]
fn a_crowded_report_loses_observed_edges_before_configured_ones() {
    let total = crowded_report().edges.len();
    let value = crowded_report().into_value().unwrap();
    assert!(serde_json::to_vec(&value).unwrap().len() <= SECTION_BUDGET_BYTES);
    let edges = value["edges"].as_array().unwrap();
    assert!(edges.len() < total);
    assert_eq!(value["complete"], false);
    let configured = edges
        .iter()
        .filter(|edge| edge["type"] == "configured")
        .count();
    assert_eq!(configured, 4);
}

#[test]
fn a_report_that_fits_is_delivered_whole() {
    let traffic = docker_traffic();
    let report = build(&docker_sources(), Some(&traffic));
    let total = report.edges.len();
    let value: Value = report.into_value().unwrap();
    assert_eq!(value["edges"].as_array().unwrap().len(), total);
    assert_eq!(value["complete"], true);
}

#[test]
fn the_wire_payload_matches_the_golden_file_the_shared_schema_is_tested_with() {
    let traffic = docker_traffic();
    let wire = serde_json::to_value(build(&docker_sources(), Some(&traffic))).unwrap();
    let golden: Value = serde_json::from_str(GOLDEN).unwrap();
    assert_eq!(wire, golden);
}
