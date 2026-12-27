use crate::{
    engines::EngineKind,
    platform::probe_runtime,
    policy::{Authority, Capability, Denial},
    workloads::{
        KUBE_DEPLOYMENT_INVENTORY, KUBE_POD_IDS, docker_is_local, docker_runtime_id,
        kube_cluster_id, local_kube_server, output, restartable_pod, tool,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    io::Write,
    time::{Duration, Instant},
};
use time::OffsetDateTime;

mod engine;
pub(crate) use engine::Engine;

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Operation {
    Start,
    Stop,
    Restart,
    Logs,
}

impl Operation {
    fn verb(self) -> Option<&'static str> {
        match self {
            Self::Start => Some("start"),
            Self::Stop => Some("stop"),
            Self::Restart => Some("restart"),
            Self::Logs => None,
        }
    }
}

/// A workload operation requested by the server or the local desktop app.
///
/// `expiresAt` is optional so commands from older servers keep working. A command past its
/// expiry is refused.
#[derive(Deserialize)]
pub struct Command {
    id: String,
    target: String,
    operation: Operation,
    #[serde(default, rename = "expiresAt", with = "time::serde::rfc3339::option")]
    expires_at: Option<OffsetDateTime>,
}

#[derive(Serialize)]
pub struct Result {
    id: String,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    logs: Option<String>,
}

impl Result {
    /// The outcome in the vocabulary of the ingest protocol: `done`, `failed` or `unavailable`.
    pub(crate) fn status(&self) -> &'static str {
        self.status
    }

    /// The log excerpt of a log read, when there is one.
    pub(crate) fn into_logs(self) -> Option<String> {
        self.logs
    }
}

/// Why a workload command cannot run right now.
pub(crate) enum Refusal {
    /// The target is not part of the reported inventory or is not a valid workload target.
    UnknownTarget,
    /// The policy, the freshness of the state or the engine refuses the operation.
    Denied(Denial),
}

/// What a command resolved to in the reported inventory.
struct Resolved<'a> {
    marker: &'a Value,
    control: bool,
    scope: Option<&'a str>,
    runtime: &'a str,
    id: &'a str,
    capability: Capability,
    engine: EngineKind,
}

/// The capability and engine an operation on a workload runtime needs.
fn requirement(runtime: &str, operation: Operation) -> Option<(Capability, EngineKind)> {
    match (runtime, operation) {
        ("docker", Operation::Logs) => Some((Capability::LogRead, EngineKind::Docker)),
        ("docker", _) => Some((Capability::DockerControl, EngineKind::Docker)),
        ("kubernetes", Operation::Logs) => Some((Capability::LogRead, EngineKind::Kubernetes)),
        ("kubernetes", _) => Some((Capability::KubernetesControl, EngineKind::Kubernetes)),
        _ => None,
    }
}

impl Command {
    pub fn unavailable(self) -> Result {
        Result {
            id: self.id,
            status: "unavailable",
            logs: None,
        }
    }

    /// The identifier the server gave the command.
    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    /// Finds the target in the reported inventory and the capability and engine its operation needs.
    fn resolve<'a>(&'a self, metrics: &'a [Value]) -> Option<Resolved<'a>> {
        let present = format!("{}.present", self.target);
        let marker = metrics
            .iter()
            .find(|metric| metric["key"].as_str() == Some(&present))?;
        let control_key = format!("{}.control", self.target);
        let control = metrics.iter().any(|metric| {
            metric["key"].as_str() == Some(&control_key) && metric["value"].as_f64() == Some(1.)
        });
        let (runtime, id) = self.target.strip_prefix("workload.")?.split_once('.')?;
        if !(12..=64).contains(&id.len())
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        {
            return None;
        }
        let (capability, engine) = requirement(runtime, self.operation)?;
        Some(Resolved {
            marker,
            control,
            scope: marker["scope"].as_str(),
            runtime,
            id,
            capability,
            engine,
        })
    }

    /// Authorizes the resolved operation again. Operations on the engine itself skip the engine
    /// probe because starting a stopped engine must stay possible.
    fn denial(&self, resolved: &Resolved, authority: &Authority) -> Option<Denial> {
        let engine_scope = matches!(
            resolved.scope,
            Some("Docker runtime" | "Kubernetes cluster")
        );
        authority
            .authorize(
                resolved.capability,
                (!engine_scope).then_some(resolved.engine),
                self.expires_at,
            )
            .err()
    }

