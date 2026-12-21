use super::*;
use crate::policy::{self, EntryPoint, Flags};
use serde_json::json;
use std::{fs, net::Ipv4Addr};

fn listener(port: u16, protocol: Protocol, address: &str, pid: Option<u32>) -> Listener {
    let mut listener = Listener::new(protocol, address.parse().unwrap(), port);
    if let Some(pid) = pid {
        listener.owners = vec![Owner::new(pid, 1_000 + u64::from(pid), "daemon")];
    }
    listener
}

fn collected(listeners: Vec<Listener>) -> Collected {
    Collected {
        listeners,
        reasons: BTreeSet::new(),
        uninspectable: None,
    }
}

#[test]
fn entries_are_sorted_canonically_and_merged_by_address() {
    let finished = finish(collected(vec![
        listener(443, Protocol::Tcp, "0.0.0.0", Some(20)),
        listener(22, Protocol::Tcp, "::", None),
        listener(443, Protocol::Tcp, "0.0.0.0", Some(21)),
        listener(22, Protocol::Tcp, "0.0.0.0", Some(5)),
        listener(22, Protocol::Udp, "0.0.0.0", None),
    ]));
    let order: Vec<_> = finished
        .listeners
        .iter()
        .map(|entry| (entry.port, entry.protocol, entry.family))
        .collect();
    assert_eq!(
        order,
        [
            (22, Protocol::Tcp, Family::Ipv4),
            (22, Protocol::Tcp, Family::Ipv6),
            (22, Protocol::Udp, Family::Ipv4),
            (443, Protocol::Tcp, Family::Ipv4),
        ]
    );
    let pids: Vec<_> = finished.listeners[3]
        .owners
        .iter()
        .map(|owner| owner.pid)
        .collect();
    assert_eq!(pids, [20, 21]);
}

#[test]
fn an_unchanged_machine_always_renders_the_same_report() {
    let first = finish(collected(vec![
        listener(80, Protocol::Tcp, "0.0.0.0", Some(1)),
        listener(22, Protocol::Tcp, "0.0.0.0", Some(2)),
    ]));
    let second = finish(collected(vec![
        listener(22, Protocol::Tcp, "0.0.0.0", Some(2)),
        listener(80, Protocol::Tcp, "0.0.0.0", Some(1)),
    ]));
    assert_eq!(render(Ok(first)), render(Ok(second)));
}

#[test]
fn owners_are_capped_and_the_cap_is_flagged() {
    let many: Vec<_> = (0..=MAX_OWNERS as u32)
        .map(|pid| listener(80, Protocol::Tcp, "0.0.0.0", Some(pid)))
        .collect();
    let finished = finish(collected(many));
    assert_eq!(finished.listeners[0].owners.len(), MAX_OWNERS);
    assert!(finished.listeners[0].owners_truncated);
}

#[test]
fn the_list_is_bounded_and_the_total_and_reason_stay_honest() {
    let many: Vec<_> = (1..=(MAX_LISTENERS as u32 + 10))
        .map(|port| Listener::new(Protocol::Tcp, Ipv4Addr::UNSPECIFIED.into(), port as u16))
        .collect();
    let finished = finish(collected(many));
    assert!(finished.reasons.contains(&PartialReason::Truncated));
    let section = render(Ok(finished)).unwrap();
    assert_eq!(
        section["listeners"].as_array().unwrap().len(),
        MAX_LISTENERS
    );
    assert_eq!(section["total"], MAX_LISTENERS + 10);
    assert_eq!(section["coverage"], "partial");
}

#[test]
fn a_report_larger_than_the_section_budget_loses_the_tail_and_says_so() {
    let long_name = "n".repeat(MAX_NAME_CHARS);
    let heavy: Vec<_> = (1..=MAX_LISTENERS as u32)
        .map(|port| {
            let mut entry = Listener::new(Protocol::Tcp, Ipv4Addr::UNSPECIFIED.into(), port as u16);
            entry.owners = (0..MAX_OWNERS as u32)
                .map(|pid| Owner::new(pid, u64::from(pid), &long_name))
                .collect();
            entry
        })
        .collect();
    let section = render(Ok(finish(collected(heavy)))).unwrap();
    let shown = section["listeners"].as_array().unwrap().len();
    assert!(shown > 0 && shown < MAX_LISTENERS);
    assert_eq!(section["total"], MAX_LISTENERS);
    assert_eq!(section["coverage"], "partial");
    assert!(
        section["partialReasons"]
            .as_array()
            .unwrap()
            .contains(&json!("truncated"))
    );
    assert!(
        serde_json::to_vec(&section).unwrap().len() <= crate::section_wire::SECTION_BUDGET_BYTES
    );
}

