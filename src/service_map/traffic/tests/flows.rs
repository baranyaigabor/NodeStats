use super::{container, network, observed, pod, reading, service, sockets};
use crate::service_map::{
    model::Node,
    traffic::{
        aggregate::{Aggregation, Target, aggregate},
        index::AddressIndex,
        model::{Counters, Observed},
    },
};

fn run(nodes: &[Node], workloads: Vec<Observed>) -> Aggregation {
    aggregate(&reading(workloads), &AddressIndex::new(nodes))
}

fn described(aggregation: &Aggregation, nodes: &[Node]) -> Vec<(String, String, u16, u32)> {
    aggregation
        .flows
        .iter()
        .map(|flow| {
            let target = match flow.to {
                Target::Node(position) => nodes[position].name.clone(),
                Target::External(class) => format!("external:{}", class.name()),
            };
            (
                nodes[flow.from].name.clone(),
                target,
                flow.port,
                flow.connections,
            )
        })
        .collect()
}

fn flow(from: &str, to: &str, port: u16, connections: u32) -> (String, String, u16, u32) {
    (from.to_owned(), to.to_owned(), port, connections)
}

fn lab() -> Vec<Node> {
    vec![
        network("front", "10.0.0.0/24"),
        container("web", "aaaaaaaaaaaa", &[("front", "10.0.0.9")]),
        container("client", "bbbbbbbbbbbb", &[("front", "10.0.0.2")]),
    ]
}

#[test]
fn a_connection_is_counted_once_at_its_client_end() {
    let nodes = lab();
    let aggregation = run(
        &nodes,
        vec![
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
        ],
    );
    assert_eq!(
        described(&aggregation, &nodes),
        vec![flow("client", "web", 8080, 2)]
    );
    assert_eq!(
        aggregation.counters,
        Counters {
            attributed: 2,
            inbound: 2,
            ..Counters::default()
        }
    );
}

#[test]
fn overlapping_addresses_in_different_networks_stay_separate() {
    let nodes = vec![
        network("front", "10.0.0.0/24"),
        network("back", "10.0.0.0/24"),
        container("web", "aaaaaaaaaaaa", &[("front", "10.0.0.9")]),
        container("db", "bbbbbbbbbbbb", &[("back", "10.0.0.9")]),
        container("client-front", "cccccccccccc", &[("front", "10.0.0.2")]),
        container("client-back", "dddddddddddd", &[("back", "10.0.0.3")]),
    ];
    let aggregation = run(
        &nodes,
        vec![
            observed(
                &nodes[4],
                sockets(&[], &[("10.0.0.2:40000", "10.0.0.9:80")]),
            ),
            observed(
                &nodes[5],
                sockets(&[], &[("10.0.0.3:40000", "10.0.0.9:5432")]),
            ),
        ],
    );
    assert_eq!(
        described(&aggregation, &nodes),
        vec![
            flow("client-front", "web", 80, 1),
            flow("client-back", "db", 5432, 1),
        ]
    );
    assert_eq!(aggregation.counters.attributed, 2);
    assert_eq!(aggregation.counters.ambiguous, 0);
}

#[test]
fn an_address_in_a_known_network_that_no_workload_holds_is_unattributed() {
    let nodes = lab();
    let aggregation = run(
        &nodes,
        vec![observed(
            &nodes[2],
            sockets(&[], &[("10.0.0.2:40000", "10.0.0.77:80")]),
        )],
    );
    assert!(aggregation.flows.is_empty());
    assert_eq!(aggregation.counters.unattributed, 1);
}

#[test]
fn endpoints_outside_every_network_are_classed_never_named() {
    let nodes = lab();
    let aggregation = run(
        &nodes,
        vec![observed(
            &nodes[2],
            sockets(
                &[],
                &[
                    ("10.0.0.2:40000", "93.184.216.34:443"),
                    ("10.0.0.2:40001", "93.184.216.35:443"),
                    ("10.0.0.2:40002", "192.168.1.10:22"),
                    ("10.0.0.2:40003", "169.254.169.254:80"),
                    ("10.0.0.2:40004", "100.64.1.1:80"),
                ],
            ),
        )],
    );
    let found = described(&aggregation, &nodes);
    assert_eq!(found.len(), 4);
    assert!(found.contains(&flow("client", "external:public", 443, 2)));
    assert!(found.contains(&flow("client", "external:private", 22, 1)));
    assert!(found.contains(&flow("client", "external:private", 80, 1)));
    assert!(found.contains(&flow("client", "external:linkLocal", 80, 1)));
    assert_eq!(aggregation.counters.attributed, 5);
}

#[test]
fn loopback_and_self_connections_are_internal() {
    let nodes = lab();
    let aggregation = run(
        &nodes,
        vec![observed(
            &nodes[2],
            sockets(
                &[],
                &[
                    ("127.0.0.1:40000", "127.0.0.1:5432"),
                    ("10.0.0.2:40001", "10.0.0.2:8080"),
                    ("[::1]:40002", "[::1]:9000"),
                ],
            ),
        )],
    );
    assert!(aggregation.flows.is_empty());
    assert_eq!(aggregation.counters.internal, 3);
}

