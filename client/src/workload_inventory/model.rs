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
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ImageEntry {
    /// The container the image belongs to inside the workload.
    pub container: String,
    /// The reference as it is written in the workload.
    pub reference: String,
    /// `registry/repository` in canonical form. Missing when the reference names no repository,
    /// such as an image that only has an id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    /// The digest the reference itself pins, when it does.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    /// The digests the running instances were pulled as. Empty means not known, not none.
    #[serde(skip_serializing_if = "Vec::is_empty")]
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
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WorkloadRecord {
    pub id: String,
    pub engine: &'static str,
    pub kind: WorkloadKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    pub name: String,
    pub images: Vec<ImageEntry>,
}
