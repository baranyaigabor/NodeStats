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
