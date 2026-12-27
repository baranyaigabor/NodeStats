//! Fixture based tests of the facts of section version 2: who holds what, the groups, the inspect
//! results, the bounds, and the golden report.

use super::docker::label;
use super::facts::{
    MAX_GROUPS, MAX_USED_BY, docker_time, is_anonymous, split_reference, whole_seconds,
};
use super::inspect::{ContainerState, ImageState, MAX_INSPECTED, targets};
use super::model::{Facts, ProjectFacts};
use super::*;
use serde_json::json;

const DOCKER_DF: &str = include_str!("fixtures/docker_df.json");
const INSPECT_CONTAINERS: &str = include_str!("fixtures/inspect_containers.jsonl");
const INSPECT_IMAGES: &str = include_str!("fixtures/inspect_images.jsonl");
const KUBE_CLEANUP: &str = include_str!("fixtures/kube_cleanup.json");
const GOLDEN_INVENTORY: &str = include_str!("fixtures/inventory-v2.json");

const ANONYMOUS: &str = "ba8d60a5642bbc591953ecd44e54e371a38f5780579d01c17c1e531ccb0ef406";
const DANGLING: &str = "5b90bc14609fb540187707408544d5b162b6ae8476058d69ee767968803e45c0";
const NGINX_IMAGE_ID: &str =
    "sha256:fed7e452f8e58ec579d2bd62e946a345e892bf0e634b7bd381a7331bcdd82190";
const LOCAL_IMAGE_ID: &str =
    "sha256:1f2c6f1093f135af5a9d507fbf818a221cd50677c7427bb5c35e285cff61b4c0";
const KEEP_IMAGE_ID: &str =
    "sha256:d3c284129a0da330248234c535753a99f6e44084dbde438fee0f13d4e8b43dac";
const WORKER_ID: &str = "bc8f29ec55876dab5e84c3b494bd871fa57d32bc0cf63e316916bac1cc695d6e";
const STOPPED_ID: &str = "f83e48fc4350cb554e0461f7514e2758e49f27e2effa419889ea0f50c63ac09a";
const SCRATCH_ID: &str = "f2e11837e58ae7620d78878080430f78f7abd18de9d79d623100579cf135d412";

const IMAGE_TAGGED: &str = "docker/local/_/image/ns-wp14-clean:1";
const IMAGE_NGINX: &str = "docker/local/_/image/nginx:1.27";
const IMAGE_LOCAL: &str = "docker/local/_/image/cardy-backend:local";
const IMAGE_PRIOR: &str = "docker/local/_/image/cardy-backend:prior-20261130";
const IMAGE_KEEP: &str = "docker/local/_/image/cardy-backend:keep-me";
const NS_RUNNING: &str = "docker/local/_/stoppedContainer/ns-wp14-clean-running";
const NS_STOPPED: &str = "docker/local/ns-wp14-shop/stoppedContainer/ns-wp14-clean-stopped";
const SHOP_WEB: &str = "docker/local/shop/stoppedContainer/shop-web-1";
const SHOP_DB: &str = "docker/local/shop/stoppedContainer/shop-db-1";
const SHOP_WORKER: &str = "docker/local/shop/stoppedContainer/shop-worker-1";
const SCRATCH: &str = "docker/local/_/stoppedContainer/scratch-job";
const VOLUME_USED: &str = "docker/local/_/volume/ns-wp14-clean-vol-used";
const VOLUME_PGDATA: &str = "docker/local/_/volume/shop_pgdata";
const BUILD_RECORD: &str = "docker/local/_/buildCache/r7it7752hrv3q5iewu6cw7sx9";

fn usage() -> Value {
    serde_json::from_str(DOCKER_DF).unwrap()
}

fn inspected() -> Inspected {
    Inspected::from_output(INSPECT_CONTAINERS, INSPECT_IMAGES)
}

