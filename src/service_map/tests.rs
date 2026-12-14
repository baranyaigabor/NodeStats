use super::*;
use crate::policy::{EntryPoint, Flags, testing::handle};
use model::{Address, EngineStatus, NodeKind, Relation};
use serde_json::json;

const DOCKER_CONTAINERS: &str = include_str!("fixtures/docker_containers.json");
const DOCKER_NETWORKS: &str = include_str!("fixtures/docker_networks.json");
const KUBE_TOPOLOGY: &str = include_str!("fixtures/kube_topology.json");

pub(super) const NETWORK_BACK: &str = "docker/local/_/network/ns-wp14-map-back";
pub(super) const NETWORK_FRONT: &str = "docker/local/_/network/ns-wp14-map-front";
pub(super) const CONTAINER_API: &str = "docker/local/ns-wp14-shop/container/ns-wp14-map-api";
pub(super) const CONTAINER_WEB: &str = "docker/local/_/container/ns-wp14-map-web";
const CONTAINER_STOPPED: &str = "docker/local/_/container/ns-wp14-map-stopped";
const API_RUNTIME_ID: &str = "e78bf2e2e3f76e5843e0e4d7361d6528b84168d987bbdd02f117a6bceb5d628f";
const SHOP_WEB: &str = "kubernetes/local/shop/service/web";
const TOOLS_WEB: &str = "kubernetes/local/tools/service/web";

fn docker_containers() -> Vec<Value> {
    serde_json::from_str(DOCKER_CONTAINERS).unwrap()
}

fn docker_networks() -> Vec<Value> {
    serde_json::from_str(DOCKER_NETWORKS).unwrap()
}

fn kube_objects() -> Vec<Value> {
    kube_objects_from(KUBE_TOPOLOGY)
}

pub(super) fn kube_objects_from(text: &str) -> Vec<Value> {
    let list: Value = serde_json::from_str(text).unwrap();
    list["items"].as_array().unwrap().clone()
}

fn node<'a>(graph: &'a Graph, id: &str) -> &'a Node {
    graph
        .nodes
        .iter()
        .find(|node| node.id == id)
        .unwrap_or_else(|| panic!("missing node {id}"))
}

fn edge<'a>(graph: &'a Graph, source: &str, target: &str) -> &'a Edge {
    graph
        .edges
        .iter()
        .find(|edge| edge.from == source && edge.to == target)
        .unwrap_or_else(|| panic!("missing edge {source} -> {target}"))
}

fn has_edge(graph: &Graph, source: &str, target: &str) -> bool {
    graph
        .edges
        .iter()
        .any(|edge| edge.from == source && edge.to == target)
}

pub(super) fn docker_sources() -> Sources {
    Sources {
        docker: Ok(DockerTopology {
            containers: Listing {
                items: docker_containers(),
                truncated: false,
            },
            networks: Listing {
                items: docker_networks(),
                truncated: false,
            },
        }),
        kubernetes: Err(Access::Unavailable),
    }
}

fn kube_sources() -> Sources {
    Sources {
        docker: Err(Access::Unavailable),
        kubernetes: Ok(KubeTopology {
            cluster: "local".to_owned(),
            objects: kube_objects(),
        }),
    }
}

#[test]
fn network_membership_becomes_configured_edges_with_stable_ids() {
    let graph = docker::graph(&docker_containers(), &docker_networks());
    assert_eq!(graph.nodes.len(), 5);
    assert_eq!(graph.edges.len(), 4);

    let back = node(&graph, NETWORK_BACK);
    assert_eq!(back.kind, NodeKind::Network);
    assert_eq!(back.driver.as_deref(), Some("bridge"));
    assert_eq!(back.subnets, vec!["10.231.2.0/24".to_owned()]);

    let api = node(&graph, CONTAINER_API);
    assert_eq!(api.kind, NodeKind::Container);
    assert_eq!(api.state.as_deref(), Some("running"));
    assert_eq!(api.instances, vec![API_RUNTIME_ID[..12].to_owned()]);

    let membership = edge(&graph, NETWORK_BACK, CONTAINER_API);
    assert_eq!(membership.kind, EdgeKind::Configured);
    assert_eq!(membership.relation, Some(Relation::Member));
    assert!(membership.protocol.is_none() && membership.port.is_none());
    assert_eq!(
        api.addresses,
        vec![address("ns-wp14-map-back", "10.231.2.11")]
    );
}

