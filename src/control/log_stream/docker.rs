//! The real [`LogOpener`]: follows Docker containers and Compose services with `docker logs`.
//!
//! The target has to be part of the newest workload inventory, and the capability `logRead`, the
//! read-only switch, the age of the inventory and the engine are checked exactly like the
//! `workloadLogs` command does it before anything is opened. Only containers of the local Docker
//! engine are followed. Other engines answer `unsupported`.

use super::{
    super::{
        denial,
        executors::{Gate, workload::MAX_INVENTORY_AGE},
        inventory::WorkloadInventory,
    },
    follow::{Follow, ProcessSource},
    record::MAX_SOURCE_CHARS,
    source::{LogOpener, LogSource, OpenFailure, OpenRequest},
};
use crate::{
    policy::Capability,
    workload_control::{Command, Refusal},
    workloads::{docker_is_local, output, tool},
};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

/// The most containers one stream follows. A Compose service with more replicas is cut here.
pub(super) const MAX_CONTAINERS: usize = 4;

const LONGEST_TARGET: usize = 200;
const LONGEST_LABEL: usize = 160;
const FULL_ID_LENGTH: usize = 64;
const COMPOSE_PROJECT: &str = "com.docker.compose.project";
const COMPOSE_SERVICE: &str = "com.docker.compose.service";

/// Follows the logs of the Docker workloads of this host.
pub(crate) struct DockerLogs {
    gate: Gate,
    inventory: Arc<WorkloadInventory>,
    max_age: Duration,
}

impl DockerLogs {
    /// An opener that resolves targets in `inventory` and authorizes them through `gate`.
    pub(crate) fn new(gate: Gate, inventory: Arc<WorkloadInventory>) -> Self {
        Self {
            gate,
            inventory,
            max_age: MAX_INVENTORY_AGE,
        }
    }

    /// Accepts an inventory up to `max_age` old.
    pub(super) fn with_max_age(mut self, max_age: Duration) -> Self {
        self.max_age = max_age;
        self
    }
}

/// Checks that the target of `request` is part of an inventory no older than `max_age` and that
/// reading its log is allowed, exactly like the `workloadLogs` command. Returns that inventory.
pub(super) fn authorize(
    gate: &Gate,
    inventory: &WorkloadInventory,
    request: &OpenRequest,
    max_age: Duration,
) -> Result<Arc<Vec<Value>>, OpenFailure> {
    if !gate.is_host() {
        return Err(OpenFailure::Unsupported(String::from(
            "This agent runs inside a container and cannot read workload logs",
        )));
    }
    if request.target.len() > LONGEST_TARGET {
        return Err(OpenFailure::Failed(String::from(
            "The workload target is too long",
        )));
    }
    let Some(snapshot) = inventory.latest() else {
        return Err(OpenFailure::Failed(String::from(
            "No workload inventory has been reported yet",
        )));
    };
    let command: Command = serde_json::from_value(
        json!({"id": request.stream_id, "target": request.target, "operation": "logs"}),
    )
    .map_err(|_| OpenFailure::Failed(String::from("The workload target is malformed")))?;
    let authority = gate.authority(snapshot.age, max_age);
    match command.refusal(&snapshot.metrics, &authority) {
        None => Ok(snapshot.metrics),
        Some(Refusal::UnknownTarget) => Err(OpenFailure::SourceGone(String::from(
            "The target is not part of the reported workload inventory",
        ))),
        Some(Refusal::Denied(refusal)) => {
            let code = denial::outcome_for(refusal)
                .failure
                .map(|failure| failure.code().to_owned())
                .unwrap_or_default();
            Err(OpenFailure::Denied(format!(
                "Reading the logs was refused: {code}"
            )))
        }
    }
}

/// Whether the local policy still allows reading logs at all.
pub(super) fn log_read_allowed(gate: &Gate) -> bool {
    gate.authority(Duration::ZERO, MAX_INVENTORY_AGE)
        .authorize(Capability::LogRead, None, None)
        .is_ok()
}

