//! Bounded, read-only access to the Docker and Kubernetes engines for the workload sections.
//!
//! Every call goes through the shared process runner, so it has a timeout and an output cap, never
//! uses a shell and never panics. A failure is reported as an [`Access`] value instead of an empty
//! result, so a section can say `denied`, `unavailable` or `unknown` instead of presenting nothing as
//! the truth. The identifiers built here are stable logical names (`engine/cluster/namespace/kind/name`),
//! never runtime container ids.

use crate::{
    engines::{EngineState, endpoint_state},
    platform::probe_with_status,
    workloads::{docker_endpoint, local_kube_target, output, tool},
};
use serde::Serialize;
use serde_json::Value;
use std::time::{Duration, Instant};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

#[cfg(test)]
mod tests;

/// The cluster segment of identifiers that belong to the local Docker daemon.
pub(crate) const LOCAL_CLUSTER: &str = "local";
/// The namespace segment of objects that have no namespace.
pub(crate) const NO_NAMESPACE: &str = "_";
/// The most containers one listing reads.
pub(crate) const MAX_CONTAINERS: usize = 250;
/// The most Docker networks one listing reads.
pub(crate) const MAX_NETWORKS: usize = 100;
/// The most images one listing reads.
pub(crate) const MAX_IMAGES: usize = 250;
/// The longest text of one identifier segment, in characters.
pub(crate) const MAX_SEGMENT_CHARS: usize = 96;
/// The timeout of a heavy listing or inspect call.
pub(crate) const HEAVY_TIMEOUT: Duration = Duration::from_secs(20);
const HEAVY_REQUEST_TIMEOUT: &str = "--request-timeout=15s";
const QUICK_TIMEOUT: Duration = Duration::from_secs(4);
const QUICK_REQUEST_TIMEOUT: &str = "--request-timeout=3s";

const FULL_CONTAINER_ID_LEN: usize = 64;
const UNSET_TIMESTAMP_YEAR: i32 = 1;

/// Whether a source could be read, in the vocabulary of the `engines` object of the contract plus
/// `unsupported` for something the platform or the engine cannot provide at all.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Access {
    /// The source was read.
    Available,
    /// The engine is absent or stopped, so there is nothing to read.
    Unavailable,
    /// The engine exists but this account may not read it.
    Denied,
    /// The platform or the engine cannot provide this information.
    Unsupported,
    /// Nothing was probed yet or the read failed for an unknown reason.
    #[default]
    Unknown,
}

impl From<EngineState> for Access {
    fn from(state: EngineState) -> Self {
        match state {
            EngineState::Available => Self::Available,
            EngineState::Unavailable => Self::Unavailable,
            EngineState::Denied => Self::Denied,
            EngineState::Unknown => Self::Unknown,
        }
    }
}

impl Access {
    /// Whether the answer is final: the source was read, or there is nothing to read.
    pub(crate) const fn is_conclusive(self) -> bool {
        matches!(
            self,
            Self::Available | Self::Unavailable | Self::Unsupported
        )
    }

    /// The access of a section that draws on several sources.
    ///
    /// One readable source makes the section `available`. Otherwise the most informative failure
    /// wins: `denied`, then `unknown`, then `unsupported`, then `unavailable`.
    pub(crate) fn combine(sources: impl IntoIterator<Item = Self>) -> Self {
        let mut best = Self::Unavailable;
        for source in sources {
            if source.rank() > best.rank() {
                best = source;
            }
        }
        best
    }

    const fn rank(self) -> u8 {
        match self {
            Self::Available => 4,
            Self::Denied => 3,
            Self::Unknown => 2,
            Self::Unsupported => 1,
            Self::Unavailable => 0,
        }
    }
}

/// The access to the two container engines of one collection.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub(crate) struct EngineAccess {
    pub docker: Access,
    pub kubernetes: Access,
}

impl EngineAccess {
    /// The access a section reports as a whole.
    pub(crate) fn overall(&self) -> Access {
        Access::combine([self.docker, self.kubernetes])
    }

    /// Whether every engine was read or is absent, so a missing object means it does not exist.
    pub(crate) fn is_conclusive(&self) -> bool {
        self.docker.is_conclusive() && self.kubernetes.is_conclusive()
    }
}

/// A bounded list of objects.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Listing {
    pub items: Vec<Value>,
    /// Whether more objects existed than the limit allowed.
    pub truncated: bool,
}

/// The container engines of the engine families a workload belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Engine {
    Docker,
    Kubernetes,
    /// The operating system of the machine, such as its journal.
    System,
}

impl Engine {
    /// The lower-case segment used in identifiers and on the wire.
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Docker => "docker",
            Self::Kubernetes => "kubernetes",
            Self::System => "system",
        }
    }
}

/// A stable logical identifier: `engine/cluster/namespace/kind/name`.
///
/// Segments are shortened and cleaned of path separators, so the identifier is safe to split.
pub(crate) fn object_id(
    engine: Engine,
    cluster: &str,
    namespace: &str,
    kind: &str,
    name: &str,
) -> String {
    [engine.name(), cluster, namespace, kind, name]
        .map(segment)
        .join("/")
}

