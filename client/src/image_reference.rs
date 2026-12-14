//! Parsing of container image references and of the digests that identify what really runs.
//!
//! A reference such as `nginx:1.27` names a moving tag. The digest recorded at pull time
//! (`repository@sha256:...`) names the content. The workload inventory records both and the
//! registry freshness check compares them, so both need one normalized view of a reference.

#[cfg(test)]
mod tests;

const DOCKER_HUB: &str = "docker.io";
const DOCKER_HUB_ALIASES: [&str; 3] = ["docker.io", "index.docker.io", "registry-1.docker.io"];
const DOCKER_HUB_API_HOST: &str = "registry-1.docker.io";
const OFFICIAL_NAMESPACE: &str = "library";
const DEFAULT_TAG: &str = "latest";
const MAX_REFERENCE_LEN: usize = 255;
const MAX_TAG_LEN: usize = 128;
const DIGEST_ALGORITHM: &str = "sha256";
const SHA256_HEX_LEN: usize = 64;
const RUNTIME_PREFIXES: [&str; 2] = ["docker-pullable://", "docker://"];

/// A normalized image reference.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct ImageRef {
    registry: String,
    repository: String,
    tag: Option<String>,
    digest: Option<String>,
}

impl ImageRef {
    /// Parses a reference. Returns `None` for text that is not a valid reference.
    pub(crate) fn parse(text: &str) -> Option<Self> {
        let text = text.trim();
        if text.is_empty() || text.len() > MAX_REFERENCE_LEN || text.contains(char::is_whitespace) {
            return None;
        }
        if is_image_id(text) {
            return None;
        }
        let (name, digest) = match text.split_once('@') {
            Some((name, digest)) => (name, Some(valid_digest(digest)?)),
            None => (text, None),
        };
        let (registry, path) = split_registry(name);
        let (repository, tag) = split_tag(path)?;
        if repository.is_empty() || !repository.split('/').all(valid_component) {
            return None;
        }
        let registry = registry.map_or(DOCKER_HUB.to_owned(), normalized_registry);
        let repository = if registry == DOCKER_HUB && !repository.contains('/') {
            format!("{OFFICIAL_NAMESPACE}/{repository}")
        } else {
            repository.to_owned()
        };
        Some(Self {
            registry,
            repository,
            tag: tag.map(str::to_owned),
            digest,
        })
    }

    /// The registry host name as written, with Docker Hub spelled `docker.io`.
    pub(crate) fn registry(&self) -> &str {
        &self.registry
    }

    /// The repository path inside the registry.
    pub(crate) fn repository(&self) -> &str {
        &self.repository
    }

    /// The tag, or `latest` when the reference names none and no digest.
    pub(crate) fn tag(&self) -> Option<&str> {
        match (&self.tag, &self.digest) {
            (Some(tag), _) => Some(tag),
            (None, None) => Some(DEFAULT_TAG),
            (None, Some(_)) => None,
        }
    }

    /// The digest the reference is pinned to, if any.
    pub(crate) fn digest(&self) -> Option<&str> {
        self.digest.as_deref()
    }

    /// The host that serves the registry API.
    pub(crate) fn api_host(&self) -> &str {
        if self.registry == DOCKER_HUB {
            DOCKER_HUB_API_HOST
        } else {
            &self.registry
        }
    }

    /// Whether both references name the same repository in the same registry.
    pub(crate) fn same_repository(&self, other: &Self) -> bool {
        self.registry == other.registry && self.repository == other.repository
    }

    /// The reference without its tag or digest.
    pub(crate) fn repository_name(&self) -> String {
        format!("{}/{}", self.registry, self.repository)
    }

    /// The full, normalized text: `registry/repository:tag` or `registry/repository@digest`.
    pub(crate) fn canonical(&self) -> String {
        let mut text = self.repository_name();
        if let Some(tag) = self.tag() {
            text.push(':');
            text.push_str(tag);
        }
        if let Some(digest) = &self.digest {
            text.push('@');
            text.push_str(digest);
        }
        text
    }
}

/// Whether `text` is a bare image id: 64 hexadecimal characters, with or without `sha256:`. Such a
/// string names no repository, so it is not a reference.
fn is_image_id(text: &str) -> bool {
    let hex = text
        .strip_prefix(DIGEST_ALGORITHM)
        .and_then(|rest| rest.strip_prefix(':'))
        .unwrap_or(text);
    hex.len() == SHA256_HEX_LEN && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Whether `text` is a `sha256:` digest of 64 hexadecimal characters.
pub(crate) fn is_digest(text: &str) -> bool {
    valid_digest(text).is_some()
}

fn valid_digest(text: &str) -> Option<String> {
    let (algorithm, hex) = text.split_once(':')?;
    let valid = algorithm == DIGEST_ALGORITHM
        && hex.len() == SHA256_HEX_LEN
        && hex
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    valid.then(|| text.to_owned())
}

/// The reference and digest of a `repository@sha256:...` entry as recorded by a runtime.
///
/// Container runtimes prefix the entry with a scheme such as `docker-pullable://`. An entry that is
/// only an image id (`sha256:...`) carries no repository and returns `None`.
pub(crate) fn repo_digest(entry: &str) -> Option<(ImageRef, String)> {
    let entry = RUNTIME_PREFIXES
        .iter()
        .find_map(|prefix| entry.strip_prefix(prefix))
        .unwrap_or(entry);
    let (name, digest) = entry.split_once('@')?;
    let reference = ImageRef::parse(name)?;
    Some((reference, valid_digest(digest)?))
}

fn split_registry(name: &str) -> (Option<&str>, &str) {
    match name.split_once('/') {
        Some((first, rest)) if is_registry(first) => (Some(first), rest),
        _ => (None, name),
    }
}

fn is_registry(component: &str) -> bool {
    component.contains('.') || component.contains(':') || component == "localhost"
}

fn split_tag(path: &str) -> Option<(&str, Option<&str>)> {
    let last_start = path.rfind('/').map_or(0, |index| index + 1);
    match path[last_start..].rfind(':') {
        Some(offset) => {
            let split = last_start + offset;
            let tag = &path[split + 1..];
            valid_tag(tag).then_some((&path[..split], Some(tag)))
        }
        None => Some((path, None)),
    }
}

fn valid_tag(tag: &str) -> bool {
    !tag.is_empty()
        && tag.len() <= MAX_TAG_LEN
        && !tag.starts_with(['.', '-'])
        && tag
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

fn valid_component(component: &str) -> bool {
    !component.is_empty()
        && component.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'.' | b'-')
        })
        && !component.starts_with(['.', '-', '_'])
}

fn normalized_registry(host: &str) -> String {
    let host = host.to_ascii_lowercase();
    if DOCKER_HUB_ALIASES.contains(&host.as_str()) {
        DOCKER_HUB.to_owned()
    } else {
        host
    }
}

/// The digest a tag was pulled as: the `RepoDigests` entry of an image document that belongs to the
/// same repository as `reference`.
pub(crate) fn known_digest(
    reference: &ImageRef,
    repo_digests: &serde_json::Value,
) -> Option<String> {
    repo_digests
        .as_array()?
        .iter()
        .filter_map(serde_json::Value::as_str)
        .filter_map(repo_digest)
        .find(|(candidate, _)| candidate.same_repository(reference))
        .map(|(_, digest)| digest)
}