fn report_with(docker_inspected: Inspected) -> Report {
    let kube: Value = serde_json::from_str(KUBE_CLEANUP).unwrap();
    build(&Sources {
        docker: Ok(usage()),
        docker_inspected,
        kubernetes: Ok(KubeObjects {
            cluster: "local".to_owned(),
            objects: kube["items"].as_array().unwrap().clone(),
        }),
        journal_bytes: Ok(4_187_593_114),
    })
}

fn resource<'a>(report: &'a Report, id: &str) -> &'a Resource {
    report
        .resources
        .iter()
        .find(|resource| resource.id == id)
        .unwrap_or_else(|| panic!("missing {id}"))
}

fn facts<'a>(report: &'a Report, id: &str) -> &'a Facts {
    resource(report, id)
        .facts
        .as_ref()
        .unwrap_or_else(|| panic!("no facts on {id}"))
}

fn ids(values: &[&str]) -> Option<Vec<String>> {
    Some(values.iter().map(|value| (*value).to_owned()).collect())
}

#[test]
fn docker_times_become_rfc_3339_in_whole_seconds() {
    assert_eq!(
        docker_time("2026-12-14 02:11:50 +0100 CET").as_deref(),
        Some("2026-12-14T02:11:50+01:00")
    );
    assert_eq!(
        docker_time("2026-12-14 01:11:49.990310256 +0000 UTC").as_deref(),
        Some("2026-12-14T01:11:49Z")
    );
    for text in [
        "0001-01-01 00:00:00 +0000 UTC",
        "2026-12-14 02:11:50 CET",
        "2026-13-40 01:00:00 +0000 UTC",
        "yesterday",
        "",
    ] {
        assert_eq!(docker_time(text), None, "{text:?}");
    }
    assert_eq!(
        whole_seconds("2026-12-19T10:00:00.123456789Z").as_deref(),
        Some("2026-12-19T10:00:00Z")
    );
    assert_eq!(whole_seconds("0001-01-01T00:00:00Z"), None);
}

#[test]
fn image_references_split_into_repository_and_tag() {
    let latest = |name: &str| Some((name.to_owned(), Some("latest".to_owned())));
    assert_eq!(split_reference("nginx"), latest("nginx"));
    assert_eq!(
        split_reference("localhost:5000/app"),
        latest("localhost:5000/app")
    );
    assert_eq!(
        split_reference("localhost:5000/app:1.2"),
        Some(("localhost:5000/app".to_owned(), Some("1.2".to_owned())))
    );
    assert_eq!(
        split_reference("app@sha256:abc"),
        Some(("app".to_owned(), None))
    );
    assert_eq!(split_reference("d3c284129a0d"), None);
    assert_eq!(split_reference(&format!("sha256:{ANONYMOUS}")), None);
    assert_eq!(split_reference(""), None);
}

#[test]
fn labels_are_read_by_exact_key_and_anonymous_names_are_64_hex() {
    assert_eq!(label("a=1,b=,c=x=y", "c"), Some("x=y"));
    assert_eq!(label("a=1,b=,c=x=y", "b"), None);
    assert_eq!(label("", "a"), None);
    assert_eq!(
        label(
            "com.docker.compose.projectx=1",
            "com.docker.compose.project"
        ),
        None
    );
    assert!(is_anonymous(ANONYMOUS));
    assert!(!is_anonymous("shop_pgdata"));
    assert!(!is_anonymous(&ANONYMOUS[1..]));
}