    /// Why the command cannot run against `metrics` right now, or `None` when it may.
    ///
    /// This is the check [`Command::execute`] starts with, exposed so a caller can report the
    /// exact reason instead of the coarse `unavailable` outcome.
    pub(crate) fn refusal(&self, metrics: &[Value], authority: &Authority) -> Option<Refusal> {
        let Some(resolved) = self.resolve(metrics) else {
            return Some(Refusal::UnknownTarget);
        };
        self.denial(&resolved, authority).map(Refusal::Denied)
    }

    /// Runs the command against the reported inventory after authorizing it again.
    ///
    /// The policy is re-read, the command expiry and the age of the inventory are checked and,
    /// for container, deployment and pod operations, the engine is probed. Operations on the
    /// engine itself skip the probe because starting a stopped engine must stay possible.
    pub fn execute(self, metrics: &[Value], authority: &Authority) -> Result {
        let Some(resolved) = self.resolve(metrics) else {
            return self.unavailable();
        };
        if let Some(denial) = self.denial(&resolved, authority) {
            eprintln!("Workload command {} refused: {denial}.", self.id);
            return self.unavailable();
        }
        let Resolved {
            marker,
            control,
            scope,
            runtime,
            id,
            ..
        } = resolved;
        let outcome = match (runtime, scope) {
            ("docker", Some("Docker runtime")) if control && id == docker_runtime_id() => {
                Engine::configured(runtime)
                    .and_then(|engine| engine.execute(self.operation, authority))
            }
            ("kubernetes", Some("Kubernetes cluster")) if control && id == kube_cluster_id() => {
                Engine::configured(runtime)
                    .and_then(|engine| engine.execute(self.operation, authority))
            }
            ("docker", Some("Docker Compose project" | "Docker service")) if control => {
                docker_compose(marker, self.operation)
            }
            ("docker", Some("Workload inventory") | None) => docker(id, self.operation),
            ("kubernetes", Some("Kubernetes deployment")) => kubernetes(id, self.operation, true),
            ("kubernetes", Some("Workload inventory") | None)
                if self.operation == Operation::Logs
                    || (control && self.operation == Operation::Restart) =>
            {
                kubernetes(id, self.operation, false)
            }
            _ => return self.unavailable(),
        };
        match outcome {
            Some(output) => {
                let logs = (self.operation == Operation::Logs).then(|| log_excerpt(&output));
                Result {
                    id: self.id,
                    status: "done",
                    logs,
                }
            }
            None => Result {
                id: self.id,
                status: "failed",
                logs: None,
            },
        }
    }
}

fn log_excerpt(output: &[u8]) -> String {
    let clean: String = String::from_utf8_lossy(output)
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect();
    let lines: Vec<_> = clean.lines().rev().take(100).collect();
    let tail = lines.into_iter().rev().collect::<Vec<_>>().join("\n");
    let mut first = tail.len().saturating_sub(6000);
    while !tail.is_char_boundary(first) {
        first += 1;
    }
    tail[first..].to_owned()
}

fn docker(id: &str, operation: Operation) -> Option<Vec<u8>> {
    let cli = tool("docker")?;
    if !docker_is_local(&cli) {
        return None;
    }
    let full = output(
        &cli,
        &["inspect", "--type", "container", "--format", "{{.Id}}", id],
    )?;
    let full = full.trim();
    if full.len() != 64 || !full.starts_with(id) || !full.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let options: &[&str] = match operation {
        Operation::Start => &["start", full],
        Operation::Stop => &["stop", "--time", "5", full],
        Operation::Restart => &["restart", "--time", "5", full],
        Operation::Logs => &["logs", "--tail", "100", "--timestamps", full],
    };
    probe_runtime(
        &cli,
        options,
        Duration::from_secs(14),
        operation == Operation::Logs,
    )
}

fn docker_compose(marker: &Value, operation: Operation) -> Option<Vec<u8>> {
    let cli = tool("docker")?;
    if !docker_is_local(&cli) {
        return None;
    }
    let label = |key: &str| {
        marker[key].as_str().filter(|label| {
            !label.is_empty()
                && label.len() <= 160
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
        })
    };
    let project = format!(
        "label=com.docker.compose.project={}",
        label("composeProject")?
    );
    let mut args = vec!["ps", "--all", "--quiet", "--no-trunc", "--filter", &project];
    let service;
    if marker["scope"] == "Docker service" {
        service = format!(
            "label=com.docker.compose.service={}",
            label("composeService")?
        );
        args.extend(["--filter", &service]);
    }
    if operation == Operation::Restart {
        args.extend(["--filter", "status=running"]);
    }
    let list = output(&cli, &args)?;
    let ids: Vec<_> = list.lines().collect();
    if ids.is_empty()
        || ids
            .iter()
            .any(|id| id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return None;
    }
    if let Some(verb) = operation.verb() {
        let mut args = vec![verb];
        if operation != Operation::Start {
            args.extend(["--time", "5"]);
        }
        args.extend(ids);
        return probe_runtime(&cli, &args, Duration::from_secs(30), false);
    }
    let deadline = Instant::now() + Duration::from_secs(14);
    let mut combined = Vec::new();
    let mut found = false;
    for id in ids.iter().take(10) {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        if let Some(logs) = probe_runtime(
            &cli,
            &["logs", "--tail", "100", "--timestamps", id],
            remaining.min(Duration::from_secs(3)),
            true,
        ) {
            found = true;
            for line in log_excerpt(&logs).lines() {
                writeln!(combined, "[{}] {line}", &id[..12]).ok()?;
            }
        }
    }
    found.then_some(combined)
}

