//! Follows the containers of one pod of the local Kubernetes cluster with `kubectl logs`.
//!
//! The pod has to be part of the newest workload inventory and pass the same checks as the
//! `workloadLogs` command. Its namespace, name and containers are read from the cluster again and
//! validated before they reach a command line. Only a cluster on this computer is read.

use super::{
    super::{executors::Gate, inventory::WorkloadInventory},
    docker::{MAX_CONTAINERS, authorize, log_read_allowed},
    follow::{Follow, ProcessSource},
    record::MAX_SOURCE_CHARS,
    source::{LogOpener, LogSource, OpenFailure, OpenRequest},
};
use crate::{
    workload_control::{locate_kube_object, valid_kube_name},
    workloads::{KUBE_POD_IDS, local_kube_server, output, tool},
};
use serde_json::Value;
use std::{sync::Arc, time::Duration};

/// Follows the logs of the pods of this host.
pub(super) struct KubeLogs {
    gate: Gate,
    inventory: Arc<WorkloadInventory>,
    max_age: Duration,
    command_line: fn() -> Option<String>,
}

impl KubeLogs {
    pub(super) fn new(gate: Gate, inventory: Arc<WorkloadInventory>, max_age: Duration) -> Self {
        Self {
            gate,
            inventory,
            max_age,
            command_line: || tool("kubectl"),
        }
    }

    /// The id of the pod `target` names, when the inventory says it is a single pod.
    fn pod_id<'a>(target: &'a str, metrics: &[Value]) -> Result<&'a str, OpenFailure> {
        let unsupported = || {
            OpenFailure::Unsupported(String::from(
                "Only single pods of a Kubernetes cluster can be streamed",
            ))
        };
        let id = target
            .strip_prefix("workload.kubernetes.")
            .ok_or_else(unsupported)?;
        let present = format!("{target}.present");
        let marker = metrics
            .iter()
            .find(|metric| metric["key"].as_str() == Some(&present))
            .ok_or_else(|| OpenFailure::SourceGone(String::from("The target vanished")))?;
        match marker["scope"].as_str() {
            None | Some("Workload inventory") => Ok(id),
            Some(_) => Err(unsupported()),
        }
    }
}

impl LogOpener for KubeLogs {
    fn open(&self, request: &OpenRequest) -> Result<Box<dyn LogSource>, OpenFailure> {
        let metrics = authorize(&self.gate, &self.inventory, request, self.max_age)?;
        let id = Self::pod_id(&request.target, &metrics)?;
        let cli = (self.command_line)().ok_or_else(|| {
            OpenFailure::Unsupported(String::from("The Kubernetes command line is not installed"))
        })?;
        let server = local_kube_server(&cli).ok_or_else(|| {
            OpenFailure::Unsupported(String::from(
                "Only a Kubernetes cluster on this computer can be streamed",
            ))
        })?;
        let gone = || OpenFailure::SourceGone(String::from("The pod is gone"));
        let (uid, namespace, name) =
            locate_kube_object(&cli, &server, "pods", KUBE_POD_IDS, id).ok_or_else(gone)?;
        let resource = format!("pod/{name}");
        let described = output(
            &cli,
            &[
                "--server",
                &server,
                "--request-timeout=5s",
                "--namespace",
                &namespace,
                "get",
                &resource,
                "-o",
                "json",
            ],
        )
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .ok_or_else(gone)?;
        let containers = containers_of(&described, &uid).ok_or_else(gone)?;
        let single = containers.len() == 1;
        let follows: Vec<Follow> = containers
            .into_iter()
            .map(|container| Follow {
                program: cli.clone(),
                arguments: follow_arguments(&server, &namespace, &name, &container, request.tail),
                name: if single { name.clone() } else { container }
                    .chars()
                    .take(MAX_SOURCE_CHARS)
                    .collect(),
            })
            .collect();
        ProcessSource::spawn(&follows)
            .map(|source| Box::new(source) as Box<dyn LogSource>)
            .map_err(|_| OpenFailure::Failed(String::from("The log command could not be started")))
    }

    fn permitted(&self, _target: &str) -> bool {
        log_read_allowed(&self.gate)
    }
}

/// The containers of the described pod, when it still is the pod with `uid`. At most
/// [`MAX_CONTAINERS`].
fn containers_of(pod: &Value, uid: &str) -> Option<Vec<String>> {
    if pod["metadata"]["uid"].as_str() != Some(uid) {
        return None;
    }
    let names: Vec<String> = pod["spec"]["containers"]
        .as_array()?
        .iter()
        .filter_map(|container| container["name"].as_str())
        .filter(|name| valid_kube_name(name))
        .take(MAX_CONTAINERS)
        .map(str::to_owned)
        .collect();
    (!names.is_empty()).then_some(names)
}

