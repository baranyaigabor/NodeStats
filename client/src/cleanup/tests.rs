use super::*;
use docker::parse_size;
use journal::parse_disk_usage;
use serde_json::json;
use std::collections::BTreeSet;

const DOCKER_DF: &str = include_str!("fixtures/docker_df.json");
const KUBE_CLEANUP: &str = include_str!("fixtures/kube_cleanup.json");
const JOURNAL_USAGE: &str = include_str!("fixtures/journal_usage.txt");

const IMAGE_ID: &str = "sha256:a0890221e97398d5c5938350e314e0f08177272ab73c598a72684877a63249ae";
const DANGLING_ID: &str = "sha256:5b90bc14609fb540187707408544d5b162b6ae8476058d69ee767968803e45c0";
const STOPPED_ID: &str = "f83e48fc4350cb554e0461f7514e2758e49f27e2effa419889ea0f50c63ac09a";

fn usage() -> Value {
    serde_json::from_str(DOCKER_DF).unwrap()
}

fn kube_objects() -> Vec<Value> {
    let list: Value = serde_json::from_str(KUBE_CLEANUP).unwrap();
    list["items"].as_array().unwrap().clone()
}

fn find<'a>(resources: &'a [Resource], id: &str) -> &'a Resource {
    resources
        .iter()
        .find(|resource| resource.id == id)
        .unwrap_or_else(|| panic!("missing {id}"))
}

fn sources() -> Sources {
    Sources {
        docker: Ok(usage()),
        docker_inspected: Inspected::default(),
        kubernetes: Ok(KubeObjects {
            cluster: "local".to_owned(),
            objects: kube_objects(),
        }),
        journal_bytes: Ok(4_187_593_114),
    }
}

#[test]
fn docker_sizes_are_parsed_as_decimal_estimates() {
    assert_eq!(parse_size("0B"), Some(0));
    assert_eq!(parse_size("25B"), Some(25));
    assert_eq!(parse_size("21.27kB"), Some(21_270));
    assert_eq!(parse_size("1.049MB"), Some(1_049_000));
    assert_eq!(parse_size("163.9MB"), Some(163_900_000));
    assert_eq!(parse_size("1GB"), Some(1_000_000_000));
    assert_eq!(parse_size("2.5TB"), Some(2_500_000_000_000));
    assert_eq!(parse_size("0B (virtual 1.1GB)"), Some(0));
    assert_eq!(parse_size("  7kB "), Some(7_000));
}

#[test]
fn unreadable_sizes_are_unknown_not_zero() {
    for text in [
        "", "N/A", "abc", "12", "1.2XB", "-5B", "kB", "1..2MB", "NaNB",
    ] {
        assert_eq!(parse_size(text), None, "{text:?}");
    }
}

#[test]
fn images_are_split_into_tagged_and_dangling_with_their_use() {
    let resources = docker::resources(&usage());
    let tagged = find(&resources, "docker/local/_/image/ns-wp14-clean:1");
    assert_eq!(tagged.kind, ResourceKind::Image);
    assert_eq!(tagged.name, "ns-wp14-clean:1");
    assert_eq!(tagged.instance, IMAGE_ID);
    assert!(tagged.in_use);
    assert_eq!(tagged.estimated_bytes, Some(25));
    assert!(tagged.executable);

    let dangling_id = format!("docker/local/_/danglingLayer/{}", &DANGLING_ID[7..]);
    let dangling = find(&resources, &dangling_id);
    assert_eq!(dangling.kind, ResourceKind::DanglingLayer);
    assert_eq!(dangling.instance, DANGLING_ID);
    assert!(!dangling.in_use);
}

#[test]
fn volumes_report_their_links_and_size() {
    let resources = docker::resources(&usage());
    let unused = find(&resources, "docker/local/_/volume/ns-wp14-clean-vol-unused");
    assert!(!unused.in_use);
    assert_eq!(unused.estimated_bytes, Some(0));
    let used = find(&resources, "docker/local/_/volume/ns-wp14-clean-vol-used");
    assert!(used.in_use);
    assert_eq!(used.estimated_bytes, Some(1_049_000));
    assert_eq!(used.instance, "ns-wp14-clean-vol-used");
}