fn kubernetes(id: &str, operation: Operation, deployment: bool) -> Option<Vec<u8>> {
    let cli = tool("kubectl")?;
    let server = local_kube_server(&cli)?;
    let base = ["--server", &server, "--request-timeout=5s"];
    let locate = |plural, selector| locate_kube_object(&cli, &server, plural, selector, id);
    let (kind, (uid, namespace, name)) = if deployment {
        (
            "deployment",
            locate("deployments", KUBE_DEPLOYMENT_INVENTORY)?,
        )
    } else {
        ("pod", locate("pods", KUBE_POD_IDS)?)
    };
    let resource = format!("{kind}/{name}");
    let mut args = base.to_vec();
    args.extend(["--namespace", &namespace]);
    if operation == Operation::Logs {
        args.extend([
            "logs",
            &resource,
            "--tail=100",
            "--timestamps",
            "--all-containers=true",
            "--prefix",
        ]);
        return probe_runtime(&cli, &args, Duration::from_secs(10), false);
    }
    let mut get = args.clone();
    get.extend(["get", &resource, "-o", "json"]);
    let current: Value = serde_json::from_str(&output(&cli, &get)?).ok()?;
    if current["metadata"]["uid"].as_str() != Some(&uid) {
        return None;
    }
    if !deployment {
        if operation != Operation::Restart || !restartable_pod(&current) {
            return None;
        }
        let mut file = tempfile::NamedTempFile::new().ok()?;
        serde_json::to_writer(
            &mut file,
            &json!({
                "apiVersion": "policy/v1",
                "kind": "Eviction",
                "metadata": { "name": name, "namespace": namespace },
                "deleteOptions": { "preconditions": { "uid": uid } },
            }),
        )
        .ok()?;
        file.flush().ok()?;
        let path = format!("/api/v1/namespaces/{namespace}/pods/{name}/eviction");
        args.extend(["create", "--raw", &path, "-f", file.path().to_str()?]);
        return probe_runtime(&cli, &args, Duration::from_secs(10), false);
    }
    let patch = deployment_patch(&current, operation)?;
    let Some(patch) = patch else {
        return Some(Vec::new());
    };
    args.extend([
        "patch",
        &resource,
        "--type=json",
        "--patch",
        &patch,
        "-o",
        "name",
    ]);
    probe_runtime(&cli, &args, Duration::from_secs(10), false)
}

/// Whether a namespace or object name is safe to hand to the Kubernetes command line.
pub(crate) fn valid_kube_name(value: &str) -> bool {
    !value.is_empty()
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.')
}

/// The UID, namespace and name of the object whose UID without dashes is `id`.
pub(crate) fn locate_kube_object(
    cli: &str,
    server: &str,
    plural: &str,
    selector: &str,
    id: &str,
) -> Option<(String, String, String)> {
    let lines = output(
        cli,
        &[
            "--server",
            server,
            "--request-timeout=5s",
            "get",
            plural,
            "-A",
            "-o",
            selector,
        ],
    )?;
    lines.lines().find_map(|line| {
        let mut parts = line.split('\t');
        let uuid = parts.next()?;
        if uuid.replace('-', "") != id {
            return None;
        }
        let namespace = parts.next()?;
        let name = parts.next()?;
        (valid_kube_name(namespace) && valid_kube_name(name))
            .then(|| (uuid.to_string(), namespace.to_string(), name.to_string()))
    })
}

