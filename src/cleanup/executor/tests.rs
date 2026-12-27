use super::*;

fn selection(kind: ResourceKind, name: &str, instance: &str) -> Selection {
    Selection {
        id: "id".to_owned(),
        kind,
        name: name.to_owned(),
        instance: instance.to_owned(),
    }
}

fn args(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|part| (*part).to_owned()).collect()
}

const IMAGE_ID: &str = "sha256:a0890221e97398d5c5938350e314e0f08177272ab73c598a72684877a63249ae";
const CONTAINER_ID: &str = "f83e48fc4350cb554e0461f7514e2758e49f27e2effa419889ea0f50c63ac09a";

#[test]
fn every_kind_becomes_one_exact_command_without_force() {
    let image = selection(ResourceKind::Image, "ghcr.io/acme/api:v3", IMAGE_ID);
    assert_eq!(
        removal_arguments(&image).unwrap(),
        args(&["image", "rm", "ghcr.io/acme/api:v3"])
    );
    let dangling = selection(ResourceKind::DanglingLayer, "a0890221e973", IMAGE_ID);
    assert_eq!(
        removal_arguments(&dangling).unwrap(),
        args(&["image", "rm", IMAGE_ID])
    );
    let volume = selection(ResourceKind::Volume, "data_vol-1", "data_vol-1");
    assert_eq!(
        removal_arguments(&volume).unwrap(),
        args(&["volume", "rm", "data_vol-1"])
    );
    let container = selection(ResourceKind::StoppedContainer, "web", CONTAINER_ID);
    assert_eq!(
        removal_arguments(&container).unwrap(),
        args(&["container", "rm", CONTAINER_ID])
    );
    let cache = selection(ResourceKind::BuildCache, "x", "r7it7752hrv3q5iewu6cw7sx9");
    assert_eq!(
        removal_arguments(&cache).unwrap(),
        args(&[
            "builder",
            "prune",
            "--force",
            "--filter",
            "id=r7it7752hrv3q5iewu6cw7sx9"
        ])
    );
    for item in [&image, &dangling, &volume, &container] {
        let command = removal_arguments(item).unwrap();
        assert_eq!(command.len(), 3);
        assert!(!command.iter().any(|part| part.starts_with('-')));
    }
}

#[test]
fn targets_that_could_be_read_as_options_or_shell_text_are_rejected() {
    let hostile = [
        "-f",
        "--all",
        "a b",
        "a;rm -rf /",
        "$(id)",
        "a\nb",
        "",
        "../x",
        "`id`",
        &"a".repeat(300),
    ];
    for name in hostile {
        for kind in [ResourceKind::Image, ResourceKind::Volume] {
            let item = selection(kind, name, name);
            assert!(
                matches!(
                    removal_arguments(&item),
                    Err(ExecError::Failed {
                        retryable: false,
                        ..
                    })
                ),
                "{name:?}"
            );
        }
    }
    for instance in ["", "short", "g".repeat(64).as_str(), "sha256:abc", "-1"] {
        for kind in [ResourceKind::DanglingLayer, ResourceKind::StoppedContainer] {
            let item = selection(kind, "x", instance);
            assert!(removal_arguments(&item).is_err(), "{instance:?}");
        }
    }
    for instance in [
        "",
        "short",
        "UPPERCASEUPPERCASEUPPERCASE",
        "a;b;aaaaaaaaaaaaaaaaaaaaaa",
    ] {
        let item = selection(ResourceKind::BuildCache, "x", instance);
        assert!(removal_arguments(&item).is_err(), "{instance:?}");
    }
}

#[test]
fn a_volume_name_cannot_be_an_image_reference() {
    let item = selection(ResourceKind::Volume, "a/b", "a/b");
    assert!(removal_arguments(&item).is_err());
    let item = selection(ResourceKind::Volume, "a:b", "a:b");
    assert!(removal_arguments(&item).is_err());
}

#[test]
fn kubernetes_objects_and_the_system_log_are_not_removed_here() {
    for kind in [
        ResourceKind::UnusedClaim,
        ResourceKind::FinishedPod,
        ResourceKind::SystemLog,
    ] {
        let item = selection(kind, "x", "x");
        assert_eq!(removal_arguments(&item), Err(ExecError::Unsupported));
    }
}

