//! The records of the `workloadDeep` section.

use serde::Serialize;

/// The longest message of an exit or waiting reason, in characters.
pub(super) const MAX_MESSAGE_CHARS: usize = 160;
/// The longest reason text, in characters.
pub(super) const MAX_REASON_CHARS: usize = 64;
/// The longest container or claim name, in characters.
pub(super) const MAX_NAME_CHARS: usize = 128;

/// Where a container is in its life.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum RunState {
    Created,
    Running,
    Paused,
    Restarting,
    Waiting,
    Terminated,
    Exited,
    Dead,
    Removing,
    Unknown,
}

/// Why a container is not running yet, as Kubernetes reports it. This is the current condition and
/// is kept apart from [`Exit`], which describes the run that already ended.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(super) struct Waiting {
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// How the most recent finished run of a container instance ended.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Exit {
    pub code: i32,
    pub reason: String,
    pub oom_killed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
}

/// One container of a workload with its exit and waiting details.
///
/// `id` is the stable logical name. `instance` changes when the container is recreated (a Docker
/// container id, a Kubernetes pod uid), and a new `instance` under the same `id` is a new
/// generation: its counters and exit belong to it alone.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ContainerState {
    pub id: String,
    pub engine: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    pub name: String,
    pub instance: String,
    pub state: RunState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restart_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting: Option<Waiting>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_exit: Option<Exit>,
}

impl ContainerState {
    /// Whether the container has something worth reading first: it is stuck or has failed before.
    pub(super) fn needs_attention(&self) -> bool {
        self.waiting.is_some()
            || self.restart_count.is_some_and(|count| count > 0)
            || self
                .last_exit
                .as_ref()
                .is_some_and(|exit| exit.code != 0 || exit.oom_killed)
    }
}

/// What is known about the usage of a claim.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum UsageState {
    /// Volume statistics from the kubelet were matched to the claim.
    Measured,
    /// No running pod mounts the claim, so no statistics exist.
    NotMounted,
    /// A pod mounts the claim but the kubelet reports no statistics for it.
    Unavailable,
    /// The statistics source could not be read.
    Unknown,
}

/// The measured usage of a claim. Numbers exist only for [`UsageState::Measured`].
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ClaimUsage {
    pub state: UsageState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub used_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capacity_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub available_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
}

impl ClaimUsage {
    pub(super) const fn without_numbers(state: UsageState) -> Self {
        Self {
            state,
            used_bytes: None,
            capacity_bytes: None,
            available_bytes: None,
            percent: None,
        }
    }
}

/// One persistent volume claim. The request and the provisioned size describe the claim, never its
/// usage: a percentage only ever comes from [`ClaimUsage`].
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ClaimState {
    pub id: String,
    pub namespace: String,
    pub name: String,
    pub phase: String,
    pub mounted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_class: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provisioned_bytes: Option<u64>,
    pub usage: ClaimUsage,
}