fn segment(text: &str) -> String {
    let cleaned: String = text
        .chars()
        .take(MAX_SEGMENT_CHARS)
        .map(|character| {
            if character == '/' || character.is_control() {
                '_'
            } else {
                character
            }
        })
        .collect();
    if cleaned.is_empty() {
        NO_NAMESPACE.to_owned()
    } else {
        cleaned
    }
}

/// Shortens `text` to at most `limit` characters.
pub(crate) fn bounded(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

/// Shortens `text` to its last `limit` characters, for messages whose cause comes last.
pub(crate) fn bounded_tail(text: &str, limit: usize) -> String {
    let skip = text.chars().count().saturating_sub(limit);
    text.chars().skip(skip).collect()
}

/// A timestamp in canonical RFC 3339 form, or `None` for an unset or unparsable value.
///
/// Docker writes `0001-01-01T00:00:00Z` for an event that never happened. That is not a date.
pub(crate) fn timestamp(raw: &str) -> Option<String> {
    let parsed = OffsetDateTime::parse(raw, &Rfc3339).ok()?;
    if parsed.year() <= UNSET_TIMESTAMP_YEAR {
        return None;
    }
    parsed.format(&Rfc3339).ok()
}

/// The first twelve characters of a runtime id, the form Docker prints.
pub(crate) fn short_id(id: &str) -> String {
    id.trim_start_matches("sha256:").chars().take(12).collect()
}

/// The label that names the Compose project of a container.
pub(crate) const COMPOSE_PROJECT_LABEL: &str = "com.docker.compose.project";

/// The stable logical identifier of a Docker container of `project` (or [`NO_NAMESPACE`]).
pub(crate) fn docker_container_id(project: &str, name: &str) -> String {
    object_id(Engine::Docker, LOCAL_CLUSTER, project, "container", name)
}

/// The stable logical identity of a Docker container and the runtime id of its current instance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DockerIdentity {
    /// `docker/local/<compose project or _>/container/<name>`: survives a recreated container.
    pub id: String,
    /// The container name without the leading slash.
    pub name: String,
    /// The short runtime id, which changes when the container is recreated.
    pub instance: String,
}

impl DockerIdentity {
    /// Reads the identity of an inspect document. Returns `None` without an id or a name.
    pub(crate) fn of(inspect: &Value) -> Option<Self> {
        let instance = short_id(inspect["Id"].as_str()?);
        let name = inspect["Name"].as_str()?.trim_start_matches('/');
        if instance.is_empty() || name.is_empty() {
            return None;
        }
        let project = inspect["Config"]["Labels"][COMPOSE_PROJECT_LABEL]
            .as_str()
            .filter(|project| !project.is_empty())
            .unwrap_or(NO_NAMESPACE);
        Some(Self {
            id: docker_container_id(project, name),
            name: name.to_owned(),
            instance,
        })
    }
}

/// How long a connection result is reused before the engine is probed again.
const LINK_TTL: Duration = Duration::from_secs(60);

/// The remembered result of connecting to an engine, so a medium tier provider does not probe the
/// engine on every tick.
pub(crate) struct Link<T> {
    remembered: Option<(Instant, Result<T, Access>)>,
}

impl<T> Default for Link<T> {
    fn default() -> Self {
        Self { remembered: None }
    }
}

impl<T> Link<T> {
    /// The remembered connection, or the result of `connect` once the memory is older than
    /// [`LINK_TTL`]. A failed connection is remembered the same way.
    pub(crate) fn get(
        &mut self,
        connect: impl FnOnce() -> Result<T, Access>,
    ) -> &Result<T, Access> {
        let entry = match self.remembered.take() {
            Some(entry) if entry.0.elapsed() < LINK_TTL => entry,
            _ => (Instant::now(), connect()),
        };
        &self.remembered.insert(entry).1
    }

    /// Forgets the connection, so the next read probes the engine again.
    pub(crate) fn reset(&mut self) {
        self.remembered = None;
    }
}

/// A readable Docker daemon.
pub(crate) struct DockerEngine {
    cli: String,
}

impl DockerEngine {
    /// Locates the CLI and checks that the local endpoint accepts connections.
    pub(crate) fn connect() -> Result<Self, Access> {
        let cli = tool("docker").ok_or(Access::Unavailable)?;
        let endpoint = docker_endpoint(&cli).ok_or(Access::Unavailable)?;
        match endpoint_state(&endpoint) {
            EngineState::Available => Ok(Self { cli }),
            state => Err(state.into()),
        }
    }

    /// Runs the CLI with a fixed argument list and returns its standard output.
    pub(crate) fn run(&self, args: &[&str]) -> Result<String, Access> {
        output(&self.cli, args).ok_or(Access::Unknown)
    }

    /// Runs a command that may take long, such as a disk usage walk, and returns its output.
    pub(crate) fn run_heavy(&self, args: &[&str]) -> Result<String, Access> {
        let bytes = probe_with_status(&self.cli, args, HEAVY_TIMEOUT, false, |status| status == 0)
            .ok_or(Access::Unknown)?;
        String::from_utf8(bytes).map_err(|_| Access::Unknown)
    }