#[test]
fn the_freed_bytes_come_from_the_total_line_of_a_build_cache_prune() {
    let text = "ID\t\t\t\t\t\tRECLAIMABLE\tSIZE\t\tLAST ACCESSED\nr7it7752hrv3q5iewu6cw7sx9               \ttrue \t\t25B       \t29 seconds ago\nTotal:\t25B\n";
    assert_eq!(freed_bytes(text), Some(25));
    assert_eq!(freed_bytes("Total:\t1.5MB"), Some(1_500_000));
    assert_eq!(freed_bytes("Untagged: x\nDeleted: y\n"), None);
    assert_eq!(freed_bytes(""), None);
}

fn listed(kind: ResourceKind, instance: &str) -> Resource {
    Resource {
        id: "id".to_owned(),
        kind,
        engine: "docker",
        name: "name".to_owned(),
        instance: instance.to_owned(),
        estimated_bytes: Some(1),
        in_use: false,
        executable: true,
        facts: None,
    }
}

#[test]
fn the_freed_size_is_only_stated_when_the_removal_was_confirmed() {
    assert_eq!(reclaimed(Some(25), Some(9), Some(true)), Some(25));
    assert_eq!(
        reclaimed(Some(25), None, None),
        Some(25),
        "the total of Docker needs no listing"
    );
    assert_eq!(reclaimed(None, Some(9), Some(true)), Some(9));
    assert_eq!(
        reclaimed(None, Some(9), Some(false)),
        Some(0),
        "an object that is still held freed nothing"
    );
    assert_eq!(reclaimed(None, None, Some(true)), None);
    assert_eq!(
        reclaimed(None, Some(9), None),
        None,
        "an unreadable listing never turns the estimate into a measurement"
    );
}

#[test]
fn an_image_is_the_same_object_under_another_tag_or_as_a_dangling_layer() {
    let item = selection(ResourceKind::Image, "web:1", IMAGE_ID);
    assert!(is_same_object(
        &listed(ResourceKind::Image, IMAGE_ID),
        &item
    ));
    assert!(is_same_object(
        &listed(ResourceKind::DanglingLayer, IMAGE_ID),
        &item
    ));
    assert!(!is_same_object(
        &listed(ResourceKind::Image, "sha256:other"),
        &item
    ));
    assert!(!is_same_object(
        &listed(ResourceKind::StoppedContainer, IMAGE_ID),
        &item
    ));
    let volume = selection(ResourceKind::Volume, "data", "data");
    assert!(is_same_object(
        &listed(ResourceKind::Volume, "data"),
        &volume
    ));
    assert!(!is_same_object(
        &listed(ResourceKind::Image, "data"),
        &volume
    ));
}