#[test]
fn inspect_output_carries_only_the_fields_the_facts_need() {
    let inspected = inspected();
    assert_eq!(
        inspected.container(WORKER_ID),
        Some(&ContainerState {
            restart_policy: "unless-stopped".to_owned(),
            exit_code: Some(1),
            finished_at: Some("2026-12-19T10:00:00Z".to_owned()),
        })
    );
    assert_eq!(
        inspected.container(STOPPED_ID),
        Some(&ContainerState {
            restart_policy: "no".to_owned(),
            exit_code: Some(0),
            finished_at: None,
        })
    );
    assert_eq!(
        inspected.container(SCRATCH_ID),
        Some(&ContainerState {
            restart_policy: "no".to_owned(),
            exit_code: Some(0),
            finished_at: Some("2026-11-27T10:00:00Z".to_owned()),
        })
    );
    assert_eq!(
        inspected.image(NGINX_IMAGE_ID),
        Some(&ImageState {
            pullable: true,
            keep: false,
        })
    );
    assert_eq!(
        inspected.image(LOCAL_IMAGE_ID),
        Some(&ImageState {
            pullable: false,
            keep: false,
        })
    );
    assert_eq!(
        inspected.image(KEEP_IMAGE_ID),
        Some(&ImageState {
            pullable: false,
            keep: true,
        })
    );
    assert_eq!(inspected.container(SHOP_WEB), None);
}

#[test]
fn inspection_is_bounded_and_asks_for_unused_images_first() {
    let mut containers: Vec<Value> = (0..MAX_INSPECTED + 10)
        .map(|index| {
            json!({"ID": format!("{index:064x}"), "State": "exited", "Names": format!("c{index}")})
        })
        .collect();
    containers.push(json!({"ID": format!("{:064x}", 99_999), "State": "running", "Names": "up"}));
    let images: Vec<Value> = (0..MAX_INSPECTED + 20)
        .map(|index| {
            let holders = if index < MAX_INSPECTED + 10 { "1" } else { "0" };
            json!({"ID": format!("sha256:{index:064x}"), "Containers": holders, "Repository": "<none>", "Tag": "<none>"})
        })
        .collect();
    let (stopped, found) = targets(&json!({"Containers": containers, "Images": images}));
    assert_eq!(stopped.len(), MAX_INSPECTED);
    assert!(!stopped.contains(&format!("{:064x}", 99_999)));
    assert_eq!(found.len(), MAX_INSPECTED);
    let unused: Vec<String> = (MAX_INSPECTED + 10..MAX_INSPECTED + 20)
        .map(|index| format!("sha256:{index:064x}"))
        .collect();
    assert_eq!(&found[..10], &unused[..]);
}

#[test]
fn images_carry_their_holders_and_whether_they_can_be_pulled() {
    let report = report_with(inspected());

    let tagged = facts(&report, IMAGE_TAGGED);
    assert_eq!(tagged.repository.as_deref(), Some("ns-wp14-clean"));
    assert_eq!(tagged.tag.as_deref(), Some("1"));
    assert_eq!(
        tagged.created_at.as_deref(),
        Some("2026-12-14T02:11:50+01:00")
    );
    assert_eq!(tagged.used_by, ids(&[NS_RUNNING, NS_STOPPED]));
    assert_eq!(tagged.used_by_running, Some(1));
    assert_eq!(tagged.pullable, None, "no registry digest is known");

    let nginx = facts(&report, IMAGE_NGINX);
    assert_eq!(nginx.pullable, Some(true));
    assert_eq!(nginx.used_by, ids(&[]));
    assert_eq!(nginx.used_by_running, Some(0));

    let local = facts(&report, IMAGE_LOCAL);
    assert_eq!(local.pullable, Some(false));
    assert_eq!(local.used_by, ids(&[SHOP_WEB]));
    assert_eq!(local.used_by_running, Some(1));
    assert_eq!(local.keep, None);

    let prior = facts(&report, IMAGE_PRIOR);
    assert_eq!(prior.used_by, ids(&[SHOP_WORKER]));
    assert_eq!(prior.used_by_running, Some(0));

    let kept = facts(&report, IMAGE_KEEP);
    assert_eq!(kept.keep, Some(true));
    assert_eq!(kept.used_by, ids(&[SCRATCH]));

    let dangling = facts(&report, &format!("docker/local/_/danglingLayer/{DANGLING}"));
    assert_eq!(dangling.repository, None);
    assert_eq!(dangling.tag, None);
    assert_eq!(dangling.used_by, ids(&[]));
}

