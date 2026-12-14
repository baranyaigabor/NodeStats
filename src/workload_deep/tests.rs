use super::*;
use crate::engine_access::Listing;
use claims::quantity_bytes;
use model::{RunState, UsageState};
use serde_json::json;

const DOCKER_INSPECT: &str = include_str!("fixtures/docker_inspect.json");
const DOCKER_RECREATED: &str = include_str!("fixtures/docker_inspect_recreated.json");
const KUBE_OBJECTS: &str = include_str!("fixtures/kube_objects.json");
const KUBE_RECREATED: &str = include_str!("fixtures/kube_recreated.json");
const KUBE_SUMMARY: &str = include_str!("fixtures/kube_stats_summary.json");
const CLUSTER: &str = "kind-dev";

fn array(text: &str) -> Vec<Value> {
    serde_json::from_str(text).unwrap()
}

fn items(text: &str) -> Vec<Value> {
    serde_json::from_str::<Value>(text).unwrap()["items"]
        .as_array()
        .unwrap()
        .clone()
}

fn docker_by_name(name: &str) -> ContainerState {
    let found = docker::containers(&array(DOCKER_INSPECT));
    found
        .into_iter()
        .find(|container| container.name == name)
        .unwrap()
}

fn kube_container(pod: &str, container: &str) -> ContainerState {
    let pods = of_kind(&items(KUBE_OBJECTS), POD_KIND);
    kube::containers(&pods, CLUSTER)
        .into_iter()
        .find(|state| state.id.ends_with(&format!("/pod/{pod}/{container}")))
        .unwrap()
}

fn claim(name: &str, summary: Option<&Value>) -> ClaimState {
    let objects = items(KUBE_OBJECTS);
    let pods = of_kind(&objects, POD_KIND);
    let volumes = of_kind(&objects, CLAIM_KIND);
    claims::claims(&volumes, &pods, summary, CLUSTER)
        .into_iter()
        .find(|claim| claim.name == name)
        .unwrap()
}

fn summary() -> Value {
    serde_json::from_str(KUBE_SUMMARY).unwrap()
}

#[test]
fn an_out_of_memory_kill_is_reported_with_its_exit_code_and_flag() {
    let container = docker_by_name("ns-wp14-oom");
    let exit = container.last_exit.unwrap();
    assert_eq!(container.state, RunState::Exited);
    assert_eq!(exit.code, 137);
    assert_eq!(exit.reason, "OOMKilled");
    assert!(exit.oom_killed);
    assert!(exit.finished_at.is_some());
    assert_eq!(container.id, "docker/local/_/container/ns-wp14-oom");
    assert_eq!(container.instance.len(), 12);
}

#[test]
fn a_plain_failure_is_not_mistaken_for_an_out_of_memory_kill() {
    let exit = docker_by_name("ns-wp14-exit3").last_exit.unwrap();
    assert_eq!(exit.code, 3);
    assert_eq!(exit.reason, "Error");
    assert!(!exit.oom_killed);
}

#[test]
fn a_container_that_could_not_start_keeps_the_runtime_error() {
    let container = docker_by_name("ns-wp14-badcmd2");
    let exit = container.last_exit.unwrap();
    assert_eq!(container.state, RunState::Created);
    assert_eq!(exit.code, 127);
    assert_eq!(exit.reason, "Error");
    assert!(exit.message.unwrap().ends_with("no such file or directory"));
    assert_eq!(exit.finished_at, None);
    assert_eq!(container.started_at, None);
}

#[test]
fn restarts_are_counted_and_a_running_container_has_no_exit_to_report() {
    let retried = docker_by_name("ns-wp14-retry");
    assert_eq!(retried.restart_count, Some(2));
    assert_eq!(retried.last_exit.unwrap().code, 1);

    let running = docker_by_name("ns-wp14-sleep");
    assert_eq!(running.state, RunState::Running);
    assert_eq!(running.last_exit, None);
    assert!(running.started_at.is_some());
}

#[test]
fn a_recreated_container_keeps_its_name_and_starts_a_new_generation() {
    let before = docker_by_name("ns-wp14-sleep");
    let after = docker::containers(&array(DOCKER_RECREATED))
        .into_iter()
        .next()
        .unwrap();
    assert_eq!(before.id, after.id);
    assert_ne!(before.instance, after.instance);
    assert_eq!(after.restart_count, Some(0));
}

#[test]
fn documents_without_an_id_or_a_name_are_skipped() {
    let broken = vec![json!({"Name": "/x"}), json!({"Id": "abc"}), json!("text")];
    assert!(docker::containers(&broken).is_empty());
}

#[test]
fn compose_containers_are_grouped_by_their_project() {
    let inspect = json!({
        "Id": "a".repeat(64),
        "Name": "/shop-web-1",
        "Config": {"Labels": {"com.docker.compose.project": "shop"}},
        "State": {"Status": "running", "Running": true}
    });
    assert_eq!(
        docker::container(&inspect).unwrap().id,
        "docker/local/shop/container/shop-web-1"
    );
}