#[test]
fn label_inspection_builds_exact_commands_and_detects_keep_label() {
    let image = selection(ResourceKind::Image, "api:latest", IMAGE_ID);
    assert_eq!(
        labels_inspect_arguments(&image).unwrap().unwrap()[..2],
        ["image", "inspect"]
    );
    assert_eq!(
        labels_inspect_arguments(&image).unwrap().unwrap()[4],
        IMAGE_ID
    );
    let volume = selection(ResourceKind::Volume, "pgdata", "pgdata");
    assert_eq!(
        labels_inspect_arguments(&volume).unwrap().unwrap()[..2],
        ["volume", "inspect"]
    );
    assert_eq!(
        labels_inspect_arguments(&volume).unwrap().unwrap()[4],
        "pgdata"
    );
    let container = selection(ResourceKind::StoppedContainer, "web", CONTAINER_ID);
    assert_eq!(
        labels_inspect_arguments(&container).unwrap().unwrap()[..2],
        ["container", "inspect"]
    );
    assert_eq!(
        labels_inspect_arguments(&container).unwrap().unwrap()[4],
        CONTAINER_ID
    );
    let cache = selection(ResourceKind::BuildCache, "x", "r7it7752hrv3q5iewu6cw7sx9");
    assert_eq!(labels_inspect_arguments(&cache).unwrap(), None);

    assert!(labels_keep(r#"{"nodestats.cleanup":"keep"}"#).unwrap());
    assert!(!labels_keep(r#"{"nodestats.cleanup":"remove","other":"keep"}"#).unwrap());
    assert!(!labels_keep("null").unwrap());
    assert!(!labels_keep("").unwrap());
    assert!(labels_keep("{invalid").is_err());
}

mod real_docker {
    use super::*;
    use crate::cleanup::engine::{Request, Status, run};
    use serde_json::Value;
    use std::{
        io::Write,
        process::{Command, Stdio},
        sync::atomic::AtomicBool,
    };

    const DEFAULT_BASE_IMAGE: &str = "node:22.23.2-alpine";
    const BASE_IMAGE_VARIABLE: &str = "NODESTATS_TEST_DOCKER_IMAGE";

    fn base_image() -> String {
        std::env::var(BASE_IMAGE_VARIABLE).unwrap_or_else(|_| DEFAULT_BASE_IMAGE.to_owned())
    }

    struct Lab {
        prefix: String,
        marker: String,
    }

    impl Lab {
        fn new() -> Self {
            Self {
                prefix: format!("ns-wp14-exec-{}", std::process::id()),
                marker: format!("wp14-exec-marker-{}", std::process::id()),
            }
        }

        fn name(&self, suffix: &str) -> String {
            format!("{}-{suffix}", self.prefix)
        }

        fn docker(&self, args: &[&str]) -> bool {
            Command::new("docker")
                .args(args)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        }

        fn exists(&self, args: &[&str]) -> bool {
            self.docker(args)
        }

        fn build(&self, tag: &str, marker: &str) {
            let mut child = Command::new("docker")
                .args([
                    "build",
                    "--quiet",
                    "--label",
                    "nodestats.wp14=executor",
                    "-t",
                    tag,
                    "-",
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let dockerfile = format!("FROM {}\nRUN echo {marker} > /marker\n", base_image());
            child
                .stdin
                .take()
                .unwrap()
                .write_all(dockerfile.as_bytes())
                .unwrap();
            assert!(child.wait().unwrap().success());
        }
    }

    impl Lab {
        fn prune_own_build_cache(&self) {
            let Ok(output) = Command::new("docker")
                .args(["system", "df", "-v", "--format", "json"])
                .output()
            else {
                return;
            };
            let usage: Value = serde_json::from_slice(&output.stdout).unwrap_or_default();
            for record in usage["BuildCache"].as_array().into_iter().flatten() {
                let description = record["Description"].as_str().unwrap_or_default();
                if let (true, Some(id)) =
                    (description.contains(&self.marker), record["ID"].as_str())
                {
                    self.docker(&[
                        "builder",
                        "prune",
                        "--force",
                        "--filter",
                        &format!("id={id}"),
                    ]);
                }
            }
        }
    }

    impl Drop for Lab {
        fn drop(&mut self) {
            let containers = ["stopped"].map(|suffix| self.name(suffix));
            for container in containers {
                self.docker(&["rm", "-f", &container]);
            }
            for suffix in ["unused", "keep", "used", "blob"] {
                self.docker(&["volume", "rm", "-f", &self.name(suffix)]);
            }
            for tag in [
                self.name("img:1"),
                self.name("spare:1"),
                self.name("twin:1"),
                self.name("twin:2"),
            ] {
                self.docker(&["rmi", "-f", &tag]);
            }
            self.prune_own_build_cache();
        }
    }

    fn selected(resources: &[Resource], needle: &str) -> Selection {
        let resource = resources
            .iter()
            .find(|resource| resource.name.contains(needle) || resource.id.contains(needle))
            .unwrap_or_else(|| panic!("the inventory lacks {needle}"));
        Selection::from(resource)
    }

    #[test]
    #[ignore = "creates labeled objects on the local Docker daemon and removes them again"]
    fn the_docker_executor_removes_only_the_selected_unused_objects() {
        let lab = Lab::new();
        let marker = lab.marker.clone();
        let (unused, keep, used, stopped) = (
            lab.name("unused"),
            lab.name("keep"),
            lab.name("used"),
            lab.name("stopped"),
        );
        let (image, spare) = (lab.name("img:1"), lab.name("spare:1"));
        for volume in [&unused, &keep, &used] {
            assert!(lab.docker(&[
                "volume",
                "create",
                "--label",
                "nodestats.wp14=executor",
                volume
            ]));
        }
        lab.build(&image, &marker);
        lab.build(&spare, &format!("{marker}-spare"));
        assert!(lab.docker(&[
            "create",
            "--label",
            "nodestats.wp14=executor",
            "--name",
            &stopped,
            "-v",
            &format!("{used}:/data"),
            &image,
            "true",
        ]));

        let mut executor = DockerExecutor::connect().expect("a reachable Docker daemon");
        let usage = docker::read_usage(&executor.engine).unwrap();
        let resources = docker::resources(&usage);
        let items = vec![
            selected(&resources, &used),
            selected(&resources, &image),
            selected(&resources, &unused),
            selected(&resources, &spare),
            selected(&resources, &stopped),
            selected(&resources, &marker),
        ];
        let cancel = AtomicBool::new(false);

        let dry = run(
            &mut executor,
            &Request {
                items: items.clone(),
                dry_run: true,
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(dry.totals.removed, 0);
        // Dependency order: stopped container first, then images, then volumes, then build cache.
        assert_eq!(dry.results[0].kind, ResourceKind::StoppedContainer);
        assert_eq!(dry.results[0].status, Status::WouldRemove);
        assert_eq!(dry.results[1].status, Status::WouldRemove);
        assert_eq!(dry.results[2].status, Status::WouldRemove);
        assert_eq!(dry.results[3].status, Status::WouldRemove);
        assert_eq!(dry.results[4].status, Status::WouldRemove);
        assert!(lab.exists(&["volume", "inspect", &unused]));
        assert!(lab.exists(&["image", "inspect", &spare]));

        let real = run(
            &mut executor,
            &Request {
                items,
                dry_run: false,
            },
            &cancel,
        )
        .unwrap();
        for (index, expected) in [
            Status::Removed,
            Status::Removed,
            Status::Removed,
            Status::Removed,
            Status::Removed,
        ]
        .into_iter()
        .enumerate()
        {
            assert_eq!(
                real.results[index].status, expected,
                "{:?}",
                real.results[index]
            );
        }
        assert!(matches!(
            real.results[5].status,
            Status::Removed | Status::SkippedMissing | Status::SkippedInUse
        ));

        assert!(!lab.exists(&["volume", "inspect", &unused]));
        assert!(!lab.exists(&["image", "inspect", &spare]));
        assert!(!lab.exists(&["container", "inspect", &stopped]));
        assert!(!lab.exists(&["volume", "inspect", &used]));
        assert!(!lab.exists(&["image", "inspect", &image]));
        assert!(lab.exists(&["volume", "inspect", &keep]));

        let again = run(
            &mut executor,
            &Request {
                items: vec![selected(&resources, &unused)],
                dry_run: false,
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(again.results[0].status, Status::SkippedMissing);
    }

    #[test]
    #[ignore = "creates labeled objects on the local Docker daemon and removes them again"]
    fn a_removal_states_the_size_it_measurably_freed_and_nothing_for_a_tag_that_only_untagged() {
        let lab = Lab::new();
        let (blob, first, second) = (lab.name("blob"), lab.name("twin:1"), lab.name("twin:2"));
        let twin = lab.name("twin:");
        assert!(lab.docker(&[
            "volume",
            "create",
            "--label",
            "nodestats.wp14=executor",
            &blob
        ]));
        assert!(lab.docker(&[
            "run",
            "--rm",
            "--pull",
            "never",
            "-v",
            &format!("{blob}:/data"),
            &base_image(),
            "sh",
            "-c",
            "head -c 5000000 /dev/zero > /data/blob",
        ]));
        lab.build(&first, &format!("{}-twin", lab.marker));
        assert!(lab.docker(&["tag", &first, &second]));

        let mut executor = DockerExecutor::connect().expect("a reachable Docker daemon");
        let usage = docker::read_usage(&executor.engine).unwrap();
        let resources = docker::resources(&usage);
        let (volume, untagged) = (selected(&resources, &blob), selected(&resources, &twin));
        let cancel = AtomicBool::new(false);

        let run_one = |executor: &mut DockerExecutor, item: &Selection| {
            let outcome = run(
                executor,
                &Request {
                    items: vec![item.clone()],
                    dry_run: false,
                },
                &cancel,
            )
            .unwrap();
            outcome.results[0].clone()
        };

        let volume_result = run_one(&mut executor, &volume);
        assert_eq!(volume_result.status, Status::Removed, "{volume_result:?}");
        let freed = volume_result.reclaimed_bytes.expect("a measured size");
        assert!(
            (4_900_000..=5_100_000).contains(&freed),
            "the volume held about 5 MB: {freed}"
        );
        assert!(!lab.exists(&["volume", "inspect", &blob]));

        let untag_result = run_one(&mut executor, &untagged);
        assert_eq!(untag_result.status, Status::Removed, "{untag_result:?}");
        assert_eq!(
            untag_result.reclaimed_bytes,
            Some(0),
            "the other tag still holds the image"
        );
        let remaining = [&first, &second]
            .into_iter()
            .filter(|tag| lab.exists(&["image", "inspect", tag.as_str()]))
            .count();
        assert_eq!(remaining, 1, "exactly one tag is left");

        let usage = docker::read_usage(&executor.engine).unwrap();
        let last_tag = selected(&docker::resources(&usage), &twin);
        let last_result = run_one(&mut executor, &last_tag);
        assert_eq!(last_result.status, Status::Removed, "{last_result:?}");
        assert!(last_result.reclaimed_bytes.is_some(), "{last_result:?}");
        assert!(!lab.exists(&["image", "inspect", &first]));
        assert!(!lab.exists(&["image", "inspect", &second]));
    }

    struct FailingContainerExecutor {
        inner: DockerExecutor,
        container_id: String,
        attempted: Vec<String>,
    }

    impl CleanupExecutor for FailingContainerExecutor {
        fn probe(&mut self, item: &Selection) -> Result<Probe, ExecError> {
            self.inner.probe(item)
        }

        fn remove(&mut self, item: &Selection) -> Result<Option<u64>, ExecError> {
            self.attempted.push(item.id.clone());
            if item.id == self.container_id {
                return Err(ExecError::Failed {
                    message: "forced container removal failure for bundle lab test".to_owned(),
                    retryable: true,
                });
            }
            self.inner.remove(item)
        }
    }

    #[test]
    #[ignore = "creates labeled objects on the local Docker daemon and verifies bundle failure keeps dependents"]
    fn a_bundle_with_a_failing_container_removal_keeps_image_and_volume_as_skipped_in_use() {
        let lab = Lab::new();
        let volume = lab.name("used");
        let image = lab.name("img:1");
        let stopped = lab.name("stopped");
        assert!(lab.docker(&[
            "volume",
            "create",
            "--label",
            "nodestats.wp14=executor",
            &volume,
        ]));
        lab.build(&image, &format!("{}-bundle", lab.marker));
        assert!(lab.docker(&[
            "create",
            "--label",
            "nodestats.wp14=executor",
            "--name",
            &stopped,
            "-v",
            &format!("{volume}:/data"),
            &image,
            "true",
        ]));

        let executor = DockerExecutor::connect().expect("a reachable Docker daemon");
        let usage = docker::read_usage(&executor.engine).unwrap();
        let resources = docker::resources(&usage);
        let vol_sel = selected(&resources, &volume);
        let img_sel = selected(&resources, &image);
        let ctr_sel = selected(&resources, &stopped);
        let cancel = AtomicBool::new(false);

        let mut failing = FailingContainerExecutor {
            inner: executor,
            container_id: ctr_sel.id.clone(),
            attempted: Vec::new(),
        };
        let bundle_request = Request {
            items: vec![vol_sel.clone(), img_sel.clone(), ctr_sel.clone()],
            dry_run: false,
        };
        let failed = run(&mut failing, &bundle_request, &cancel).unwrap();

        assert_eq!(failing.attempted, vec![ctr_sel.id.clone()]);
        assert_eq!(failed.results[0].id, ctr_sel.id);
        assert_eq!(failed.results[0].status, Status::Failed);
        assert_eq!(failed.results[1].id, img_sel.id);
        assert_eq!(failed.results[1].status, Status::SkippedInUse);
        assert_eq!(failed.results[2].id, vol_sel.id);
        assert_eq!(failed.results[2].status, Status::SkippedInUse);

        assert!(lab.exists(&["container", "inspect", &stopped]));
        assert!(lab.exists(&["image", "inspect", &image]));
        assert!(lab.exists(&["volume", "inspect", &volume]));
    }
}