/// No `--request-timeout`: it would end the follow after that time.
fn follow_arguments(
    server: &str,
    namespace: &str,
    pod: &str,
    container: &str,
    tail: u32,
) -> Vec<String> {
    vec![
        String::from("--server"),
        server.to_owned(),
        String::from("--namespace"),
        namespace.to_owned(),
        String::from("logs"),
        format!("pod/{pod}"),
        format!("--container={container}"),
        String::from("--follow"),
        format!("--tail={tail}"),
        String::from("--timestamps"),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{control::executors::testing, engines::EngineState, policy::Flags};
    use serde_json::json;

    const POD: &str = "workload.kubernetes.0123456789ab";

    fn inventory(scope: &str) -> Arc<WorkloadInventory> {
        let inventory = Arc::new(WorkloadInventory::new());
        inventory.publish(vec![
            json!({"key": format!("{POD}.present"), "value": 1, "scope": scope}),
        ]);
        inventory
    }

    fn request(target: &str) -> OpenRequest {
        OpenRequest {
            stream_id: String::from("00000000-0000-4000-8000-000000000001"),
            target: target.into(),
            tail: 50,
        }
    }

    fn opener(
        flags: Flags,
        inventory: Arc<WorkloadInventory>,
        command_line: fn() -> Option<String>,
    ) -> (tempfile::TempDir, KubeLogs) {
        let (dir, gate) = testing::gate(flags, true, EngineState::Available);
        let mut opener = KubeLogs::new(gate, inventory, Duration::from_secs(60));
        opener.command_line = command_line;
        (dir, opener)
    }

    fn granted() -> Flags {
        Flags {
            allow_workload_management: true,
            ..Flags::default()
        }
    }

    fn failure(opener: &KubeLogs, target: &str) -> OpenFailure {
        match opener.open(&request(target)) {
            Err(failure) => failure,
            Ok(_) => panic!("the stream should have been refused"),
        }
    }

    /// A command line that must never be asked for, because the request is refused before it.
    fn untouched() -> Option<String> {
        panic!("the cluster was asked")
    }

    #[test]
    fn a_denied_unknown_or_group_target_never_reaches_the_cluster() {
        let (_dir, denied) = opener(Flags::default(), inventory("Workload inventory"), untouched);
        assert!(matches!(failure(&denied, POD), OpenFailure::Denied(_)));
        let (_dir, allowed) = opener(granted(), inventory("Workload inventory"), untouched);
        assert!(matches!(
            failure(&allowed, "workload.kubernetes.ffffffffffff"),
            OpenFailure::SourceGone(_)
        ));
        assert!(matches!(
            failure(&allowed, "workload.kubernetes.--all-namespaces"),
            OpenFailure::SourceGone(_)
        ));
        let (_dir, group) = opener(granted(), inventory("Kubernetes deployment"), untouched);
        assert!(matches!(failure(&group, POD), OpenFailure::Unsupported(_)));
    }

    #[test]
    fn a_missing_command_line_is_unsupported() {
        let (_dir, opener) = opener(granted(), inventory("Workload inventory"), || None);
        assert!(matches!(failure(&opener, POD), OpenFailure::Unsupported(_)));
    }

    #[test]
    fn only_valid_containers_of_the_same_pod_are_followed() {
        let pod = json!({
            "metadata": {"uid": "u-1"},
            "spec": {"containers": [
                {"name": "web"}, {"name": "--all-namespaces"}, {"name": "A B"},
                {"name": "two"}, {"name": "three"}, {"name": "four"}, {"name": "five"},
            ]},
        });
        assert_eq!(
            containers_of(&pod, "u-1").unwrap(),
            ["web", "two", "three", "four"]
        );
        assert_eq!(containers_of(&pod, "u-2"), None);
        assert_eq!(
            containers_of(&json!({"metadata": {"uid": "u-1"}}), "u-1"),
            None
        );
    }

    #[test]
    fn the_follow_command_pins_the_cluster_and_one_container() {
        assert_eq!(
            follow_arguments("https://127.0.0.1:6443", "shop", "web-1", "app", 20),
            [
                "--server",
                "https://127.0.0.1:6443",
                "--namespace",
                "shop",
                "logs",
                "pod/web-1",
                "--container=app",
                "--follow",
                "--tail=20",
                "--timestamps",
            ]
        );
    }

    /// A stand-in for `kubectl` with a cluster of one pod, so the whole path runs without one.
    #[cfg(unix)]
    mod cluster {
        use super::*;
        use crate::control::log_stream::source::Pulled;
        use std::{io::Write, os::unix::fs::PermissionsExt, sync::OnceLock, thread, time::Instant};

        const SCRIPT: &str = r#"#!/bin/sh
case "$*" in
  "config view"*) printf 'https://127.0.0.1:6443' ;;
  *"get nodes"*) echo node/edge-1 ;;
  *"get pods -A"*) printf '01234567-89ab\tshop\tweb-1\n' ;;
  *"get pod/web-1"*) echo '{"metadata":{"uid":"01234567-89ab"},"spec":{"containers":[{"name":"app"}]}}' ;;
  *"logs pod/web-1 --container=app --follow"*) echo "2026-01-01T00:00:00Z $$"; exec sleep 60 ;;
  *) exit 1 ;;
esac
"#;

        static DIRECTORY: OnceLock<tempfile::TempDir> = OnceLock::new();

        fn fake_kubectl() -> Option<String> {
            let directory = DIRECTORY.get_or_init(|| {
                let directory = tempfile::tempdir().unwrap();
                let path = directory.path().join("kubectl");
                let mut file = std::fs::File::create(&path).unwrap();
                file.write_all(SCRIPT.as_bytes()).unwrap();
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
                directory
            });
            directory.path().join("kubectl").to_str().map(str::to_owned)
        }

        #[test]
        fn a_pod_is_followed_until_the_source_is_dropped() {
            let (_dir, opener) = opener(granted(), inventory("Workload inventory"), fake_kubectl);
            let mut source = opener.open(&request(POD)).unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            let line = loop {
                let Pulled { lines, .. } = source.pull(10);
                if let Some(line) = lines.into_iter().next() {
                    break line;
                }
                assert!(Instant::now() < deadline, "kubectl never printed");
                thread::sleep(Duration::from_millis(10));
            };
            assert_eq!(line.source, "web-1");
            let pid: i32 = line.text.parse().unwrap();
            // Asks the kernel, so it also works where there is no `kill` program.
            let alive = || unsafe { libc::kill(pid, 0) } == 0;
            assert!(alive());
            drop(source);
            assert!(!alive(), "kubectl outlived its stream");
        }
    }
}