    /// Runs `inspect`-like commands whose exit status is 1 when an object vanished while the
    /// others were printed, and returns the JSON array of the objects that were found.
    fn run_inspect(&self, args: &[&str]) -> Result<Vec<Value>, Access> {
        let bytes = probe_with_status(&self.cli, args, HEAVY_TIMEOUT, false, |status| {
            matches!(status, 0 | 1)
        })
        .ok_or(Access::Unknown)?;
        match serde_json::from_slice(&bytes) {
            Ok(Value::Array(items)) => Ok(items),
            _ => Err(Access::Unknown),
        }
    }

    /// Lists the ids printed by a listing command, the first `limit` of them.
    fn list_ids(&self, args: &[&str], limit: usize) -> Result<(Vec<String>, bool), Access> {
        let text = self.run(args)?;
        let mut ids: Vec<String> = text
            .lines()
            .map(str::trim)
            .filter(|id| is_full_id(id))
            .map(str::to_owned)
            .collect();
        let truncated = ids.len() > limit;
        ids.truncate(limit);
        Ok((ids, truncated))
    }

    fn inspect_listing(
        &self,
        list: &[&str],
        inspect: &[&str],
        limit: usize,
    ) -> Result<Listing, Access> {
        let (ids, truncated) = self.list_ids(list, limit)?;
        if ids.is_empty() {
            return Ok(Listing::default());
        }
        let mut args = inspect.to_vec();
        args.extend(ids.iter().map(String::as_str));
        Ok(Listing {
            items: self.run_inspect(&args)?,
            truncated,
        })
    }

    /// The inspect documents of every container, running or not.
    pub(crate) fn containers(&self) -> Result<Listing, Access> {
        self.inspect_listing(
            &["ps", "--all", "--quiet", "--no-trunc"],
            &["inspect", "--type", "container"],
            MAX_CONTAINERS,
        )
    }

    /// The inspect documents of every network, including their member containers.
    pub(crate) fn networks(&self) -> Result<Listing, Access> {
        self.inspect_listing(
            &["network", "ls", "--quiet", "--no-trunc"],
            &["network", "inspect"],
            MAX_NETWORKS,
        )
    }

    /// The inspect documents of the given images.
    pub(crate) fn images(&self, ids: &[String]) -> Result<Vec<Value>, Access> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut args = vec!["image", "inspect"];
        args.extend(ids.iter().take(MAX_IMAGES).map(String::as_str));
        self.run_inspect(&args)
    }
}

fn is_full_id(candidate: &str) -> bool {
    candidate.len() == FULL_CONTAINER_ID_LEN && candidate.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A readable Kubernetes API of a single node cluster on this machine.
pub(crate) struct KubeEngine {
    cli: String,
    server: String,
    node: String,
}

impl KubeEngine {
    /// Locates the CLI and the local single node cluster the agent is allowed to read.
    pub(crate) fn connect() -> Result<Self, Access> {
        let cli = tool("kubectl").ok_or(Access::Unavailable)?;
        let (server, node) = local_kube_target(&cli).ok_or(Access::Unavailable)?;
        Ok(Self { cli, server, node })
    }

    fn run(
        &self,
        rest: &[&str],
        request_timeout: &str,
        timeout: Duration,
    ) -> Result<String, Access> {
        let mut args = vec!["--server", &self.server, request_timeout];
        args.extend(rest);
        let bytes = probe_with_status(&self.cli, &args, timeout, false, |status| status == 0)
            .ok_or(Access::Unknown)?;
        String::from_utf8(bytes).map_err(|_| Access::Unknown)
    }

    fn run_quick(&self, rest: &[&str]) -> Result<String, Access> {
        self.run(rest, QUICK_REQUEST_TIMEOUT, QUICK_TIMEOUT)
    }

    /// The objects of the given resources in every namespace.
    pub(crate) fn items(&self, resources: &str) -> Result<Vec<Value>, Access> {
        let text = self.run(
            &["get", resources, "-A", "-o", "json"],
            HEAVY_REQUEST_TIMEOUT,
            HEAVY_TIMEOUT,
        )?;
        match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(mut list)) => match list.remove("items") {
                Some(Value::Array(items)) => Ok(items),
                _ => Err(Access::Unknown),
            },
            _ => Err(Access::Unknown),
        }
    }

    /// The kubelet stats summary of the node: real volume statistics live here.
    pub(crate) fn stats_summary(&self) -> Result<Value, Access> {
        let path = format!("/api/v1/nodes/{}/proxy/stats/summary", self.node);
        let text = self.run_quick(&["get", "--raw", &path])?;
        serde_json::from_str(&text).map_err(|_| Access::Unknown)
    }

    /// The name of the cluster in the active kubeconfig, or [`LOCAL_CLUSTER`] when it has none.
    pub(crate) fn cluster(&self) -> String {
        self.run_quick(&[
            "config",
            "view",
            "--minify",
            "-o",
            "jsonpath={.clusters[0].name}",
        ])
        .map(|name| name.trim().to_owned())
        .ok()
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| LOCAL_CLUSTER.to_owned())
    }
}