#[test]
fn only_stopped_containers_are_listed_with_their_logical_id() {
    let resources = docker::resources(&usage());
    let stopped = find(
        &resources,
        "docker/local/ns-wp14-shop/stoppedContainer/ns-wp14-clean-stopped",
    );
    assert_eq!(stopped.kind, ResourceKind::StoppedContainer);
    assert_eq!(stopped.instance, STOPPED_ID);
    assert!(!stopped.in_use);
    assert!(
        !resources
            .iter()
            .any(|resource| resource.name == "ns-wp14-clean-running")
    );
}

#[test]
fn build_cache_records_without_space_are_left_out() {
    let resources = docker::resources(&usage());
    let cache: Vec<&Resource> = resources
        .iter()
        .filter(|resource| resource.kind == ResourceKind::BuildCache)
        .collect();
    assert_eq!(cache.len(), 3);
    assert!(
        !cache
            .iter()
            .any(|resource| resource.instance == "0pzabsv77z1lcwy9kebanfpb1")
    );
    let record = find(
        &resources,
        "docker/local/_/buildCache/r7it7752hrv3q5iewu6cw7sx9",
    );
    assert_eq!(record.estimated_bytes, Some(25));
    assert!(!record.in_use);
    assert!(record.name.starts_with("mount / from exec"));
}

#[test]
fn an_unclear_use_count_is_treated_as_in_use() {
    let usage = json!({
        "Images": [
            {"ID": "sha256:aa", "Repository": "x", "Tag": "1", "Containers": "N/A", "UniqueSize": "1kB"},
            {"ID": "sha256:bb", "Repository": "y", "Tag": "1", "UniqueSize": "1kB"}
        ],
        "Volumes": [{"Name": "v", "Links": "?", "Size": "1kB"}],
        "BuildCache": [{"ID": "c", "InUse": "maybe", "Size": "1kB"}]
    });
    let resources = docker::resources(&usage);
    assert_eq!(resources.len(), 4);
    assert!(resources.iter().all(|resource| resource.in_use));
}

#[test]
fn malformed_rows_are_skipped() {
    let usage = json!({
        "Images": [{"Repository": "x"}, {"ID": ""}, "text"],
        "Volumes": [{"Size": "1kB"}],
        "Containers": [{"State": "exited"}, {"State": "exited", "ID": "a", "Names": ""}],
        "BuildCache": [{"Size": "1kB"}]
    });
    assert!(docker::resources(&usage).is_empty());
    assert!(docker::resources(&json!({})).is_empty());
}

#[test]
fn finished_pods_and_unmounted_claims_are_listed_read_only() {
    let resources = kube::resources(&kube_objects(), "local");
    let ids: BTreeSet<&str> = resources
        .iter()
        .map(|resource| resource.id.as_str())
        .collect();
    assert_eq!(
        ids,
        BTreeSet::from([
            "kubernetes/local/shop/finishedPod/migrate-abc",
            "kubernetes/local/shop/finishedPod/job-failed-x",
            "kubernetes/local/shop/finishedPod/web-evicted",
            "kubernetes/local/shop/unusedClaim/data-old",
            "kubernetes/local/shop/unusedClaim/scratch",
        ])
    );
    assert!(resources.iter().all(|resource| !resource.executable));
    assert!(resources.iter().all(|resource| !resource.in_use));
    assert_eq!(
        find(&resources, "kubernetes/local/shop/unusedClaim/data-old").estimated_bytes,
        Some(20 * (1 << 30))
    );
    assert_eq!(
        find(&resources, "kubernetes/local/shop/unusedClaim/scratch").estimated_bytes,
        Some(500_000_000)
    );
    assert_eq!(
        find(&resources, "kubernetes/local/shop/finishedPod/migrate-abc").estimated_bytes,
        None
    );
}

#[test]
fn the_journal_size_is_read_from_the_disk_usage_line() {
    assert_eq!(parse_disk_usage(JOURNAL_USAGE), Some(4_187_593_114));
    assert_eq!(
        parse_disk_usage("Archived and active journals take up 8.0K in the file system."),
        Some(8_192)
    );
    assert_eq!(
        parse_disk_usage("Archived and active journals take up 512.0M in the file system."),
        Some(536_870_912)
    );
    assert_eq!(
        parse_disk_usage("Archived and active journals take up 0B in the file system."),
        Some(0)
    );
    assert_eq!(parse_disk_usage("No journal files were found."), None);
    assert_eq!(parse_disk_usage("take up lots"), None);
    assert_eq!(parse_disk_usage(""), None);
}