#[test]
fn a_complete_report_has_the_documented_shape() {
    let finished = finish(collected(vec![
        listener(22, Protocol::Tcp, "0.0.0.0", Some(7)),
        listener(631, Protocol::Tcp, "::1", None),
    ]));
    let section = render(Ok(finished)).unwrap();
    assert_eq!(section["version"], 1);
    assert_eq!(section["availability"], "ok");
    assert_eq!(section["coverage"], "complete");
    assert!(section.get("partialReasons").is_none());
    assert_eq!(section["total"], 2);
    assert_eq!(
        section["listeners"][0],
        json!({
            "protocol": "tcp",
            "family": "ipv4",
            "address": "0.0.0.0",
            "port": 22,
            "wildcard": true,
            "owners": [{"pid": 7, "started": "1007", "name": "daemon"}]
        })
    );
    assert_eq!(
        section["listeners"][1],
        json!({
            "protocol": "tcp",
            "family": "ipv6",
            "address": "::1",
            "port": 631,
            "wildcard": false
        })
    );
}

#[test]
fn reasons_make_the_report_partial_and_are_listed() {
    let mut partial = collected(vec![listener(22, Protocol::Tcp, "0.0.0.0", None)]);
    partial.reasons.insert(PartialReason::OtherNamespace);
    partial.reasons.insert(PartialReason::Permission);
    let section = render(Ok(partial)).unwrap();
    assert_eq!(section["coverage"], "partial");
    assert_eq!(
        section["partialReasons"],
        json!(["permission", "otherNamespace"])
    );
}

#[test]
fn the_uninspectable_count_is_reported_only_when_a_reader_counted_it() {
    let unknown = render(Ok(collected(Vec::new()))).unwrap();
    assert!(unknown.get("uninspectableProcesses").is_none());
    let mut counted = collected(Vec::new());
    counted.uninspectable = Some(0);
    assert_eq!(
        render(Ok(counted)).unwrap()["uninspectableProcesses"],
        json!(0)
    );
    let mut some = collected(vec![listener(22, Protocol::Tcp, "0.0.0.0", None)]);
    some.uninspectable = Some(3);
    some.reasons.insert(PartialReason::Permission);
    let section = render(Ok(finish(some))).unwrap();
    assert_eq!(section["uninspectableProcesses"], json!(3));
    assert_eq!(section["partialReasons"], json!(["permission"]));
}

#[test]
fn an_unavailable_source_reports_its_status_and_never_an_empty_list() {
    for status in [
        SourceStatus::Denied,
        SourceStatus::Unsupported,
        SourceStatus::Unknown,
    ] {
        let section = render(Err(Unavailable(status))).unwrap();
        assert_eq!(section["availability"], json!(status));
        assert!(section.get("listeners").is_none());
        assert!(section.get("total").is_none());
        assert!(section.get("coverage").is_none());
    }
}

#[test]
fn windows_marks_per_process_byte_rates_unavailable_and_other_platforms_do_not() {
    let section = render(Ok(collected(Vec::new()))).unwrap();
    let expected = if cfg!(windows) {
        "unavailable"
    } else {
        "available"
    };
    assert_eq!(section["processRates"], expected);
}

fn context() -> Context {
    Context {
        interval: Duration::from_secs(300),
    }
}

#[test]
fn nothing_is_enumerated_without_the_network_inventory_capability() {
    let (_dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let mut provider = Listeners::new(policy);
    assert!(provider.collect(&context()).is_none());
}

#[test]
fn the_capability_enables_the_section_and_revoking_it_stops_it() {
    let (dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let config = dir.path().join(crate::config::CONFIG_FILE);
    fs::write(&config, "allow_network_inventory = true\n").unwrap();
    policy.fresh();
    let mut provider = Listeners::new(policy.clone());
    assert_eq!(provider.grant(), Grant::Given);
    let section = provider.collect(&context());
    if cfg!(any(target_os = "linux", target_os = "macos", windows)) {
        assert!(section.is_some());
    }
    fs::write(&config, "allow_network_inventory = false\n").unwrap();
    policy.fresh();
    assert_eq!(provider.grant(), Grant::Withheld);
    assert!(provider.collect(&context()).is_none());
}

#[test]
fn the_section_is_a_slow_on_change_section() {
    let (_dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let provider = Listeners::new(policy);
    assert_eq!(provider.name(), "listeners");
    assert_eq!(provider.tier(), Tier::Slow);
    assert!(!provider.partial());
    assert_eq!(
        provider.delivery(),
        Delivery::OnChange {
            ignore: &[],
            refresh: REFRESH
        }
    );
}
