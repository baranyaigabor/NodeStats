//! The wire types of the cleanup inventory.

use serde::{Deserialize, Serialize};

/// What kind of object a cleanup candidate is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ResourceKind {
    /// A tagged Docker image.
    Image,
    /// A Docker image layer set that no tag points to.
    DanglingLayer,
    /// A Docker volume.
    Volume,
    /// A BuildKit build cache record.
    BuildCache,
    /// A Docker container that is not running.
    StoppedContainer,
    /// A Kubernetes claim that no pod mounts.
    UnusedClaim,
    /// A Kubernetes pod that finished or failed.
    FinishedPod,
    /// The system log of the machine, rotated only by its provider.
    SystemLog,
}

impl ResourceKind {
    /// The `kind` segment of the stable identifier.
    pub(crate) const fn segment(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::DanglingLayer => "danglingLayer",
            Self::Volume => "volume",
            Self::BuildCache => "buildCache",
            Self::StoppedContainer => "stoppedContainer",
            Self::UnusedClaim => "unusedClaim",
            Self::FinishedPod => "finishedPod",
            Self::SystemLog => "systemLog",
        }
    }

    /// Whether the cleanup engine can remove this kind. The others are listed read-only.
    pub(crate) const fn executable(self) -> bool {
        match self {
            Self::Image
            | Self::DanglingLayer
            | Self::Volume
            | Self::BuildCache
            | Self::StoppedContainer => true,
            Self::UnusedClaim | Self::FinishedPod | Self::SystemLog => false,
        }
    }
}

/// The inventory id of a Docker container in the cleanup inventory,
/// `docker/local/<compose project or _>/stoppedContainer/<name>`. It differs from the workload id of
/// the same container (kind segment `container`) because the server accepts only cleanup kinds as the
/// kind segment of an item id.
pub(crate) fn container_id(project: &str, name: &str) -> String {
    crate::engine_access::object_id(
        crate::engine_access::Engine::Docker,
        crate::engine_access::LOCAL_CLUSTER,
        project,
        ResourceKind::StoppedContainer.segment(),
        name,
    )
}

/// One selectable object with its estimated reclaimable size.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Resource {
    /// The stable logical identifier, `engine/cluster/namespace/kind/name`.
    pub id: String,
    pub kind: ResourceKind,
    pub engine: &'static str,
    /// What the user recognizes: an image reference, a container or volume name.
    pub name: String,
    /// The runtime object the entry describes. A recreated object has another one, so the engine
    /// never acts on a different object that merely reuses the name.
    pub instance: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_bytes: Option<u64>,
    pub in_use: bool,
    pub executable: bool,
    /// What the agent knows about the object beyond size and use (section version 2). Only the
    /// risk assessment reads it; it never decides what is removed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub facts: Option<Facts>,
}

/// The facts of one object. Every field is optional: a fact that could not be read is left out,
/// so a missing fact reads as unknown and never as "no".
///
/// Only the compose project and service and the `nodestats.cleanup` label are taken from the
/// labels of an object. Other labels, mount paths and environment never leave the host.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Facts {
    /// When the object was created.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    /// When a build last used the record (build cache only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<String>,
    /// How often a build used the record (build cache only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_count: Option<u64>,
    /// The image repository (an image, or the image of a stopped container).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    /// The image tag.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    /// Whether the image carries a registry digest, so it can be pulled again.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pullable: Option<bool>,
    /// The compose project of the object or of its container.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compose_project: Option<String>,
    /// The compose service of a container.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compose_service: Option<String>,
    /// The inventory ids of the containers that hold the object, stopped ones included.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub used_by: Option<Vec<String>>,
    /// How many running containers hold the object.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub used_by_running: Option<u32>,
    /// The image reference a stopped container was created from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// The restart policy of a stopped container (`no` when there is none).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restart_policy: Option<String>,
    /// The exit code of a stopped container.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    /// When a stopped container finished.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    /// The size of the writable layer of a stopped container.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub writable_bytes: Option<u64>,
    /// The volume driver.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver: Option<String>,
    /// Whether the volume name is an anonymous 64 hex id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anonymous: Option<bool>,
    /// The label `nodestats.cleanup=keep` is set on the object. Left out when it is not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keep: Option<bool>,
}

/// A compose project and how many of its containers run or are stopped.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectFacts {
    pub name: String,
    pub running: u32,
    pub stopped: u32,
}

/// An image repository with the tags running containers use and its newest tag.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RepositoryFacts {
    pub name: String,
    pub running_tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub newest_tag: Option<String>,
}

/// The totals of one kind, counted before the list is cut.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KindSummary {
    pub kind: ResourceKind,
    pub count: u32,
    pub in_use_count: u32,
    pub reclaimable_bytes: u64,
}