fn address(network: &str, address: &str) -> Address {
    Address {
        network: network.to_owned(),
        address: address.to_owned(),
    }
}

#[test]
fn a_container_in_two_networks_has_one_edge_and_address_per_network() {
    let graph = docker::graph(&docker_containers(), &docker_networks());
    assert!(has_edge(&graph, NETWORK_BACK, CONTAINER_WEB));
    assert!(has_edge(&graph, NETWORK_FRONT, CONTAINER_WEB));
    assert_eq!(
        node(&graph, CONTAINER_WEB).addresses,
        vec![
            address("ns-wp14-map-back", "10.231.2.10"),
            address("ns-wp14-map-front", "10.231.1.10"),
        ]
    );
}

#[test]
fn a_stopped_container_keeps_its_network_without_an_address() {
    let graph = docker::graph(&docker_containers(), &docker_networks());
    assert_eq!(
        node(&graph, CONTAINER_STOPPED).state.as_deref(),
        Some("exited")
    );
    assert!(has_edge(&graph, NETWORK_BACK, CONTAINER_STOPPED));
    assert!(node(&graph, CONTAINER_STOPPED).addresses.is_empty());
}

#[test]
fn a_recreated_container_is_the_same_node_with_a_new_instance() {
    let before = docker::graph(&docker_containers(), &docker_networks());
    let recreated_id = "f".repeat(64);
    let text = DOCKER_CONTAINERS.replace(API_RUNTIME_ID, &recreated_id);
    let after = docker::graph(
        &serde_json::from_str::<Vec<Value>>(&text).unwrap(),
        &docker_networks(),
    );

    let old = node(&before, CONTAINER_API);
    let new = node(&after, CONTAINER_API);
    assert_eq!(old.id, new.id);
    assert_ne!(old.instances, new.instances);
    assert_eq!(new.instances, vec!["ffffffffffff".to_owned()]);
    assert_eq!(before.edges, after.edges);
}

fn attached(name: &str, network_id: &str, address: &str) -> Value {
    json!({
        "Id": "a".repeat(64),
        "Name": format!("/{name}"),
        "State": {"Status": "running", "Running": true},
        "Config": {"Labels": {}},
        "NetworkSettings": {"Networks": {
            "other": {"NetworkID": network_id, "IPAddress": address}
        }}
    })
}

#[test]
fn the_same_address_in_two_networks_never_links_their_containers() {
    let mut containers = docker_containers();
    containers.push(attached("twin", "other-network-id", "10.231.2.11"));
    let mut networks = docker_networks();
    let mut other = networks[0].clone();
    other["Id"] = json!("other-network-id");
    other["Name"] = json!("ns-wp14-map-other");
    networks.push(other);

    let graph = docker::graph(&containers, &networks);
    let twin = "docker/local/_/container/twin";
    let other_network = "docker/local/_/network/ns-wp14-map-other";
    assert!(has_edge(&graph, other_network, twin));
    assert_eq!(
        node(&graph, twin).addresses,
        vec![address("ns-wp14-map-other", "10.231.2.11")]
    );
    assert_eq!(
        node(&graph, CONTAINER_API).addresses,
        vec![address("ns-wp14-map-back", "10.231.2.11")]
    );
    assert!(!has_edge(&graph, CONTAINER_API, twin));
    assert!(!has_edge(&graph, twin, CONTAINER_API));
    assert_eq!(
        node(&graph, other_network).subnets,
        node(&graph, NETWORK_BACK).subnets
    );
    let ids: BTreeSet<&str> = graph.edges.iter().map(|edge| edge.id.as_str()).collect();
    assert_eq!(ids.len(), graph.edges.len());
}

#[test]
fn a_network_missing_from_the_listing_falls_back_to_its_name_in_the_container() {
    let graph = docker::graph(&docker_containers(), &[]);
    let back = node(&graph, NETWORK_BACK);
    assert_eq!(back.driver, None);
    assert!(back.subnets.is_empty());
    assert_eq!(graph.edges.len(), 4);
}

#[test]
fn containers_without_networks_and_without_names_add_nothing() {
    let containers = vec![
        json!({"Id": "b".repeat(64), "Name": "/isolated", "NetworkSettings": {"Networks": {}}}),
        json!({"Id": "c".repeat(64), "Name": "", "NetworkSettings": {"Networks": {"x": {}}}}),
        json!({"unexpected": true}),
    ];
    assert_eq!(docker::graph(&containers, &[]), Graph::default());
}

