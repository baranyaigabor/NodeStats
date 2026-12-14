use super::*;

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
}

fn availability_of(docker: Access, kubernetes: Access) -> Availability {
    EngineAccess { docker, kubernetes }.availability()
}

#[test]
fn a_readable_engine_makes_the_section_available_whatever_the_other_one_says() {
    for other in [
        Access::Available,
        Access::Denied,
        Access::Unavailable,
        Access::Unsupported,
        Access::Unknown,
    ] {
        assert_eq!(
            availability_of(Access::Available, other),
            Availability::Available
        );
        assert_eq!(
            availability_of(other, Access::Available),
            Availability::Available
        );
    }
}

#[test]
fn a_permission_failure_without_a_readable_engine_is_denied() {
    assert_eq!(
        availability_of(Access::Denied, Access::Unavailable),
        Availability::Denied
    );
    assert_eq!(
        availability_of(Access::Unknown, Access::Denied),
        Availability::Denied
    );
}

#[test]
fn engines_that_cannot_provide_anything_make_the_section_unsupported() {
    assert_eq!(
        availability_of(Access::Unsupported, Access::Unsupported),
        Availability::Unsupported
    );
}

#[test]
fn absent_or_unknown_engines_keep_the_section_available_with_its_states() {
    assert_eq!(
        availability_of(Access::Unavailable, Access::Unavailable),
        Availability::Available
    );
    assert_eq!(
        availability_of(Access::Unknown, Access::Unsupported),
        Availability::Available
    );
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

#[test]
fn a_docker_container_keeps_its_logical_id_when_it_is_recreated() {
    let before = serde_json::json!({
        "Id": "a".repeat(64),
        "Name": "/web",
        "Config": {"Labels": {"com.docker.compose.project": "shop"}}
    });
    let mut after = before.clone();
    after["Id"] = serde_json::json!("b".repeat(64));
    let old = DockerIdentity::of(&before).unwrap();
    let new = DockerIdentity::of(&after).unwrap();
    assert_eq!(old.id, "docker/local/shop/container/web");
    assert_eq!(old.id, new.id);
    assert_ne!(old.instance, new.instance);
    assert_eq!(old.name, "web");
}

#[test]
fn a_container_without_a_project_lives_in_the_empty_namespace() {
    let inspect =
        serde_json::json!({"Id": "c".repeat(64), "Name": "/solo", "Config": {"Labels": {}}});
    assert_eq!(
        DockerIdentity::of(&inspect).unwrap().id,
        "docker/local/_/container/solo"
    );
    assert_eq!(
        DockerIdentity::of(&serde_json::json!({"Id": "", "Name": "/x"})),
        None
    );
    assert_eq!(
        DockerIdentity::of(&serde_json::json!({"Id": "d", "Name": "/"})),
        None
    );
}