#[test]
fn the_report_orders_unused_resources_by_size_and_totals_every_kind() {
    let report = build(&sources());
    assert!(report.complete);
    let first_in_use = report
        .resources
        .iter()
        .position(|resource| resource.in_use)
        .unwrap();
    assert!(report.resources[..first_in_use].iter().all(|r| !r.in_use));
    assert!(report.resources[first_in_use..].iter().all(|r| r.in_use));

    let sizes: Vec<Option<u64>> = report.resources[..first_in_use]
        .iter()
        .map(|resource| resource.estimated_bytes)
        .collect();
    let mut sorted = sizes.clone();
    sorted.sort_by(|left, right| right.cmp(left));
    assert_eq!(sizes, sorted);

    let summary = |kind| {
        report
            .summary
            .iter()
            .find(|entry| entry.kind == kind)
            .unwrap()
    };
    assert_eq!(summary(ResourceKind::Image).count, 5);
    assert_eq!(summary(ResourceKind::Image).in_use_count, 4);
    assert_eq!(summary(ResourceKind::Image).reclaimable_bytes, 192_000_000);
    assert_eq!(
        summary(ResourceKind::BuildCache).reclaimable_bytes,
        25 + 25 + 69
    );
    assert_eq!(summary(ResourceKind::Volume).count, 4);
    assert_eq!(
        summary(ResourceKind::UnusedClaim).reclaimable_bytes,
        20 * (1 << 30) + 500_000_000
    );
    assert_eq!(summary(ResourceKind::SystemLog).count, 1);
}

#[test]
fn the_system_log_is_listed_but_never_executable() {
    let report = build(&sources());
    let log = find(&report.resources, "system/local/_/systemLog/journald");
    assert_eq!(log.kind, ResourceKind::SystemLog);
    assert_eq!(log.estimated_bytes, Some(4_187_593_114));
    assert!(!log.executable);
    assert_eq!(report.system_log, Access::Available);
}

#[test]
fn engines_that_could_not_be_read_make_the_report_incomplete() {
    for access in [Access::Denied, Access::Unknown] {
        let mut broken = sources();
        broken.docker = Err(access);
        let report = build(&broken);
        assert_eq!(report.engines.docker, access);
        assert!(!report.complete, "{access:?}");
        assert!(
            report
                .resources
                .iter()
                .all(|resource| resource.engine != "docker")
        );
    }
    let mut broken = sources();
    broken.journal_bytes = Err(Access::Unknown);
    assert!(!build(&broken).complete);
    broken.journal_bytes = Err(Access::Unsupported);
    assert!(build(&broken).complete);
    assert_eq!(build(&broken).system_log, Access::Unsupported);
}

#[test]
fn the_list_is_bounded_but_the_summary_covers_every_candidate() {
    let volumes: Vec<Value> = (0..MAX_RESOURCES + 20)
        .map(|index| json!({"Name": format!("vol-{index:04}"), "Links": "0", "Size": "1kB"}))
        .collect();
    let report = build(&Sources {
        docker: Ok(json!({"Volumes": volumes})),
        docker_inspected: Inspected::default(),
        kubernetes: Err(Access::Unavailable),
        journal_bytes: Err(Access::Unsupported),
    });
    assert_eq!(report.resources.len(), MAX_RESOURCES);
    assert!(!report.complete);
    assert_eq!(report.summary[0].count as usize, MAX_RESOURCES + 20);
}

#[test]
fn the_wire_format_names_the_fields_the_ui_needs() {
    let report = build(&sources());
    let wire = serde_json::to_value(&report).unwrap();
    assert_eq!(wire["version"], 2);
    assert_eq!(wire["systemLog"], "available");
    let image = wire["resources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|resource| resource["id"] == "docker/local/_/image/ns-wp14-clean:1")
        .unwrap();
    assert_eq!(image["id"], "docker/local/_/image/ns-wp14-clean:1");
    assert_eq!(image["inUse"], true);
    assert_eq!(image["estimatedBytes"], 25);
    assert_eq!(image["executable"], true);
    let pod = wire["resources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|resource| resource["kind"] == "finishedPod")
        .unwrap();
    assert!(pod.get("estimatedBytes").is_none());
}

#[test]
fn the_provider_runs_on_the_slow_tier_and_delivers_on_change() {
    let provider = CleanupInventory::default();
    assert_eq!(provider.name(), "cleanupInventory");
    assert_eq!(provider.tier(), Tier::Slow);
    assert!(matches!(provider.delivery(), Delivery::OnChange { .. }));
}