#[test]
fn services_link_to_pods_through_endpoint_slices() {
    let graph = kube::graph(&kube_objects(), "local");
    assert_eq!(graph.nodes.len(), 12);
    assert_eq!(graph.edges.len(), 6);
    assert!(graph.edges.iter().all(|edge| edge.port.is_some()));

    let web = node(&graph, SHOP_WEB);
    assert_eq!(web.kind, NodeKind::Service);
    assert_eq!(web.service_type.as_deref(), Some("ClusterIP"));

    let to_aaa = edge(&graph, SHOP_WEB, "kubernetes/local/shop/pod/web-7d9-aaa");
    assert_eq!(to_aaa.relation, Some(Relation::Serves));
    assert_eq!(to_aaa.ready, Some(true));
    assert_eq!(to_aaa.port, Some(8080));
    assert_eq!(to_aaa.protocol.as_deref(), Some("tcp"));
    assert_eq!(
        node(&graph, "kubernetes/local/shop/pod/web-7d9-aaa").addresses,
        vec![address("local", "10.42.0.5"), address("local", "fd00::5")]
    );

    let to_bbb = edge(&graph, SHOP_WEB, "kubernetes/local/shop/pod/web-7d9-bbb");
    assert_eq!(to_bbb.ready, Some(false));
}

#[test]
fn a_pod_in_two_slices_has_one_edge_per_port() {
    let mut objects = kube_objects();
    let mut extra = objects
        .iter()
        .find(|object| object["metadata"]["name"] == "web-x2")
        .unwrap()
        .clone();
    extra["metadata"]["name"] = json!("web-x3");
    extra["ports"] = json!([
        {"name": "metrics", "port": 9100, "protocol": "TCP"},
        {"name": "http", "port": 8080, "protocol": "TCP"}
    ]);
    objects.push(extra);
    let graph = kube::graph(&objects, "local");
    let merged = edge(&graph, SHOP_WEB, "kubernetes/local/shop/pod/web-7d9-aaa");
    assert_eq!(merged.port, Some(8080));
    let mut ports: Vec<Option<u16>> = graph
        .edges
        .iter()
        .filter(|edge| edge.from == SHOP_WEB && edge.to.ends_with("web-7d9-aaa"))
        .map(|edge| edge.port)
        .collect();
    ports.sort_unstable();
    assert_eq!(ports, vec![Some(8080), Some(9100)]);
}

#[test]
fn services_of_the_same_name_in_two_namespaces_stay_apart() {
    let graph = kube::graph(&kube_objects(), "local");
    node(&graph, SHOP_WEB);
    node(&graph, TOOLS_WEB);
    assert!(has_edge(
        &graph,
        TOOLS_WEB,
        "kubernetes/local/tools/pod/web-5c-ccc"
    ));
    assert!(!has_edge(
        &graph,
        TOOLS_WEB,
        "kubernetes/local/shop/pod/web-7d9-aaa"
    ));
    assert!(!has_edge(
        &graph,
        SHOP_WEB,
        "kubernetes/local/tools/pod/web-5c-ccc"
    ));
}

#[test]
fn pods_that_share_an_address_are_told_apart_by_their_reference() {
    let graph = kube::graph(&kube_objects(), "local");
    let hostnet = "kubernetes/local/shop/service/hostnet";
    let first = edge(&graph, hostnet, "kubernetes/local/shop/pod/host-a");
    let second = edge(&graph, hostnet, "kubernetes/local/shop/pod/host-b");
    assert_ne!(first.id, second.id);
    assert_eq!(first.ready, Some(true));
    assert_eq!(
        node(&graph, &first.to).addresses,
        node(&graph, &second.to).addresses
    );
    let shared_address = address("local", "10.42.0.5");
    let shared: Vec<&Node> = graph
        .nodes
        .iter()
        .filter(|node| node.addresses.contains(&shared_address))
        .collect();
    assert_eq!(shared.len(), 2);
    assert_ne!(shared[0].id, shared[1].id);
}

#[test]
fn endpoints_without_a_pod_are_counted_not_guessed() {
    let graph = kube::graph(&kube_objects(), "local");
    let external = node(&graph, "kubernetes/local/shop/service/external");
    assert_eq!(external.unresolved_endpoints, Some(2));
    assert!(!graph.edges.iter().any(|edge| edge.from == external.id));
    let ghost = node(&graph, "kubernetes/local/shop/service/ghost");
    assert_eq!(ghost.unresolved_endpoints, None);
    assert!(!graph.edges.iter().any(|edge| edge.from == ghost.id));
}