#[test]
fn stopped_containers_carry_their_compose_service_image_and_exit() {
    let report = report_with(inspected());

    let worker = facts(&report, SHOP_WORKER);
    assert_eq!(worker.compose_project.as_deref(), Some("shop"));
    assert_eq!(worker.compose_service.as_deref(), Some("worker"));
    assert_eq!(
        worker.image.as_deref(),
        Some("cardy-backend:prior-20261130")
    );
    assert_eq!(worker.repository.as_deref(), Some("cardy-backend"));
    assert_eq!(worker.tag.as_deref(), Some("prior-20261130"));
    assert_eq!(worker.restart_policy.as_deref(), Some("unless-stopped"));
    assert_eq!(worker.exit_code, Some(1));
    assert_eq!(worker.finished_at.as_deref(), Some("2026-12-19T10:00:00Z"));
    assert_eq!(worker.writable_bytes, Some(1_200_000));
    assert_eq!(worker.keep, None);

    let scratch = facts(&report, SCRATCH);
    assert_eq!(scratch.keep, Some(true));
    assert_eq!(scratch.compose_project, None);
    assert_eq!(scratch.restart_policy.as_deref(), Some("no"));
    assert_eq!(scratch.finished_at.as_deref(), Some("2026-11-27T10:00:00Z"));

    let stopped = facts(&report, NS_STOPPED);
    assert_eq!(stopped.compose_project.as_deref(), Some("ns-wp14-shop"));
    assert_eq!(stopped.restart_policy.as_deref(), Some("no"));
    assert_eq!(stopped.exit_code, Some(0));
    assert_eq!(stopped.finished_at, None, "Docker's zero time is no time");
    assert_eq!(stopped.writable_bytes, Some(0));
}

#[test]
fn volumes_say_who_mounts_them_and_whether_the_name_is_anonymous() {
    let report = report_with(inspected());

    let pgdata = facts(&report, VOLUME_PGDATA);
    assert_eq!(pgdata.compose_project.as_deref(), Some("shop"));
    assert_eq!(pgdata.driver.as_deref(), Some("local"));
    assert_eq!(pgdata.anonymous, Some(false));
    assert_eq!(pgdata.used_by, ids(&[SHOP_DB]));
    assert_eq!(pgdata.used_by_running, Some(1));

    let used = facts(&report, VOLUME_USED);
    assert_eq!(used.used_by, ids(&[NS_STOPPED]));
    assert_eq!(used.used_by_running, Some(0));

    let anonymous = facts(&report, &format!("docker/local/_/volume/{ANONYMOUS}"));
    assert_eq!(anonymous.anonymous, Some(true));
    assert_eq!(anonymous.used_by, ids(&[]));
    assert_eq!(anonymous.compose_project, None);
}

#[test]
fn build_cache_records_carry_their_use() {
    let report = report_with(inspected());
    let record = facts(&report, BUILD_RECORD);
    assert_eq!(record.created_at.as_deref(), Some("2026-12-14T01:11:49Z"));
    assert_eq!(record.last_used_at.as_deref(), Some("2026-12-14T01:11:50Z"));
    assert_eq!(record.usage_count, Some(1));
    assert_eq!(record.used_by, None);
}

#[test]
fn no_other_label_path_or_secret_reaches_the_report() {
    let wire = serde_json::to_string(&report_with(inspected())).unwrap();
    for secret in [
        "hunter2",
        "com.example",
        "desktop.docker.io",
        "nodestats.wp14",
        "nodestats.cleanup",
        "com.docker.compose.volume",
        "/host_mnt",
        "secret/path",
    ] {
        assert!(!wire.contains(secret), "{secret} reached the report");
    }
}