impl LogOpener for DockerLogs {
    fn open(&self, request: &OpenRequest) -> Result<Box<dyn LogSource>, OpenFailure> {
        let metrics = authorize(&self.gate, &self.inventory, request, self.max_age)?;
        let plan = Plan::of(&request.target, &metrics)?;
        let cli = tool("docker").ok_or_else(|| {
            OpenFailure::Unsupported(String::from("The Docker command line is not installed"))
        })?;
        if !docker_is_local(&cli) {
            return Err(OpenFailure::Unsupported(String::from(
                "Only the local Docker engine can be streamed",
            )));
        }
        let containers = plan.containers(&cli)?;
        let follows: Vec<Follow> = containers
            .into_iter()
            .map(|container| Follow {
                program: cli.clone(),
                arguments: follow_arguments(request.tail, &container.id),
                name: container.name,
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

fn follow_arguments(tail: u32, id: &str) -> Vec<String> {
    vec![
        String::from("logs"),
        String::from("--follow"),
        String::from("--tail"),
        tail.to_string(),
        String::from("--timestamps"),
        id.to_owned(),
    ]
}

struct Container {
    id: String,
    name: String,
}

enum Plan {
    Container(String),
    Compose {
        project: String,
        service: Option<String>,
    },
}

impl Plan {
    fn of(target: &str, metrics: &[Value]) -> Result<Self, OpenFailure> {
        let unsupported = || {
            OpenFailure::Unsupported(String::from(
                "Only Docker containers and Compose services can be streamed",
            ))
        };
        let (runtime, id) = target
            .strip_prefix("workload.")
            .and_then(|rest| rest.split_once('.'))
            .ok_or_else(unsupported)?;
        if runtime != "docker" {
            return Err(unsupported());
        }
        let present = format!("{target}.present");
        let marker = metrics
            .iter()
            .find(|metric| metric["key"].as_str() == Some(&present))
            .ok_or_else(|| OpenFailure::SourceGone(String::from("The target vanished")))?;
        match marker["scope"].as_str() {
            None | Some("Workload inventory") => Ok(Self::Container(id.to_owned())),
            Some("Docker Compose project") => Ok(Self::Compose {
                project: label(marker, "composeProject").ok_or_else(unsupported)?,
                service: None,
            }),
            Some("Docker service") => Ok(Self::Compose {
                project: label(marker, "composeProject").ok_or_else(unsupported)?,
                service: Some(label(marker, "composeService").ok_or_else(unsupported)?),
            }),
            Some(_) => Err(unsupported()),
        }
    }

    fn containers(&self, cli: &str) -> Result<Vec<Container>, OpenFailure> {
        match self {
            Self::Container(id) => Ok(vec![inspect(cli, id)?]),
            Self::Compose { project, service } => {
                let project = format!("label={COMPOSE_PROJECT}={project}");
                let mut arguments = vec![
                    "ps",
                    "--quiet",
                    "--no-trunc",
                    "--filter",
                    "status=running",
                    "--filter",
                    &project,
                ];
                let service = service
                    .as_ref()
                    .map(|service| format!("label={COMPOSE_SERVICE}={service}"));
                if let Some(service) = &service {
                    arguments.extend(["--filter", service]);
                }
                let listed = output(cli, &arguments).ok_or_else(|| {
                    OpenFailure::Failed(String::from("The containers could not be listed"))
                })?;
                let ids: Vec<&str> = listed.lines().take(MAX_CONTAINERS).collect();
                if ids.is_empty() {
                    return Err(OpenFailure::SourceGone(String::from(
                        "No container of the service is running",
                    )));
                }
                ids.into_iter().map(|id| inspect(cli, id)).collect()
            }
        }
    }
}

fn label(marker: &Value, key: &str) -> Option<String> {
    marker[key]
        .as_str()
        .filter(|text| {
            !text.is_empty()
                && text.len() <= LONGEST_LABEL
                && text
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
        })
        .map(str::to_owned)
}

fn inspect(cli: &str, prefix: &str) -> Result<Container, OpenFailure> {
    let gone = || OpenFailure::SourceGone(String::from("The container is gone"));
    let described = output(
        cli,
        &[
            "inspect",
            "--type",
            "container",
            "--format",
            "{{.Id}} {{.Name}}",
            prefix,
        ],
    )
    .ok_or_else(gone)?;
    let (id, name) = described.trim().split_once(' ').ok_or_else(gone)?;
    if id.len() != FULL_ID_LENGTH
        || !id.starts_with(prefix)
        || !id.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(gone());
    }
    let name: String = name
        .trim_start_matches('/')
        .chars()
        .take(MAX_SOURCE_CHARS)
        .collect();
    Ok(Container {
        id: id.to_owned(),
        name: if name.is_empty() {
            id[..12].to_owned()
        } else {
            name
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{control::executors::testing, engines::EngineState, policy::Flags};

    const CONTAINER: &str = "workload.docker.0123456789ab";

    fn inventory(scope: Option<&str>) -> Arc<WorkloadInventory> {
        let inventory = Arc::new(WorkloadInventory::new());
        let mut marker = json!({"key": format!("{CONTAINER}.present"), "value": 1});
        if let Some(scope) = scope {
            marker["scope"] = json!(scope);
            marker["composeProject"] = json!("shop");
            marker["composeService"] = json!("web");
        }
        inventory.publish(vec![marker]);
        inventory
    }

    fn request(target: &str) -> OpenRequest {
        OpenRequest {
            stream_id: String::from("00000000-0000-4000-8000-000000000001"),
            target: target.into(),
            tail: 50,
        }
    }

    fn failure(opener: &DockerLogs, target: &str) -> OpenFailure {
        match opener.open(&request(target)) {
            Err(failure) => failure,
            Ok(_) => panic!("the stream should have been refused"),
        }
    }

    fn granted() -> Flags {
        Flags {
            allow_workload_management: true,
            ..Flags::default()
        }
    }

    fn opener(
        flags: Flags,
        host: bool,
        inventory: Arc<WorkloadInventory>,
    ) -> (tempfile::TempDir, DockerLogs) {
        let (dir, gate) = testing::gate(flags, host, EngineState::Available);
        (dir, DockerLogs::new(gate, inventory))
    }

    #[test]
    fn an_agent_in_a_container_cannot_stream() {
        let (_dir, opener) = opener(granted(), false, inventory(None));
        assert!(matches!(
            failure(&opener, CONTAINER),
            OpenFailure::Unsupported(_)
        ));
    }

    #[test]
    fn nothing_is_streamed_before_an_inventory_exists() {
        let (_dir, opener) = opener(granted(), true, Arc::new(WorkloadInventory::new()));
        assert!(matches!(
            failure(&opener, CONTAINER),
            OpenFailure::Failed(_)
        ));
    }

    #[test]
    fn a_target_outside_the_inventory_is_gone() {
        let (_dir, opener) = opener(granted(), true, inventory(None));
        assert!(matches!(
            failure(&opener, "workload.docker.ffffffffffff"),
            OpenFailure::SourceGone(_)
        ));
    }

    #[test]
    fn a_malformed_or_oversized_target_is_refused_before_anything_runs() {
        let (_dir, opener) = opener(granted(), true, inventory(None));
        assert!(matches!(
            failure(&opener, "workload.docker.zz"),
            OpenFailure::SourceGone(_)
        ));
        assert!(matches!(
            failure(&opener, &format!("workload.docker.{}", "a".repeat(400))),
            OpenFailure::Failed(_)
        ));
    }

    #[test]
    fn a_missing_grant_or_read_only_mode_denies_with_the_refusal_reason() {
        let (dir, opener) = opener(Flags::default(), true, inventory(None));
        let denial = failure(&opener, CONTAINER);
        let OpenFailure::Denied(message) = denial else {
            panic!("a denial was expected, got {denial:?}");
        };
        assert!(message.contains("capabilityMissing"), "{message}");
        assert!(!opener.permitted(CONTAINER));

        let config = dir.path().join(crate::config::CONFIG_FILE);
        std::fs::write(
            &config,
            "allow_workload_management = true\nallow_log_read = true\nread_only = true\n",
        )
        .unwrap();
        assert!(
            opener.permitted(CONTAINER),
            "reading logs stays allowed in read-only mode"
        );
        assert!(!matches!(
            failure(&opener, CONTAINER),
            OpenFailure::Denied(_)
        ));
        std::fs::write(
            &config,
            "allow_workload_management = true\nallow_log_read = false\n",
        )
        .unwrap();
        assert!(!opener.permitted(CONTAINER), "logRead itself was revoked");
    }

    #[test]
    fn other_runtimes_and_scopes_are_not_streamed() {
        let marker = |scope: &str| {
            vec![json!({"key": "workload.kubernetes.0123456789ab.present", "scope": scope})]
        };
        assert!(matches!(
            Plan::of(
                "workload.kubernetes.0123456789ab",
                &marker("Workload inventory")
            ),
            Err(OpenFailure::Unsupported(_))
        ));
        let engine =
            vec![json!({"key": format!("{CONTAINER}.present"), "scope": "Docker runtime"})];
        assert!(matches!(
            Plan::of(CONTAINER, &engine),
            Err(OpenFailure::Unsupported(_))
        ));
    }

    #[test]
    fn compose_labels_are_validated_before_they_reach_a_command_line() {
        let marker = json!({"composeProject": "shop", "composeService": "web;rm -rf /"});
        assert_eq!(label(&marker, "composeProject").as_deref(), Some("shop"));
        assert_eq!(label(&marker, "composeService"), None);
        assert_eq!(
            label(&json!({"composeProject": ""}), "composeProject"),
            None
        );
        assert_eq!(
            label(
                &json!({"composeProject": "a".repeat(161)}),
                "composeProject"
            ),
            None
        );
    }

    #[test]
    fn the_follow_command_asks_for_history_and_timestamps_of_one_container() {
        assert_eq!(
            follow_arguments(50, "abc"),
            ["logs", "--follow", "--tail", "50", "--timestamps", "abc"]
        );
    }
}