#[test]
fn out_of_memory_and_a_crash_loop_are_separate_conditions() {
    let oom = kube_container("api-6d9f7c8b5-x2k4p", "app");
    assert_eq!(oom.state, RunState::Running);
    assert_eq!(oom.waiting, None);
    let exit = oom.last_exit.unwrap();
    assert_eq!(exit.reason, "OOMKilled");
    assert!(exit.oom_killed);
    assert_eq!(exit.code, 137);
    assert_eq!(exit.signal, Some(9));
    assert_eq!(oom.restart_count, Some(2));

    let crash = kube_container("worker-7c5d9-q8w2z", "main");
    assert_eq!(crash.state, RunState::Waiting);
    assert_eq!(crash.waiting.as_ref().unwrap().reason, "CrashLoopBackOff");
    let exit = crash.last_exit.unwrap();
    assert_eq!(exit.reason, "Error");
    assert!(!exit.oom_killed);
    assert_eq!(exit.message.as_deref(), Some("panic: connection refused"));
}

#[test]
fn a_waiting_container_without_an_earlier_run_has_no_exit() {
    let pulling = kube_container("image-pull", "app");
    assert_eq!(pulling.waiting.unwrap().reason, "ImagePullBackOff");
    assert_eq!(pulling.last_exit, None);
}

#[test]
fn a_finished_container_reports_its_completion_and_init_containers_are_included() {
    let done = kube_container("report-28000-abcde", "report");
    assert_eq!(done.state, RunState::Terminated);
    let exit = done.last_exit.unwrap();
    assert_eq!(
        (exit.code, exit.reason.as_str(), exit.oom_killed),
        (0, "Completed", false)
    );

    let init = kube_container("db-0", "migrate");
    assert_eq!(init.last_exit.unwrap().reason, "Completed");
}

#[test]
fn pods_without_container_statuses_produce_no_records() {
    let all = kube::containers(&of_kind(&items(KUBE_OBJECTS), POD_KIND), CLUSTER);
    assert!(
        all.iter()
            .all(|state| !state.id.contains("pending-unscheduled"))
    );
}

#[test]
fn a_recreated_pod_keeps_its_logical_id_and_changes_its_instance() {
    let before = kube_container("db-0", "postgres");
    let after = kube::containers(&items(KUBE_RECREATED), CLUSTER)
        .into_iter()
        .next()
        .unwrap();
    assert_eq!(before.id, after.id);
    assert_ne!(before.instance, after.instance);
    assert_eq!(before.id, "kubernetes/kind-dev/shop/pod/db-0/postgres");
}

#[test]
fn saturation_comes_only_from_matched_volume_statistics() {
    let summary = summary();
    let database = claim("data-db-0", Some(&summary));
    assert!(database.mounted);
    assert_eq!(database.usage.state, UsageState::Measured);
    assert_eq!(database.usage.used_bytes, Some(6_871_947_674));
    assert_eq!(database.usage.capacity_bytes, Some(8_589_934_592));
    assert_eq!(database.usage.percent, Some(80.0));
    assert_eq!(database.requested_bytes, Some(8 << 30));
}

#[test]
fn a_request_or_a_provisioned_size_never_produces_a_percentage() {
    let summary = summary();
    let silent = claim("data-cache-0", Some(&summary));
    assert!(silent.mounted);
    assert_eq!(silent.usage.state, UsageState::Unavailable);
    assert_eq!(silent.usage.percent, None);
    assert_eq!(silent.usage.used_bytes, None);
    assert_eq!(silent.provisioned_bytes, Some(2 << 30));
}

#[test]
fn a_claim_that_no_running_pod_mounts_is_shown_as_not_mounted() {
    let summary = summary();
    for name in ["unused-claim", "scratch", "pending-claim"] {
        let claim = claim(name, Some(&summary));
        assert!(!claim.mounted, "{name}");
        assert_eq!(claim.usage.state, UsageState::NotMounted, "{name}");
        assert_eq!(claim.usage.percent, None, "{name}");
    }
    let pending = claim("pending-claim", Some(&summary));
    assert_eq!(pending.phase, "Pending");
    assert_eq!(pending.requested_bytes, Some(5 << 30));
    assert_eq!(pending.provisioned_bytes, None);
}

#[test]
fn an_unreadable_statistics_source_makes_mounted_claims_unknown_not_unavailable() {
    let database = claim("data-db-0", None);
    assert_eq!(database.usage.state, UsageState::Unknown);
    assert_eq!(database.usage.percent, None);
    assert_eq!(
        claim("unused-claim", None).usage.state,
        UsageState::NotMounted
    );
}

#[test]
fn a_zero_capacity_entry_cannot_divide() {
    let summary = json!({"pods": [{"volume": [
        {"usedBytes": 10, "capacityBytes": 0, "pvcRef": {"name": "data-db-0", "namespace": "shop"}}
    ]}]});
    let database = claim("data-db-0", Some(&summary));
    assert_eq!(database.usage.state, UsageState::Unavailable);
    assert_eq!(database.usage.percent, None);
}