#[test]
fn slices_of_unknown_services_and_without_a_service_label_are_ignored() {
    let graph = kube::graph(&kube_objects(), "local");
    assert!(!graph.nodes.iter().any(|node| node.name == "gone"));
    assert!(!graph.nodes.iter().any(|node| node.name == "web-7d9-zzz"));
}

#[test]
fn a_restarted_pod_is_the_same_node_with_a_new_instance() {
    let before = kube::graph(&kube_objects(), "local");
    let text = KUBE_TOPOLOGY.replace("uid-db-0-old", "uid-db-0-new");
    let after = kube::graph(&kube_objects_from(&text), "local");
    let pod = "kubernetes/local/shop/pod/db-0";
    assert_eq!(
        node(&before, pod).instances,
        vec!["uid-db-0-old".to_owned()]
    );
    assert_eq!(node(&after, pod).instances, vec!["uid-db-0-new".to_owned()]);
    assert_eq!(before.edges, after.edges);
    assert_eq!(before.nodes.len(), after.nodes.len());
}

#[test]
fn a_pod_missing_from_the_pod_list_is_still_a_node_without_an_instance() {
    let objects: Vec<Value> = kube_objects()
        .into_iter()
        .filter(|object| object["metadata"]["name"] != "db-0" || object["kind"] != "Pod")
        .collect();
    let graph = kube::graph(&objects, "local");
    let pod = node(&graph, "kubernetes/local/shop/pod/db-0");
    assert!(pod.instances.is_empty());
    assert_eq!(pod.state, None);
    assert!(has_edge(
        &graph,
        "kubernetes/local/shop/service/db",
        "kubernetes/local/shop/pod/db-0"
    ));
}

#[test]
fn the_cluster_name_is_part_of_every_kubernetes_identifier() {
    let graph = kube::graph(&kube_objects(), "prod-eu");
    assert!(
        graph
            .nodes
            .iter()
            .all(|node| node.id.starts_with("kubernetes/prod-eu/"))
    );
}

#[test]
fn a_missing_engine_is_reported_and_never_shown_as_an_empty_graph() {
    for access in [Access::Denied, Access::Unknown] {
        let mut sources = kube_sources();
        sources.docker = Err(access);
        let report = build(&sources, None);
        assert_eq!(report.access.docker, access);
        let docker = report.engines.iter().find(|entry| entry.engine == "docker");
        assert_ne!(docker.map(|entry| entry.status), Some(EngineStatus::Ok));
        assert!(docker.is_some(), "{access:?}");
        assert!(!report.complete, "{access:?}");
        assert_eq!(report.nodes.len(), 12);
    }
    let mut sources = docker_sources();
    sources.kubernetes = Err(Access::Denied);
    let report = build(&sources, None);
    assert_eq!(report.access.kubernetes, Access::Denied);
    let kubernetes = report
        .engines
        .iter()
        .find(|entry| entry.engine == "kubernetes");
    assert_eq!(
        kubernetes.map(|entry| entry.status),
        Some(EngineStatus::Denied)
    );
    assert!(!report.complete);
    assert_eq!(report.nodes.len(), 5);
}

#[test]
fn engines_that_are_absent_give_a_complete_empty_graph() {
    let report = build(
        &Sources {
            docker: Err(Access::Unavailable),
            kubernetes: Err(Access::Unavailable),
        },
        None,
    );
    assert!(report.complete);
    assert!(report.nodes.is_empty());
    assert!(report.engines.is_empty());
    assert_eq!(report.access.docker, Access::Unavailable);
}

#[test]
fn both_engines_are_combined_into_one_complete_graph() {
    let report = build(
        &Sources {
            docker: docker_sources().docker,
            kubernetes: kube_sources().kubernetes,
        },
        None,
    );
    assert!(report.complete);
    assert_eq!(report.nodes.len(), 17);
    assert_eq!(report.edges.len(), 10);
    assert_eq!(report.access.docker, Access::Available);
    assert_eq!(report.access.kubernetes, Access::Available);
    assert!(
        report
            .engines
            .iter()
            .all(|entry| entry.status == EngineStatus::Ok)
    );
}

#[test]
fn a_truncated_docker_listing_makes_the_report_incomplete() {
    let mut sources = docker_sources();
    if let Ok(topology) = &mut sources.docker {
        topology.containers.truncated = true;
    }
    assert!(!build(&sources, None).complete);
}