fn deployment_patch(current: &Value, operation: Operation) -> Option<Option<String>> {
    let uid = current["metadata"]["uid"].as_str()?;
    let version = current["metadata"]["resourceVersion"].as_str()?;
    let mut patch = vec![
        json!({"op":"test", "path":"/metadata/uid", "value":uid}),
        json!({"op":"test", "path":"/metadata/resourceVersion", "value":version}),
    ];
    let replicas = current["spec"]["replicas"].as_u64()?;
    const SAVED: &str = "nodestats.io/previous-replicas";
    const RESTARTED: &str = "nodestats.io/restarted-at";
    match operation {
        Operation::Start if replicas > 0 => return Some(None),
        Operation::Stop if replicas == 0 => return Some(None),
        Operation::Restart if replicas == 0 => return None,
        Operation::Start => {
            let target = current["metadata"]["annotations"][SAVED]
                .as_str()
                .and_then(|value| value.parse::<u32>().ok())
                .filter(|replicas| *replicas > 0)
                .unwrap_or(1);
            patch.push(json!({"op":"replace", "path":"/spec/replicas", "value":target}));
            if current["metadata"]["annotations"][SAVED].is_string() {
                patch.push(json!({"op":"remove", "path":"/metadata/annotations/nodestats.io~1previous-replicas"}));
            }
        }
        Operation::Stop => {
            if current["metadata"]["annotations"].is_null() {
                patch.push(json!({"op":"add", "path":"/metadata/annotations", "value":{}}));
            }
            patch.push(json!({"op":"add", "path":"/metadata/annotations/nodestats.io~1previous-replicas", "value":replicas.to_string()}));
            patch.push(json!({"op":"replace", "path":"/spec/replicas", "value":0}));
        }
        Operation::Restart => {
            let now = time::OffsetDateTime::now_utc()
                .format(&time::format_description::well_known::Rfc3339)
                .ok()?;
            if current["spec"]["template"]["metadata"]["annotations"].is_null() {
                patch.push(json!({"op":"add", "path":"/spec/template/metadata/annotations", "value":{RESTARTED:now}}));
            } else {
                patch.push(json!({"op":"add", "path":"/spec/template/metadata/annotations/nodestats.io~1restarted-at", "value":now}));
            }
        }
        Operation::Logs => return None,
    }
    Some(serde_json::to_string(&patch).ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        engines::{EngineState, FixedReachability},
        policy::{self, EntryPoint, Flags, Freshness, PolicyHandle},
    };

    #[test]
    fn scale_patch_guards_identity_and_preserves_replica_count() {
        let mut deployment = json!({
            "metadata": { "uid":"old", "resourceVersion":"41" },
            "spec": { "replicas":3, "template": { "metadata": {} } }
        });
        let stop: Value = serde_json::from_str(
            &deployment_patch(&deployment, Operation::Stop)
                .flatten()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(stop[0]["value"], "old");
        assert_eq!(stop[1]["value"], "41");
        assert_eq!(stop[3]["value"], "3");
        assert_eq!(stop[4]["value"], 0);
        deployment["metadata"]["annotations"] = json!({"nodestats.io/previous-replicas":"3"});
        deployment["spec"]["replicas"] = json!(0);
        let start: Value = serde_json::from_str(
            &deployment_patch(&deployment, Operation::Start)
                .flatten()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(start[2]["value"], 3);
        assert!(deployment_patch(&deployment, Operation::Restart).is_none());
        deployment["spec"]["replicas"] = json!(3);
        let restart: Value = serde_json::from_str(
            &deployment_patch(&deployment, Operation::Restart)
                .flatten()
                .unwrap(),
        )
        .unwrap();
        assert!(restart[2]["value"]["nodestats.io/restarted-at"].is_string());
    }

    #[test]
    fn trims_logs_to_recent_text() {
        assert_eq!(log_excerpt(b"hello\x00\nthere\r\n"), "hello\nthere");
        assert!(log_excerpt("☃".repeat(4000).as_bytes()).len() <= 6000);
    }

    const CONTAINER: &str = "workload.docker.0123456789ab";

    fn inventory() -> Vec<Value> {
        vec![json!({
            "key": format!("{CONTAINER}.present"),
            "scope": "Workload inventory",
            "value": 1.0
        })]
    }

    fn command(operation: &str, expires_at: Option<&str>) -> Command {
        let mut value = json!({"id": "job", "target": CONTAINER, "operation": operation});
        if let Some(expires_at) = expires_at {
            value["expiresAt"] = json!(expires_at);
        }
        serde_json::from_value(value).unwrap()
    }

    fn status(
        command: Command,
        policy: &PolicyHandle,
        state_age_secs: u64,
        engine: EngineState,
    ) -> &'static str {
        let reachability = FixedReachability(engine);
        let authority = Authority {
            policy,
            reachability: &reachability,
            freshness: Freshness {
                state_age: Duration::from_secs(state_age_secs),
                max_state_age: Duration::from_secs(5),
            },
        };
        command.execute(&inventory(), &authority).status
    }

    fn granted() -> Flags {
        Flags {
            allow_workload_management: true,
            ..Flags::default()
        }
    }

    #[test]
    fn requirement_maps_runtime_and_operation_to_capability_and_engine() {
        assert_eq!(
            requirement("docker", Operation::Logs),
            Some((Capability::LogRead, EngineKind::Docker))
        );
        assert_eq!(
            requirement("docker", Operation::Restart),
            Some((Capability::DockerControl, EngineKind::Docker))
        );
        assert_eq!(
            requirement("kubernetes", Operation::Stop),
            Some((Capability::KubernetesControl, EngineKind::Kubernetes))
        );
        assert_eq!(
            requirement("kubernetes", Operation::Logs),
            Some((Capability::LogRead, EngineKind::Kubernetes))
        );
        assert_eq!(requirement("vm", Operation::Start), None);
    }

    #[test]
    fn commands_parse_with_and_without_an_expiry() {
        let old: Command = serde_json::from_str(
            r#"{"id":"a","target":"workload.docker.0123456789ab","operation":"start"}"#,
        )
        .unwrap();
        assert!(old.expires_at.is_none());
        let new = command("start", Some("2030-01-01T00:00:00Z"));
        assert!(new.expires_at.is_some());
    }

    #[test]
    fn granted_fresh_commands_pass_the_policy_and_reach_the_engine() {
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, granted());
        assert_eq!(
            status(command("restart", None), &policy, 0, EngineState::Available),
            "failed"
        );
    }

    #[test]
    fn ungranted_commands_are_unavailable() {
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
        assert_eq!(
            status(command("restart", None), &policy, 0, EngineState::Available),
            "unavailable"
        );
        assert_eq!(
            status(command("logs", None), &policy, 0, EngineState::Available),
            "unavailable"
        );
    }

    #[test]
    fn read_only_blocks_writes_but_keeps_log_reads() {
        let flags = Flags {
            read_only: true,
            ..granted()
        };
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, flags);
        for operation in ["start", "stop", "restart"] {
            assert_eq!(
                status(command(operation, None), &policy, 0, EngineState::Available),
                "unavailable",
                "{operation}"
            );
        }
        assert_eq!(
            status(command("logs", None), &policy, 0, EngineState::Available),
            "failed"
        );
    }

    #[test]
    fn access_revoked_in_the_config_while_running_is_rejected_by_the_next_command() {
        let (dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
        let config = dir.path().join(crate::config::CONFIG_FILE);
        std::fs::write(&config, "allow_workload_management = true\n").unwrap();
        assert_eq!(
            status(command("restart", None), &policy, 0, EngineState::Available),
            "failed"
        );
        std::fs::write(
            &config,
            "allow_workload_management = true\nallow_docker_control = false\n",
        )
        .unwrap();
        assert_eq!(
            status(command("restart", None), &policy, 0, EngineState::Available),
            "unavailable"
        );
        assert_eq!(
            status(command("logs", None), &policy, 0, EngineState::Available),
            "failed"
        );
    }

    #[test]
    fn read_only_in_the_config_revokes_a_grant_given_by_a_flag() {
        let (dir, policy) = policy::testing::handle(EntryPoint::Host, granted());
        assert_eq!(
            status(command("stop", None), &policy, 0, EngineState::Available),
            "failed"
        );
        std::fs::write(
            dir.path().join(crate::config::CONFIG_FILE),
            "read_only = true\n",
        )
        .unwrap();
        assert_eq!(
            status(command("stop", None), &policy, 0, EngineState::Available),
            "unavailable"
        );
    }

    #[test]
    fn an_engine_that_became_unreachable_rejects_the_command() {
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, granted());
        for state in [
            EngineState::Unavailable,
            EngineState::Denied,
            EngineState::Unknown,
        ] {
            assert_eq!(
                status(command("restart", None), &policy, 0, state),
                "unavailable"
            );
        }
    }

    #[test]
    fn expired_commands_and_stale_state_are_rejected() {
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, granted());
        assert_eq!(
            status(
                command("restart", Some("2001-01-01T00:00:00Z")),
                &policy,
                0,
                EngineState::Available
            ),
            "unavailable"
        );
        assert_eq!(
            status(
                command("restart", Some("2999-01-01T00:00:00Z")),
                &policy,
                0,
                EngineState::Available
            ),
            "failed"
        );
        assert_eq!(
            status(command("restart", None), &policy, 6, EngineState::Available),
            "unavailable"
        );
    }
}
