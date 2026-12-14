//! The wire types of the workload inventory.

use serde::Serialize;

/// The most characters of an image reference as written.
pub(super) const MAX_REFERENCE_CHARS: usize = 255;
/// The most characters of a name.
pub(super) const MAX_NAME_CHARS: usize = 253;

/// What kind of workload runs the images.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum WorkloadKind {
    Deployment,
    StatefulSet,
    DaemonSet,
    /// A single Docker container.
    Container,
}

/// One image a workload runs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ImageEntry {
    /// The container the image belongs to inside the workload.
    pub container: String,
    /// The reference as it is written in the workload.
    pub reference: String,
    /// `registry/repository` in canonical form. Missing when the reference names no repository,
    /// such as an image that only has an id.
    pub repository: Option<String>,
    pub tag: Option<String>,
    /// The digest the reference itself pins, when it does.
    pub digest: Option<String>,
    /// The digests the running instances were pulled as. Empty means not known, not none.
    pub known_digests: Vec<String>,
}

impl ImageEntry {
    /// An entry for a reference that names no repository. It is still listed, so the workload is
    /// not missing from a report that claims to be complete.
    pub(super) fn unparsed(container: String, reference: String) -> Self {
        Self {
            container,
            reference,
            repository: None,
            tag: None,
            digest: None,
            known_digests: Vec::new(),
        }
    }
}

/// A workload with the images it runs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct WorkloadRecord {
    pub id: String,
    pub engine: &'static str,
    pub kind: WorkloadKind,
    pub cluster: String,
    pub namespace: Option<String>,
    pub name: String,
    pub images: Vec<ImageEntry>,
}

/// A container and the image it runs, as the drift log of the server reads it. The digest is the
/// one the running instances were pulled as, and the pinned one when none is known.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(super) struct ContainerImage {
    pub name: String,
    pub image: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
}

impl ContainerImage {
    /// The image of one container. An image without a repository keeps the reference as written.
    pub(super) fn of(entry: &ImageEntry) -> Self {
        Self {
            name: entry.container.clone(),
            image: entry
                .repository
                .clone()
                .unwrap_or_else(|| entry.reference.clone()),
            tag: entry.tag.clone(),
            digest: entry
                .known_digests
                .iter()
                .min()
                .or(entry.digest.as_ref())
                .cloned(),
        }
    }
}

/// A Kubernetes Deployment, StatefulSet or DaemonSet with the images of its containers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Deployment {
    pub id: String,
    pub kind: WorkloadKind,
    pub cluster: String,
    pub namespace: String,
    pub name: String,
    pub containers: Vec<ContainerImage>,
}

impl Deployment {
    /// The deployment a Kubernetes record describes, or nothing for a record without a namespace.
    pub(super) fn of(record: &WorkloadRecord) -> Option<Self> {
        Some(Self {
            id: record.id.clone(),
            kind: record.kind,
            cluster: record.cluster.clone(),
            namespace: record.namespace.clone()?,
            name: record.name.clone(),
            containers: record.images.iter().map(ContainerImage::of).collect(),
        })
    }
}

/// A container of a local container engine with its image. The name is the identity: the
/// container id changes whenever the container is recreated.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(super) struct EngineContainer {
    pub id: String,
    pub engine: &'static str,
    #[serde(flatten)]
    pub image: ContainerImage,
}

impl EngineContainer {
    /// The container a record describes, or nothing for a record without an image.
    pub(super) fn of(record: &WorkloadRecord) -> Option<Self> {
        let entry = record.images.first()?;
        Some(Self {
            id: record.id.clone(),
            engine: record.engine,
            image: ContainerImage::of(entry),
        })
    }
}
