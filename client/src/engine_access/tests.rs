use super::*;

#[test]
fn a_readable_source_makes_the_section_available() {
    assert_eq!(
        Access::combine([Access::Denied, Access::Available, Access::Unknown]),
        Access::Available
    );
}

#[test]
fn failures_are_ranked_by_how_much_they_tell() {
    assert_eq!(
        Access::combine([Access::Unavailable, Access::Denied]),
        Access::Denied
    );
    assert_eq!(
        Access::combine([Access::Unavailable, Access::Unknown]),
        Access::Unknown
    );
    assert_eq!(
        Access::combine([Access::Unavailable, Access::Unsupported]),
        Access::Unsupported
    );
    assert_eq!(Access::combine([]), Access::Unavailable);
}

#[test]
fn only_a_final_answer_proves_that_a_missing_object_does_not_exist() {
    for access in [Access::Available, Access::Unavailable, Access::Unsupported] {
        assert!(access.is_conclusive());
    }
    for access in [Access::Denied, Access::Unknown] {
        assert!(!access.is_conclusive());
    }
    let engines = EngineAccess {
        docker: Access::Available,
        kubernetes: Access::Denied,
    };
    assert!(!engines.is_conclusive());
    assert_eq!(engines.overall(), Access::Available);
}

#[test]
fn engine_states_map_to_the_wire_vocabulary() {
    assert_eq!(Access::from(EngineState::Denied), Access::Denied);
    assert_eq!(Access::from(EngineState::Unavailable), Access::Unavailable);
    assert_eq!(
        serde_json::to_string(&EngineAccess::default()).unwrap(),
        r#"{"docker":"unknown","kubernetes":"unknown"}"#
    );
}

#[test]
fn identifiers_are_stable_logical_names_without_separators_inside_segments() {
    assert_eq!(
        object_id(
            Engine::Docker,
            LOCAL_CLUSTER,
            "shop",
            "container",
            "shop-web-1"
        ),
        "docker/local/shop/container/shop-web-1"
    );
    assert_eq!(
        object_id(Engine::Kubernetes, "kind-dev", "default", "pod", "a/b\nc"),
        "kubernetes/kind-dev/default/pod/a_b_c"
    );
    assert_eq!(
        object_id(Engine::Docker, LOCAL_CLUSTER, "", "network", "bridge"),
        "docker/local/_/network/bridge"
    );
    let long = "x".repeat(500);
    let id = object_id(Engine::Docker, LOCAL_CLUSTER, "ns", "container", &long);
    assert_eq!(id.rsplit('/').next().unwrap().len(), MAX_SEGMENT_CHARS);
}

#[test]
fn unset_and_malformed_timestamps_are_not_dates() {
    assert_eq!(timestamp("0001-01-01T00:00:00Z"), None);
    assert_eq!(timestamp("yesterday"), None);
    assert_eq!(timestamp(""), None);
    assert_eq!(
        timestamp("2026-12-13T11:45:47.409733424Z").as_deref(),
        Some("2026-12-13T11:45:47.409733424Z")
    );
    assert_eq!(
        timestamp("2026-12-13T12:45:47+01:00").as_deref(),
        Some("2026-12-13T12:45:47+01:00")
    );
}

#[test]
fn short_ids_drop_the_digest_prefix() {
    assert_eq!(short_id("sha256:0123456789abcdef0123"), "0123456789ab");
    assert_eq!(short_id("abc"), "abc");
}

#[test]
fn only_full_hexadecimal_ids_are_accepted_from_listings() {
    assert!(is_full_id(&"a1".repeat(32)));
    assert!(!is_full_id("a1a1"));
    assert!(!is_full_id(&"g".repeat(64)));
    assert_eq!(bounded("héllo wörld", 5), "héllo");
    assert_eq!(bounded_tail("héllo wörld", 5), "wörld");
    assert_eq!(bounded_tail("abc", 5), "abc");
}
