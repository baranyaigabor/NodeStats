use super::*;
use serde_json::json;

const DOCKER_CONTAINERS: &str = include_str!("../workload_deep/fixtures/docker_inspect.json");
const KUBE_WORKLOADS: &str = include_str!("fixtures/kube_workloads.json");
const NODE_IMAGE_ID: &str =
    "sha256:2fa2d5d6df08a4ae01fc3d50132cc34a0c36a30ea233271de60594454cecdd51";

fn digest(character: char) -> String {
    format!("sha256:{}", character.to_string().repeat(64))
}

fn containers() -> Vec<Value> {
    serde_json::from_str(DOCKER_CONTAINERS).unwrap()
}

fn kube_objects() -> Vec<Value> {
    let list: Value = serde_json::from_str(KUBE_WORKLOADS).unwrap();
    list["items"].as_array().unwrap().clone()
}

fn node_image() -> Value {
    json!({
        "Id": NODE_IMAGE_ID,
        "RepoDigests": [format!("other/thing@{}", digest('0')), format!("node@{}", digest('9'))]
    })
}

fn find<'a>(records: &'a [WorkloadRecord], id: &str) -> &'a WorkloadRecord {
    records
        .iter()
        .find(|record| record.id == id)
        .unwrap_or_else(|| panic!("missing {id}"))
}

fn sources() -> Sources {
    Sources {
        docker: Ok(DockerInventory {
            containers: Listing {
                items: containers(),
                truncated: false,
            },
            images: vec![node_image()],
        }),
        kubernetes: Ok(KubeInventory {
            cluster: "local".to_owned(),
            objects: kube_objects(),
        }),
    }
}

#[test]
fn every_container_lists_its_reference_tag_and_known_digest() {
    let records = docker::records(&containers(), &[node_image()]);
    assert_eq!(records.len(), 5);
    let record = find(&records, "docker/local/_/container/ns-wp14-sleep");
    assert_eq!(record.kind, model::WorkloadKind::Container);
    let image = &record.images[0];
    assert_eq!(image.reference, "node:22.23.2-alpine");
    assert_eq!(image.repository.as_deref(), Some("docker.io/library/node"));
    assert_eq!(image.tag.as_deref(), Some("22.23.2-alpine"));
    assert_eq!(image.digest, None);
    assert_eq!(image.known_digests, vec![digest('9')]);
}

#[test]
fn a_container_whose_image_is_not_inspected_has_no_known_digest() {
    let records = docker::records(&containers(), &[]);
    assert_eq!(records.len(), 5);
    assert!(
        records
            .iter()
            .all(|record| record.images[0].known_digests.is_empty())
    );
}

#[test]
fn the_image_ids_to_inspect_are_unique_and_sorted() {
    assert_eq!(
        docker::image_ids(&containers()),
        vec![NODE_IMAGE_ID.to_owned()]
    );
}

#[test]
fn deployments_collect_the_digests_of_their_pods_through_replica_sets() {
    let records = kube::records(&kube_objects(), "local");
    let web = find(&records, "kubernetes/local/shop/deployment/web");
    assert_eq!(web.kind, model::WorkloadKind::Deployment);
    assert_eq!(web.namespace.as_deref(), Some("shop"));
    let app = web
        .images
        .iter()
        .find(|image| image.container == "app")
        .unwrap();
    assert_eq!(app.reference, "ghcr.io/acme/web:2.4");
    assert_eq!(app.repository.as_deref(), Some("ghcr.io/acme/web"));
    assert_eq!(app.tag.as_deref(), Some("2.4"));
    assert_eq!(app.known_digests, vec![digest('1'), digest('2')]);
    let sidecar = web
        .images
        .iter()
        .find(|image| image.container == "sidecar")
        .unwrap();
    assert_eq!(
        sidecar.repository.as_deref(),
        Some("docker.io/envoyproxy/envoy")
    );
    assert_eq!(sidecar.known_digests, vec![digest('2')]);
}

#[test]
fn a_digest_pinned_reference_has_a_digest_and_no_tag() {
    let records = kube::records(&kube_objects(), "local");
    let api = &find(&records, "kubernetes/local/shop/deployment/api").images[0];
    assert_eq!(api.digest.as_deref(), Some(digest('3').as_str()));
    assert_eq!(api.tag, None);
    assert_eq!(api.known_digests, vec![digest('3')]);
}

#[test]
fn statefulsets_and_daemonsets_are_listed_with_their_own_pods() {
    let records = kube::records(&kube_objects(), "local");
    let database = &find(&records, "kubernetes/local/shop/statefulSet/db").images[0];
    assert_eq!(
        database.repository.as_deref(),
        Some("docker.io/library/postgres")
    );
    assert_eq!(database.known_digests, vec![digest('1')]);
    let agent = &find(&records, "kubernetes/local/kube-system/daemonSet/agent").images[0];
    assert_eq!(
        agent.repository.as_deref(),
        Some("registry.example.com:5000/ops/agent")
    );
    assert_eq!(agent.tag.as_deref(), Some("latest"));
}

