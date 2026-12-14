use super::{container, network, pod, service};
use crate::service_map::traffic::index::{
    AddressIndex, Resolution, canonical, is_loopback, is_unspecified,
};
use std::net::IpAddr;

fn ip(text: &str) -> IpAddr {
    text.parse().unwrap()
}

#[test]
fn an_address_is_looked_up_in_the_network_of_the_asking_workload() {
    let nodes = vec![
        network("front", "10.0.0.0/24"),
        network("back", "10.0.0.0/24"),
        container("web", "aaaaaaaaaaaa", &[("front", "10.0.0.9")]),
        container("db", "bbbbbbbbbbbb", &[("back", "10.0.0.9")]),
        container("client", "cccccccccccc", &[("front", "10.0.0.2")]),
    ];
    let index = AddressIndex::new(&nodes);
    let front = index.local_network(4, ip("10.0.0.2")).unwrap();
    let web = index.position(&nodes[2].id).unwrap();
    assert_eq!(index.resolve(front, ip("10.0.0.9")), Resolution::Node(web));
    let back = index.local_network(3, ip("10.0.0.9")).unwrap();
    let db = index.position(&nodes[3].id).unwrap();
    assert_eq!(index.resolve(back, ip("10.0.0.9")), Resolution::Node(db));
}

#[test]
fn two_workloads_with_one_address_in_one_network_are_ambiguous() {
    let nodes = vec![
        container("one", "aaaaaaaaaaaa", &[("front", "10.0.0.9")]),
        container("two", "bbbbbbbbbbbb", &[("front", "10.0.0.9")]),
    ];
    let index = AddressIndex::new(&nodes);
    let front = index.local_network(0, ip("10.0.0.9")).unwrap();
    assert_eq!(index.resolve(front, ip("10.0.0.9")), Resolution::Ambiguous);
    assert_eq!(index.resolve(front, ip("10.0.0.10")), Resolution::Unknown);
}

#[test]
fn a_workload_with_one_address_in_two_networks_has_no_single_local_network() {
    let nodes = vec![container(
        "twin",
        "aaaaaaaaaaaa",
        &[("front", "10.0.0.9"), ("back", "10.0.0.9")],
    )];
    let index = AddressIndex::new(&nodes);
    assert!(index.local_network(0, ip("10.0.0.9")).is_none());
}

#[test]
fn a_docker_network_never_shares_addresses_with_a_cluster_of_the_same_name() {
    let nodes = vec![
        network("local", "10.0.0.0/24"),
        container("box", "aaaaaaaaaaaa", &[("local", "10.0.0.9")]),
        pod("api", "uid-1", "10.0.0.9"),
    ];
    let index = AddressIndex::new(&nodes);
    let docker = index.local_network(1, ip("10.0.0.9")).unwrap();
    let kubernetes = index.local_network(2, ip("10.0.0.9")).unwrap();
    assert_eq!(index.resolve(docker, ip("10.0.0.9")), Resolution::Node(1));
    assert_eq!(
        index.resolve(kubernetes, ip("10.0.0.9")),
        Resolution::Node(2)
    );
}

#[test]
fn services_and_pods_resolve_inside_their_cluster() {
    let nodes = vec![
        pod("api", "uid-1", "10.244.0.5"),
        service("api", "10.96.0.10"),
    ];
    let index = AddressIndex::new(&nodes);
    let cluster = index.local_network(0, ip("10.244.0.5")).unwrap();
    assert_eq!(
        index.resolve(cluster, ip("10.96.0.10")),
        Resolution::Node(1)
    );
}

#[test]
fn network_ranges_tell_a_missing_workload_from_an_outside_endpoint() {
    let nodes = vec![
        network("front", "10.0.0.0/24"),
        container("c", "aaaaaaaaaaaa", &[("front", "10.0.0.2")]),
    ];
    let index = AddressIndex::new(&nodes);
    let front = index.local_network(1, ip("10.0.0.2")).unwrap();
    assert!(index.in_range(front, ip("10.0.0.200")));
    assert!(!index.in_range(front, ip("10.0.1.1")));
    assert!(!index.in_range(front, ip("fd00::1")));
}

#[test]
fn an_ipv6_range_contains_only_its_own_prefix() {
    let nodes = vec![
        network("v6", "fd00:1::/64"),
        container("c", "aaaaaaaaaaaa", &[("v6", "fd00:1::2")]),
    ];
    let index = AddressIndex::new(&nodes);
    let scope = index.local_network(1, ip("fd00:1::2")).unwrap();
    assert!(index.in_range(scope, ip("fd00:1::ffff")));
    assert!(!index.in_range(scope, ip("fd00:2::1")));
}

#[test]
fn prefix_lengths_of_zero_and_full_width_are_handled() {
    let nodes = vec![
        network("all", "0.0.0.0/0"),
        network("one", "10.0.0.7/32"),
        container(
            "c",
            "aaaaaaaaaaaa",
            &[("all", "10.0.0.2"), ("one", "10.0.0.7")],
        ),
    ];
    let everything = AddressIndex::new(&nodes);
    let all = everything.local_network(2, ip("10.0.0.2")).unwrap();
    let one = everything.local_network(2, ip("10.0.0.7")).unwrap();
    assert!(everything.in_range(all, ip("203.0.113.5")));
    assert!(everything.in_range(one, ip("10.0.0.7")));
    assert!(!everything.in_range(one, ip("10.0.0.8")));
}

#[test]
fn malformed_subnets_and_addresses_are_ignored() {
    let mut broken = network("broken", "not-a-subnet");
    broken.subnets.push("10.0.0.0/99".to_owned());
    let mut odd = container("odd", "aaaaaaaaaaaa", &[("broken", "garbage")]);
    odd.add_address("broken", "10.0.0.3".to_owned());
    let nodes = vec![broken, odd];
    let index = AddressIndex::new(&nodes);
    let scope = index.local_network(1, ip("10.0.0.3")).unwrap();
    assert!(!index.in_range(scope, ip("10.0.0.3")));
}

#[test]
fn an_ipv4_address_wrapped_in_ipv6_is_the_ipv4_address() {
    assert_eq!(canonical(ip("::ffff:10.0.0.2")), ip("10.0.0.2"));
    assert_eq!(canonical(ip("fd00::2")), ip("fd00::2"));
    assert!(is_loopback(ip("::ffff:127.0.0.1")));
    assert!(is_loopback(ip("::1")));
    assert!(!is_loopback(ip("10.0.0.2")));
    assert!(is_unspecified(ip("::")));
    assert!(is_unspecified(ip("0.0.0.0")));
}

#[test]
fn a_mapped_connection_address_finds_the_workload() {
    let nodes = vec![container("web", "aaaaaaaaaaaa", &[("front", "10.0.0.9")])];
    let index = AddressIndex::new(&nodes);
    let front = index.local_network(0, ip("::ffff:10.0.0.9")).unwrap();
    assert_eq!(
        index.resolve(front, ip("::ffff:10.0.0.9")),
        Resolution::Node(0)
    );
}
