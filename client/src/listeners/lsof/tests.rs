use super::*;
use std::net::IpAddr;

const OUTPUT: &str = "\
p696
cControlCenter
f9
tIPv4
PTCP
n*:7000
TST=LISTEN
TQR=0
f10
tIPv6
PTCP
n*:7000
TST=LISTEN
p812
ccom.docker.backend
f12
tIPv4
PTCP
n127.0.0.1:8081
TST=LISTEN
f13
tIPv6
PTCP
n[::1]:631
TST=LISTEN
f14
tIPv4
PTCP
n127.0.0.1:8081->127.0.0.1:52000
TST=ESTABLISHED
f15
tIPv4
PUDP
n*:5353
f16
tIPv4
PUDP
n*:*
f17
tIPv4
PUDP
n10.0.0.2:123->10.0.0.1:123
f18
tIPv6
PUDP
n[fe80:4::1%en0]:5353
p900
cbroken
f1
tIPv4
PTCP
nnonsense
TST=LISTEN
";

fn entries() -> Vec<Entry> {
    parse(OUTPUT)
}

#[test]
fn listening_sockets_of_both_families_are_parsed_with_their_process() {
    let entries = entries();
    let described: Vec<_> = entries
        .iter()
        .map(|entry| {
            (
                entry.pid,
                entry.command.as_str(),
                entry.listener.protocol,
                entry.listener.family,
                entry.listener.address.as_str(),
                entry.listener.port,
            )
        })
        .collect();
    assert_eq!(
        described,
        [
            (
                696,
                "ControlCenter",
                Protocol::Tcp,
                Family::Ipv4,
                "0.0.0.0",
                7000
            ),
            (
                696,
                "ControlCenter",
                Protocol::Tcp,
                Family::Ipv6,
                "::",
                7000
            ),
            (
                812,
                "com.docker.backend",
                Protocol::Tcp,
                Family::Ipv4,
                "127.0.0.1",
                8081
            ),
            (
                812,
                "com.docker.backend",
                Protocol::Tcp,
                Family::Ipv6,
                "::1",
                631
            ),
            (
                812,
                "com.docker.backend",
                Protocol::Udp,
                Family::Ipv4,
                "0.0.0.0",
                5353
            ),
            (
                812,
                "com.docker.backend",
                Protocol::Udp,
                Family::Ipv6,
                "fe80:4::1",
                5353
            ),
        ]
    );
}

#[test]
fn wildcard_binds_are_flagged_and_specific_binds_are_not() {
    let entries = entries();
    assert!(entries[0].listener.wildcard);
    assert!(entries[1].listener.wildcard);
    assert!(!entries[2].listener.wildcard);
}

#[test]
fn established_connected_unbound_and_malformed_sockets_are_skipped() {
    let ports: Vec<_> = entries().iter().map(|entry| entry.listener.port).collect();
    assert!(!ports.contains(&52000));
    assert!(!ports.contains(&123));
    assert_eq!(ports.len(), 6);
}

#[test]
fn an_address_of_the_wrong_family_is_rejected() {
    assert_eq!(parse_name("127.0.0.1:80", Family::Ipv6), None);
    assert_eq!(
        parse_name("[::1]:80", Family::Ipv6),
        Some(("::1".parse::<IpAddr>().unwrap(), 80))
    );
}

fn identity_of(pairs: &'static [(u32, u64)]) -> impl Fn(u32) -> Option<u64> {
    move |pid| {
        pairs
            .iter()
            .find(|(candidate, _)| *candidate == pid)
            .map(|(_, started)| *started)
    }
}

#[test]
fn owners_carry_the_start_identity_and_the_command() {
    let collected = attribute(
        entries(),
        2_000,
        &identity_of(&[(696, 1_000), (812, 1_500)]),
        true,
    );
    assert_eq!(
        collected.listeners[0].owners,
        [Owner::new(696, 1_000, "ControlCenter")]
    );
    assert!(collected.reasons.is_empty());
}

#[test]
fn a_process_that_started_after_the_listing_cannot_own_a_listed_socket() {
    let collected = attribute(
        entries(),
        1_200,
        &identity_of(&[(696, 1_000), (812, 1_500)]),
        true,
    );
    assert_eq!(collected.listeners[0].owners.len(), 1);
    assert!(collected.listeners[2].owners.is_empty());
}

#[test]
fn a_vanished_process_leaves_the_socket_without_an_owner() {
    let collected = attribute(entries(), 2_000, &identity_of(&[(696, 1_000)]), true);
    assert!(collected.listeners[3].owners.is_empty());
    assert_eq!(collected.listeners.len(), 6);
}

#[test]
fn an_unprivileged_run_is_always_partial() {
    let collected = attribute(entries(), 2_000, &identity_of(&[]), false);
    assert!(collected.reasons.contains(&PartialReason::Permission));
}