#[test]
fn an_image_id_without_a_repository_is_not_a_known_digest() {
    let records = kube::records(&kube_objects(), "local");
    let agent = &find(&records, "kubernetes/local/kube-system/daemonSet/agent").images[0];
    assert!(agent.known_digests.is_empty());
}

#[test]
fn a_controller_without_pods_has_unknown_digests_not_none() {
    let records = kube::records(&kube_objects(), "local");
    let idle = &find(&records, "kubernetes/local/shop/deployment/idle").images[0];
    assert!(idle.known_digests.is_empty());
    let wire = serde_json::to_value(idle).unwrap();
    assert!(wire.get("knownDigests").is_none());
}

#[test]
fn pods_without_a_known_controller_are_ignored() {
    let records = kube::records(&kube_objects(), "local");
    assert_eq!(records.len(), 5);
}

#[test]
fn the_report_is_in_canonical_order_whatever_the_input_order() {
    let forward = build(&sources());
    let mut reversed = sources();
    if let Ok(inventory) = &mut reversed.docker {
        inventory.containers.items.reverse();
    }
    if let Ok(inventory) = &mut reversed.kubernetes {
        inventory.objects.reverse();
    }
    let backward = build(&reversed);
    assert_eq!(forward, backward);
    let ids: Vec<&str> = forward
        .workloads
        .iter()
        .map(|record| record.id.as_str())
        .collect();
    let mut sorted = ids.clone();
    sorted.sort_unstable();
    assert_eq!(ids, sorted);
    assert_eq!(forward.workloads.len(), 10);
    assert!(forward.complete);
}

#[test]
fn an_engine_that_could_not_be_read_makes_the_report_partial() {
    for access in [Access::Denied, Access::Unknown] {
        let mut broken = sources();
        broken.kubernetes = Err(access);
        let report = build(&broken);
        assert!(!report.complete, "{access:?}");
        assert_eq!(report.engines.kubernetes, access);
        assert_eq!(report.workloads.len(), 5);
    }
    let mut absent = sources();
    absent.kubernetes = Err(Access::Unavailable);
    assert!(build(&absent).complete);
}

#[test]
fn a_truncated_container_listing_makes_the_report_partial() {
    let mut cut = sources();
    if let Ok(inventory) = &mut cut.docker {
        inventory.containers.truncated = true;
    }
    assert!(!build(&cut).complete);
}

#[test]
fn the_number_of_workloads_is_bounded() {
    let objects: Vec<Value> = (0..MAX_WORKLOADS + 5)
        .map(|index| {
            json!({
                "kind": "Deployment",
                "metadata": {"name": format!("dep-{index:04}"), "namespace": "bulk"},
                "spec": {"template": {"spec": {"containers": [{"name": "c", "image": "nginx"}]}}}
            })
        })
        .collect();
    let report = build(&Sources {
        docker: Err(Access::Unavailable),
        kubernetes: Ok(KubeInventory {
            cluster: "local".to_owned(),
            objects,
        }),
    });
    assert_eq!(report.workloads.len(), MAX_WORKLOADS);
    assert!(!report.complete);
}

#[test]
fn the_wire_format_is_camel_case() {
    let wire = serde_json::to_value(build(&sources())).unwrap();
    assert_eq!(wire["version"], 1);
    assert_eq!(wire["engines"]["docker"], "available");
    let web = wire["workloads"]
        .as_array()
        .unwrap()
        .iter()
        .find(|record| record["name"] == "web")
        .unwrap();
    assert_eq!(web["kind"], "deployment");
    assert_eq!(
        web["images"][0]["knownDigests"].as_array().unwrap().len(),
        2
    );
}

#[test]
fn the_provider_runs_on_the_slow_tier_and_delivers_on_change() {
    let provider = WorkloadInventory::default();
    assert_eq!(provider.name(), "workloadInventory");
    assert_eq!(provider.tier(), Tier::Slow);
    assert!(matches!(provider.delivery(), Delivery::OnChange { .. }));
}

#[test]
fn a_container_that_only_knows_its_image_id_is_still_listed_without_a_repository() {
    let mut containers = containers();
    containers[0]["Config"]["Image"] = json!(NODE_IMAGE_ID);
    let records = docker::records(&containers, &[node_image()]);
    assert_eq!(records.len(), 5);
    let image = &records[0].images[0];
    assert_eq!(image.reference, NODE_IMAGE_ID);
    assert_eq!(image.repository, None);
    assert_eq!(image.tag, None);
    assert!(image.known_digests.is_empty());
    let serialized = serde_json::to_value(image).unwrap();
    assert!(serialized.get("repository").is_none());
}

#[test]
fn a_kubernetes_container_with_an_unparsable_image_is_still_listed() {
    let mut objects = kube_objects();
    let deployment = objects
        .iter_mut()
        .find(|object| object["kind"] == "Deployment" && object["metadata"]["name"] == "web")
        .unwrap();
    deployment["spec"]["template"]["spec"]["containers"][0]["image"] = json!("not a reference");
    let records = kube::records(&objects, "local");
    let web = find(&records, "kubernetes/local/shop/deployment/web");
    let image = web
        .images
        .iter()
        .find(|image| image.reference == "not a reference")
        .unwrap();
    assert_eq!(image.repository, None);
}