#[test]
fn a_failed_inspect_drops_only_its_facts_and_keeps_every_candidate() {
    let with = report_with(inspected());
    let without = report_with(Inspected::default());

    for plain in docker::resources(&usage()) {
        let (kept, bare) = (resource(&with, &plain.id), resource(&without, &plain.id));
        assert_eq!(kept.instance, plain.instance, "{}", plain.id);
        assert_eq!(bare.instance, plain.instance, "{}", plain.id);
        assert_eq!(kept.in_use, plain.in_use, "{}", plain.id);
        assert_eq!(bare.in_use, plain.in_use, "{}", plain.id);
        assert_eq!(kept.executable, plain.executable, "{}", plain.id);
        assert_eq!(bare.executable, plain.executable, "{}", plain.id);
        assert_eq!(kept.estimated_bytes, plain.estimated_bytes, "{}", plain.id);
        assert_eq!(bare.estimated_bytes, plain.estimated_bytes, "{}", plain.id);
    }
    assert_eq!(with.resources.len(), without.resources.len());

    let worker = facts(&without, SHOP_WORKER);
    assert_eq!(worker.restart_policy, None);
    assert_eq!(worker.exit_code, None);
    assert_eq!(worker.finished_at, None);
    assert_eq!(worker.writable_bytes, Some(1_200_000));
    assert_eq!(worker.compose_project.as_deref(), Some("shop"));

    assert_eq!(facts(&without, IMAGE_KEEP).keep, None);
    assert_eq!(facts(&without, IMAGE_LOCAL).pullable, None);
    assert_eq!(facts(&with, IMAGE_LOCAL).pullable, Some(false));
    assert_eq!(
        facts(&without, IMAGE_NGINX).pullable,
        Some(true),
        "the registry digest of the listing itself still answers"
    );
}

#[test]
fn used_by_lists_at_most_eight_holders_in_order() {
    let containers: Vec<Value> = (0..10)
        .map(|index| {
            json!({"Names": format!("c{index:02}"), "State": "running", "Labels": "", "Mounts": "shared", "Image": "app:1"})
        })
        .collect();
    let report = build(&Sources {
        docker: Ok(json!({
            "Containers": containers,
            "Volumes": [{"Name": "shared", "Links": "10", "Size": "1kB"}],
        })),
        docker_inspected: Inspected::default(),
        kubernetes: Err(Access::Unavailable),
        journal_bytes: Err(Access::Unsupported),
    });
    let shared = facts(&report, "docker/local/_/volume/shared");
    let used_by = shared.used_by.as_ref().unwrap();
    assert_eq!(used_by.len(), MAX_USED_BY);
    assert_eq!(MAX_USED_BY, 8);
    assert_eq!(used_by[0], "docker/local/_/stoppedContainer/c00");
    assert_eq!(shared.used_by_running, Some(10));
}

#[test]
fn projects_and_repositories_are_grouped_busiest_first() {
    let report = report_with(inspected());

    let projects = report.projects.as_ref().unwrap();
    assert_eq!(
        projects,
        &vec![
            ProjectFacts {
                name: "shop".to_owned(),
                running: 2,
                stopped: 1,
            },
            ProjectFacts {
                name: "ns-wp14-shop".to_owned(),
                running: 0,
                stopped: 1,
            },
        ]
    );

    let repositories = report.repositories.as_ref().unwrap();
    let names: Vec<&str> = repositories
        .iter()
        .map(|repository| repository.name.as_str())
        .collect();
    assert_eq!(names, ["cardy-backend", "ns-wp14-clean", "nginx"]);
    assert_eq!(repositories[0].running_tags, ["local".to_owned()]);
    assert_eq!(repositories[0].newest_tag.as_deref(), Some("local"));
    assert_eq!(repositories[1].running_tags, ["1".to_owned()]);
    assert_eq!(repositories[1].newest_tag.as_deref(), Some("1"));
    assert!(repositories[2].running_tags.is_empty());
    assert_eq!(repositories[2].newest_tag.as_deref(), Some("1.27"));
}

