//! The Docker driver of the cleanup engine.
//!
//! It removes exactly one object per command and never forces: Docker itself refuses to remove an
//! image, volume or container that is in use, and the engine reports that as a skipped item. There
//! is no general prune. Every target is validated before it becomes a command argument, so a name
//! can never be read as an option.
//!
//! What a removal freed is measured, never assumed. Docker prints the total of a build cache prune
//! itself. For the other kinds the size Docker reported for the object right before the removal
//! counts only when a fresh listing right after it no longer holds the object. An image that only
//! lost one of several tags is still held and freed nothing. When the listing after the removal
//! cannot be read the freed size stays unknown instead of being guessed. Docker prints sizes with
//! four significant digits, so a measured size is that precise.

use super::{
    docker::{self, parse_size},
    engine::{CleanupExecutor, ExecError, Probe, Selection},
    model::{Resource, ResourceKind},
};
use crate::engine_access::{Access, DockerEngine};
use std::collections::BTreeMap;

const MAX_REFERENCE_CHARS: usize = 255;
const MIN_CACHE_ID_CHARS: usize = 20;
const MAX_CACHE_ID_CHARS: usize = 64;
const SHA256_PREFIX: &str = "sha256:";
const HEX_ID_LEN: usize = 64;
const TOTAL_PREFIX: &str = "Total:";

fn failed(message: &str, retryable: bool) -> ExecError {
    ExecError::Failed {
        message: message.to_owned(),
        retryable,
    }
}

fn invalid_target() -> ExecError {
    failed(
        "the selected target is not a valid Docker object name",
        false,
    )
}

fn is_hex_id(text: &str) -> bool {
    let digits = text.strip_prefix(SHA256_PREFIX).unwrap_or(text);
    digits.len() == HEX_ID_LEN && digits.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_reference(text: &str) -> bool {
    let mut characters = text.chars();
    characters
        .next()
        .is_some_and(|first| first.is_ascii_alphanumeric())
        && text.len() <= MAX_REFERENCE_CHARS
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '/' | '@'))
}

fn is_volume_name(text: &str) -> bool {
    is_reference(text) && !text.contains(['/', ':', '@'])
}

fn is_cache_id(text: &str) -> bool {
    (MIN_CACHE_ID_CHARS..=MAX_CACHE_ID_CHARS).contains(&text.len())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
}

fn arguments(prefix: &[&str], target: &str, valid: bool) -> Result<Vec<String>, ExecError> {
    if !valid {
        return Err(invalid_target());
    }
    let mut args: Vec<String> = prefix.iter().map(|part| (*part).to_owned()).collect();
    args.push(target.to_owned());
    Ok(args)
}

/// The exact command that removes the selected object.
fn removal_arguments(item: &Selection) -> Result<Vec<String>, ExecError> {
    match item.kind {
        ResourceKind::Image => arguments(&["image", "rm"], &item.name, is_reference(&item.name)),
        ResourceKind::DanglingLayer => {
            arguments(&["image", "rm"], &item.instance, is_hex_id(&item.instance))
        }
        ResourceKind::Volume => arguments(
            &["volume", "rm"],
            &item.instance,
            is_volume_name(&item.instance),
        ),
        ResourceKind::StoppedContainer => arguments(
            &["container", "rm"],
            &item.instance,
            is_hex_id(&item.instance),
        ),
        ResourceKind::BuildCache => {
            if !is_cache_id(&item.instance) {
                return Err(invalid_target());
            }
            Ok(["builder", "prune", "--force", "--filter"]
                .into_iter()
                .map(str::to_owned)
                .chain([format!("id={}", item.instance)])
                .collect())
        }
        ResourceKind::UnusedClaim | ResourceKind::FinishedPod | ResourceKind::SystemLog => {
            Err(ExecError::Unsupported)
        }
    }
}

fn freed_bytes(output: &str) -> Option<u64> {
    output
        .lines()
        .find_map(|line| line.trim().strip_prefix(TOTAL_PREFIX))
        .and_then(parse_size)
}

const fn holds_image_layers(kind: ResourceKind) -> bool {
    match kind {
        ResourceKind::Image | ResourceKind::DanglingLayer => true,
        ResourceKind::Volume
        | ResourceKind::BuildCache
        | ResourceKind::StoppedContainer
        | ResourceKind::UnusedClaim
        | ResourceKind::FinishedPod
        | ResourceKind::SystemLog => false,
    }
}

fn is_same_object(resource: &Resource, item: &Selection) -> bool {
    resource.instance == item.instance
        && (resource.kind == item.kind
            || (holds_image_layers(resource.kind) && holds_image_layers(item.kind)))
}

fn reclaimed(printed: Option<u64>, expected: Option<u64>, gone: Option<bool>) -> Option<u64> {
    match (printed, gone) {
        (Some(total), _) => Some(total),
        (None, Some(true)) => expected,
        (None, Some(false)) => Some(0),
        (None, None) => None,
    }
}

/// Removes Docker objects of the local daemon.
pub(crate) struct DockerExecutor {
    engine: DockerEngine,
    snapshot: Option<BTreeMap<String, Resource>>,
}

impl DockerExecutor {
    /// Connects to the local daemon.
    pub(crate) fn connect() -> Result<Self, Access> {
        Ok(Self {
            engine: DockerEngine::connect()?,
            snapshot: None,
        })
    }

    fn current(&mut self, id: &str) -> Result<Option<&Resource>, ExecError> {
        if self.snapshot.is_none() {
            let usage = docker::read_usage(&self.engine)
                .map_err(|_| failed("the Docker daemon could not be read", true))?;
            self.snapshot = Some(
                docker::resources(&usage)
                    .into_iter()
                    .map(|resource| (resource.id.clone(), resource))
                    .collect(),
            );
        }
        Ok(self.snapshot.as_ref().and_then(|snapshot| snapshot.get(id)))
    }

    /// Whether a fresh listing no longer holds the object, or `None` when it cannot be read. The
    /// listing stays the snapshot of the next item, which needs a read after this removal anyway.
    fn is_gone(&mut self, item: &Selection) -> Option<bool> {
        self.current(&item.id).ok()?;
        let snapshot = self.snapshot.as_ref()?;
        Some(
            !snapshot
                .values()
                .any(|resource| is_same_object(resource, item)),
        )
    }
}

impl CleanupExecutor for DockerExecutor {
    fn probe(&mut self, item: &Selection) -> Result<Probe, ExecError> {
        if !item.kind.executable() {
            return Err(ExecError::Unsupported);
        }
        Ok(match self.current(&item.id)? {
            Some(resource) if resource.instance == item.instance => Probe::Present {
                in_use: resource.in_use,
                estimated_bytes: resource.estimated_bytes,
            },
            _ => Probe::Missing,
        })
    }

    fn remove(&mut self, item: &Selection) -> Result<Option<u64>, ExecError> {
        let args = removal_arguments(item)?;
        let expected = self
            .current(&item.id)?
            .and_then(|resource| resource.estimated_bytes);
        self.snapshot = None;
        let parts: Vec<&str> = args.iter().map(String::as_str).collect();
        let output = self
            .engine
            .run_heavy(&parts)
            .map_err(|_| failed("Docker refused or did not finish the removal", true))?;
        Ok(reclaimed(
            freed_bytes(&output),
            expected,
            self.is_gone(item),
        ))
    }
}

#[cfg(test)]
mod tests;