#[test]
fn the_largest_use_wins_when_several_pods_report_the_same_claim() {
    let entry = |used: u64| json!({"volume": [{"usedBytes": used, "capacityBytes": 100, "pvcRef": {"name": "data-db-0", "namespace": "shop"}}]});
    let forward = json!({"pods": [entry(10), entry(60)]});
    let backward = json!({"pods": [entry(60), entry(10)]});
    assert_eq!(
        claim("data-db-0", Some(&forward)).usage.percent,
        claim("data-db-0", Some(&backward)).usage.percent
    );
    assert_eq!(claim("data-db-0", Some(&forward)).usage.percent, Some(60.0));
}

#[test]
fn kubernetes_quantities_are_exact_or_rejected() {
    assert_eq!(quantity_bytes("8Gi"), Some(8 << 30));
    assert_eq!(quantity_bytes("500M"), Some(500_000_000));
    assert_eq!(quantity_bytes("10"), Some(10));
    assert_eq!(quantity_bytes("1Ti"), Some(1 << 40));
    assert_eq!(quantity_bytes("1500m"), None);
    assert_eq!(quantity_bytes("1.5Gi"), None);
    assert_eq!(quantity_bytes("Gi"), None);
    assert_eq!(quantity_bytes("99999999999Ei"), None);
}

fn kubernetes_snapshot(with_summary: bool) -> Result<KubeSnapshot, Access> {
    Ok(KubeSnapshot {
        cluster: CLUSTER.into(),
        objects: items(KUBE_OBJECTS),
        summary: with_summary.then(summary),
    })
}

fn docker_listing() -> Result<Listing, Access> {
    Ok(Listing {
        items: array(DOCKER_INSPECT),
        truncated: false,
    })
}

#[test]
fn a_full_collection_is_complete_and_lists_trouble_first() {
    let report = build(&Sources {
        docker: docker_listing(),
        kubernetes: kubernetes_snapshot(true),
    });
    assert!(report.complete);
    assert_eq!(report.engines.docker, Access::Available);
    assert_eq!(report.engines.kubernetes, Access::Available);
    assert!(report.containers.first().unwrap().needs_attention());
    let healthy = report
        .containers
        .iter()
        .position(|container| !container.needs_attention())
        .unwrap();
    assert!(
        report.containers[healthy..]
            .iter()
            .all(|container| !container.needs_attention())
    );
    assert_eq!(report.claims.len(), 5);
}

#[test]
fn an_engine_that_cannot_be_read_never_looks_like_an_engine_without_workloads() {
    let report = build(&Sources {
        docker: Err(Access::Denied),
        kubernetes: Err(Access::Unavailable),
    });
    assert!(!report.complete);
    assert_eq!(report.engines.docker, Access::Denied);
    assert!(report.containers.is_empty());

    let none = build(&Sources {
        docker: Err(Access::Unavailable),
        kubernetes: Err(Access::Unavailable),
    });
    assert!(none.complete);
}

#[test]
fn a_bounded_listing_marks_the_report_incomplete() {
    let truncated = build(&Sources {
        docker: Ok(Listing {
            items: array(DOCKER_INSPECT),
            truncated: true,
        }),
        kubernetes: Err(Access::Unavailable),
    });
    assert!(!truncated.complete);

    let many: Vec<Value> = (0..MAX_CONTAINER_RECORDS + 5)
        .map(|index| {
            json!({
                "Id": format!("{index:064x}"),
                "Name": format!("/c{index}"),
                "State": {"Status": "running", "Running": true}
            })
        })
        .collect();
    let report = build(&Sources {
        docker: Ok(Listing {
            items: many,
            truncated: false,
        }),
        kubernetes: Err(Access::Unavailable),
    });
    assert_eq!(report.containers.len(), MAX_CONTAINER_RECORDS);
    assert!(!report.complete);
}

#[test]
fn the_payload_uses_camel_case_and_leaves_unknown_fields_out() {
    let report = build(&Sources {
        docker: docker_listing(),
        kubernetes: Err(Access::Unavailable),
    });
    let value = serde_json::to_value(&report).unwrap();
    let oom = value["containers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|container| container["name"] == "ns-wp14-oom")
        .unwrap();
    assert_eq!(oom["lastExit"]["oomKilled"], true);
    assert_eq!(oom["lastExit"]["code"], 137);
    assert!(oom.get("waiting").is_none());
    assert!(oom.get("namespace").is_none());
    assert_eq!(value["engines"]["docker"], "available");
    assert_eq!(value["engines"]["kubernetes"], "unavailable");
    assert_eq!(value["version"], 1);
}

#[test]
fn the_report_stays_far_below_the_section_size_limit() {
    let report = build(&Sources {
        docker: docker_listing(),
        kubernetes: kubernetes_snapshot(true),
    });
    let bytes = serde_json::to_vec(&report).unwrap().len();
    assert!(bytes < crate::sections::MAX_SECTION_BYTES / 4, "{bytes}");
}

#[test]
fn the_provider_is_a_medium_section_delivered_on_change() {
    let provider = WorkloadDeep::default();
    assert_eq!(provider.name(), "workloadDeep");
    assert_eq!(provider.tier(), Tier::Medium);
    assert!(!provider.partial());
    assert!(matches!(provider.delivery(), Delivery::OnChange { .. }));
}