#[test]
fn two_holders_of_one_address_make_the_connection_ambiguous() {
    let nodes = vec![
        network("front", "10.0.0.0/24"),
        container("one", "aaaaaaaaaaaa", &[("front", "10.0.0.9")]),
        container("two", "bbbbbbbbbbbb", &[("front", "10.0.0.9")]),
        container("client", "cccccccccccc", &[("front", "10.0.0.2")]),
    ];
    let aggregation = run(
        &nodes,
        vec![observed(
            &nodes[3],
            sockets(&[], &[("10.0.0.2:40000", "10.0.0.9:80")]),
        )],
    );
    assert!(aggregation.flows.is_empty());
    assert_eq!(aggregation.counters.ambiguous, 1);
}

#[test]
fn a_connection_whose_direction_cannot_be_told_is_ambiguous() {
    let nodes = lab();
    let aggregation = run(
        &nodes,
        vec![
            observed(
                &nodes[2],
                sockets(&[], &[("10.0.0.2:40000", "10.0.0.9:50000")]),
            ),
            observed(
                &nodes[1],
                sockets(&[], &[("10.0.0.9:50000", "10.0.0.2:40000")]),
            ),
        ],
    );
    assert!(aggregation.flows.is_empty());
    assert_eq!(aggregation.counters.ambiguous, 2);
}

#[test]
fn a_workload_on_the_host_network_is_not_guessed_into_a_flow() {
    let nodes = lab();
    let aggregation = run(
        &nodes,
        vec![observed(
            &nodes[1],
            sockets(&[], &[("192.168.68.5:40000", "10.0.0.2:80")]),
        )],
    );
    assert!(aggregation.flows.is_empty());
    assert_eq!(aggregation.counters.unattributed, 1);
}

#[test]
fn sockets_of_a_workload_the_snapshot_does_not_know_are_unattributed() {
    let nodes = lab();
    let stranger = container("stranger", "eeeeeeeeeeee", &[("front", "10.0.0.50")]);
    let aggregation = run(
        &nodes,
        vec![observed(
            &stranger,
            sockets(&[], &[("10.0.0.50:40000", "10.0.0.9:80")]),
        )],
    );
    assert!(aggregation.flows.is_empty());
    assert_eq!(aggregation.counters.unattributed, 1);
}

#[test]
fn an_empty_window_has_no_flows_and_no_counts() {
    let nodes = lab();
    let aggregation = run(
        &nodes,
        vec![
            observed(&nodes[1], sockets(&[8080], &[])),
            observed(&nodes[2], sockets(&[], &[])),
        ],
    );
    assert!(aggregation.flows.is_empty());
    assert_eq!(aggregation.counters, Counters::default());
}

#[test]
fn unspecified_ends_are_unattributed() {
    let nodes = lab();
    let aggregation = run(
        &nodes,
        vec![observed(
            &nodes[2],
            sockets(&[], &[("0.0.0.0:40000", "10.0.0.9:80")]),
        )],
    );
    assert!(aggregation.flows.is_empty());
    assert_eq!(aggregation.counters.unattributed, 1);
}

#[test]
fn a_dual_stack_socket_resolves_the_ipv4_workload() {
    let nodes = lab();
    let aggregation = run(
        &nodes,
        vec![observed(
            &nodes[2],
            sockets(&[], &[("[::ffff:10.0.0.2]:40000", "[::ffff:10.0.0.9]:80")]),
        )],
    );
    assert_eq!(
        described(&aggregation, &nodes),
        vec![flow("client", "web", 80, 1)]
    );
}

#[test]
fn pods_reach_services_through_their_cluster_addresses() {
    let nodes = vec![
        pod("web-1", "uid-1", "10.244.0.5"),
        pod("api-1", "uid-2", "10.244.0.6"),
        service("api", "10.96.0.10"),
    ];
    let aggregation = run(
        &nodes,
        vec![observed(
            &nodes[0],
            sockets(
                &[],
                &[
                    ("10.244.0.5:40000", "10.96.0.10:80"),
                    ("10.244.0.5:40001", "10.244.0.6:8080"),
                ],
            ),
        )],
    );
    let found = described(&aggregation, &nodes);
    assert!(found.contains(&flow("web-1", "api", 80, 1)));
    assert!(found.contains(&flow("web-1", "api-1", 8080, 1)));
}

#[test]
fn flows_with_the_most_connections_come_first() {
    let nodes = lab();
    let aggregation = run(
        &nodes,
        vec![observed(
            &nodes[2],
            sockets(
                &[],
                &[
                    ("10.0.0.2:40000", "10.0.0.9:80"),
                    ("10.0.0.2:40001", "93.184.216.34:443"),
                    ("10.0.0.2:40002", "93.184.216.34:443"),
                ],
            ),
        )],
    );
    assert_eq!(
        described(&aggregation, &nodes),
        vec![
            flow("client", "external:public", 443, 2),
            flow("client", "web", 80, 1),
        ]
    );
}