#[test]
fn an_empty_traffic_window_leaves_every_edge_without_counters() {
    let report = build(
        &Sources {
            docker: docker_sources().docker,
            kubernetes: kube_sources().kubernetes,
        },
        None,
    );
    assert_eq!(report.traffic_access, Access::Unsupported);
    let wire = serde_json::to_value(&report).unwrap();
    assert_eq!(wire["trafficAccess"], "unsupported");
    for edge in wire["edges"].as_array().unwrap() {
        assert_eq!(edge["type"], "configured");
        assert!(edge.get("kind").is_none());
        for absent in ["traffic", "bytes", "errors", "errorCount", "observed"] {
            assert!(edge.get(absent).is_none(), "{absent}");
        }
    }
}

#[test]
fn the_report_is_ordered_by_identifier_whatever_the_input_order() {
    let mut reversed_docker = docker_sources();
    if let Ok(topology) = &mut reversed_docker.docker {
        topology.containers.items.reverse();
        topology.networks.items.reverse();
    }
    let mut reversed_kube = kube_sources();
    if let Ok(topology) = &mut reversed_kube.kubernetes {
        topology.objects.reverse();
    }
    let forward = build(
        &Sources {
            docker: docker_sources().docker,
            kubernetes: kube_sources().kubernetes,
        },
        None,
    );
    let backward = build(
        &Sources {
            docker: reversed_docker.docker,
            kubernetes: reversed_kube.kubernetes,
        },
        None,
    );
    assert_eq!(forward, backward);
    let ids: Vec<&str> = forward.nodes.iter().map(|node| node.id.as_str()).collect();
    let mut sorted = ids.clone();
    sorted.sort_unstable();
    assert_eq!(ids, sorted);
}

fn bulk_services(count: usize) -> Vec<Value> {
    (0..count)
        .map(|index| {
            json!({
                "kind": "Service",
                "metadata": {"name": format!("svc-{index:04}"), "namespace": "bulk"},
                "spec": {"type": "ClusterIP"}
            })
        })
        .collect()
}

#[test]
fn the_number_of_nodes_is_bounded_and_the_report_says_it_was_cut() {
    let report = build(
        &Sources {
            docker: Err(Access::Unavailable),
            kubernetes: Ok(KubeTopology {
                cluster: "local".to_owned(),
                objects: bulk_services(MAX_NODES + 10),
            }),
        },
        None,
    );
    assert_eq!(report.nodes.len(), MAX_NODES);
    assert!(!report.complete);
}

#[test]
fn edges_to_nodes_that_were_cut_are_dropped() {
    let mut objects = bulk_services(MAX_NODES);
    objects.extend(kube_objects());
    let report = build(
        &Sources {
            docker: Err(Access::Unavailable),
            kubernetes: Ok(KubeTopology {
                cluster: "local".to_owned(),
                objects,
            }),
        },
        None,
    );
    let kept: BTreeSet<&str> = report.nodes.iter().map(|node| node.id.as_str()).collect();
    assert_eq!(kept.len(), MAX_NODES);
    assert!(
        report
            .edges
            .iter()
            .all(|edge| kept.contains(edge.from.as_str()) && kept.contains(edge.to.as_str()))
    );
    assert!(!report.complete);
}

#[test]
fn the_wire_format_uses_camel_case_and_omits_what_is_unknown() {
    let report = build(&kube_sources(), None);
    let wire = serde_json::to_value(&report).unwrap();
    assert_eq!(wire["version"], 1);
    assert_eq!(
        wire["engines"],
        json!([{"engine": "kubernetes", "cluster": "local", "status": "ok"}])
    );
    let external = wire["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| node["name"] == "external")
        .unwrap();
    assert_eq!(external["unresolvedEndpoints"], 2);
    assert_eq!(external["kind"], "service");
    assert!(external.get("instances").is_none());
    assert!(external.get("addresses").is_none());
    assert!(external.get("subnets").is_none());
}

#[test]
fn the_provider_runs_on_the_slow_tier_and_delivers_on_change() {
    let (_dir, policy) = handle(EntryPoint::Host, Flags::default());
    let provider = ServiceMap::new(policy);
    assert_eq!(provider.name(), "serviceMap");
    assert_eq!(provider.tier(), Tier::Slow);
    assert!(matches!(provider.delivery(), Delivery::OnChange { .. }));
}