#[test]
fn projects_and_repositories_are_bounded() {
    let mut containers: Vec<Value> = (0..MAX_GROUPS + 50)
        .map(|index| {
            json!({
                "ID": format!("{index:064x}"),
                "Names": format!("s{index:03}"),
                "State": "exited",
                "Labels": format!("com.docker.compose.project=p{index:03}"),
                "Size": "0B",
            })
        })
        .collect();
    containers.extend((0..40).map(|index| {
        json!({"Names": format!("r{index:02}"), "State": "running", "Image": format!("app:t{index:02}")})
    }));
    let images: Vec<Value> = (0..40)
        .map(|index| {
            json!({
                "ID": format!("sha256:{:064x}", index + 1000),
                "Repository": "app",
                "Tag": format!("t{index:02}"),
                "Containers": "1",
                "CreatedAt": "2026-12-01 10:00:00 +0000 UTC",
                "UniqueSize": "1kB",
            })
        })
        .collect();
    let report = build(&Sources {
        docker: Ok(json!({"Containers": containers, "Images": images})),
        docker_inspected: Inspected::default(),
        kubernetes: Err(Access::Unavailable),
        journal_bytes: Err(Access::Unsupported),
    });

    let projects = report.projects.as_ref().unwrap();
    assert_eq!(projects.len(), MAX_GROUPS);
    assert_eq!(projects[0].name, "p000");

    let repositories = report.repositories.as_ref().unwrap();
    assert_eq!(repositories.len(), 1);
    assert_eq!(repositories[0].running_tags.len(), 32);
    assert_eq!(repositories[0].running_tags[0], "t00");
    assert_eq!(repositories[0].newest_tag.as_deref(), Some("t39"));
}

#[test]
fn without_docker_there_are_no_projects_or_repositories_on_the_wire() {
    let report = build(&Sources {
        docker: Err(Access::Unavailable),
        docker_inspected: Inspected::default(),
        kubernetes: Err(Access::Unavailable),
        journal_bytes: Err(Access::Unsupported),
    });
    let wire = serde_json::to_value(&report).unwrap();
    assert!(wire.get("projects").is_none());
    assert!(wire.get("repositories").is_none());
}

#[test]
fn a_container_created_from_a_digest_holds_the_image_with_that_digest() {
    let digest = "sha256:996aabedb632ac0d6b7fcd5e52cbd0b89022349a49dd94ced33e74f911e9cda5";
    let report = build(&Sources {
        docker: Ok(json!({
            "Containers": [{
                "Names": "web",
                "State": "running",
                "Labels": "",
                "Image": format!("nginx@{digest}"),
                "Mounts": "",
            }],
            "Images": [{
                "ID": "sha256:fed7e452f8e58ec579d2bd62e946a345e892bf0e634b7bd381a7331bcdd82190",
                "Repository": "nginx",
                "Tag": "1.27",
                "Digest": digest,
                "Containers": "1",
                "UniqueSize": "1kB",
            }],
        })),
        docker_inspected: Inspected::default(),
        kubernetes: Err(Access::Unavailable),
        journal_bytes: Err(Access::Unsupported),
    });
    let image = facts(&report, IMAGE_NGINX);
    assert_eq!(image.used_by, ids(&["docker/local/_/stoppedContainer/web"]));
    assert_eq!(image.used_by_running, Some(1));
    assert_eq!(image.pullable, Some(true));
}

#[test]
fn the_golden_inventory_is_the_version_2_report() {
    let report = report_with(inspected());
    assert_eq!(report.version, 2);
    assert_eq!(
        serde_json::to_value(&report).unwrap(),
        serde_json::from_str::<Value>(GOLDEN_INVENTORY).unwrap(),
        "the fixture is out of date: run `cargo test write_golden_inventory -- --ignored`"
    );
}

/// Writes `fixtures/inventory-v2.json` from the fixtures. Run it on purpose only:
/// `cargo test write_golden_inventory -- --ignored`.
#[test]
#[ignore = "writes the golden fixture"]
fn write_golden_inventory() {
    let report = report_with(inspected());
    let mut text = serde_json::to_string_pretty(&report).unwrap();
    text.push('\n');
    std::fs::write(
        concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/src/cleanup/fixtures/inventory-v2.json"
        ),
        text,
    )
    .unwrap();
}
