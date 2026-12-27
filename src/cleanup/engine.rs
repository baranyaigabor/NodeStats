//! The cleanup engine: removes exactly the objects a user selected, one result per item.
//!
//! Right before it acts the engine asks the executor for the current state of every selection. An
//! object that is gone, was recreated, or became used since the inventory is skipped, never removed.
//! A dry run goes through the same validation and removes nothing. A failure is kept per item, and
//! [`retry`] runs only the items that failed in a way that may pass the next time, up to
//! [`MAX_ATTEMPTS`] attempts per item.

use super::model::{Resource, ResourceKind};
use crate::engine_access::bounded;
use serde::Serialize;
use std::{
    collections::BTreeSet,
    fmt,
    sync::atomic::{AtomicBool, Ordering},
};

/// The most items one job may select.
pub(crate) const MAX_ITEMS: usize = 200;
/// The most attempts one item gets over the first run and its retries.
pub(crate) const MAX_ATTEMPTS: u32 = 3;
const MAX_MESSAGE_CHARS: usize = 300;

/// One object a user selected from the inventory.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Selection {
    pub id: String,
    pub kind: ResourceKind,
    pub name: String,
    pub instance: String,
}

impl From<&Resource> for Selection {
    fn from(resource: &Resource) -> Self {
        Self {
            id: resource.id.clone(),
            kind: resource.kind,
            name: resource.name.clone(),
            instance: resource.instance.clone(),
        }
    }
}

/// A job: the approved selections and whether to only simulate them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Request {
    pub items: Vec<Selection>,
    pub dry_run: bool,
}

/// Why a job is refused before anything runs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum RequestError {
    /// Nothing was selected.
    Empty,
    /// More than [`MAX_ITEMS`] items were selected.
    TooMany,
    /// The same id was selected twice.
    Duplicate(String),
}

impl fmt::Display for RequestError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => formatter.write_str("no item is selected"),
            Self::TooMany => write!(formatter, "more than {MAX_ITEMS} items are selected"),
            Self::Duplicate(id) => write!(formatter, "the item {id} is selected twice"),
        }
    }
}

/// The current state of a selected object.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Probe {
    /// The object does not exist any more, or the name now belongs to another object.
    Missing,
    /// The object exists as selected.
    Present {
        in_use: bool,
        estimated_bytes: Option<u64>,
    },
    /// The object carries the `nodestats.cleanup=keep` label and must never be removed.
    Protected { reason: String },
}

/// Why an executor could not probe or remove an item.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ExecError {
    /// The executor cannot act on this kind of object.
    Unsupported,
    /// The object is protected by a keep label and must never be removed.
    Protected { message: String },
    /// The attempt failed. `retryable` tells whether a later attempt may pass.
    Failed { message: String, retryable: bool },
}

/// The driver that knows the engine behind the objects.
pub(crate) trait CleanupExecutor {
    /// The current state of the selected object, read fresh.
    fn probe(&mut self, item: &Selection) -> Result<Probe, ExecError>;

    /// Removes exactly the selected object and returns the bytes it freed, when known.
    fn remove(&mut self, item: &Selection) -> Result<Option<u64>, ExecError>;

    /// For dry-run bundle simulation: returns the stopped container holder ids for an `in_use`
    /// image or volume when no running container holds it. Returns `None` otherwise.
    fn stopped_holders(&mut self, _item: &Selection) -> Option<Vec<String>> {
        None
    }

    /// Verifies that an object that was previously probed as `in_use` is not protected by a keep
    /// label before simulating its removal in a dry run.
    fn ensure_unprotected(&mut self, _item: &Selection) -> Result<(), ExecError> {
        Ok(())
    }
}

/// What happened to one item.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Status {
    Removed,
    WouldRemove,
    SkippedInUse,
    SkippedMissing,
    Unsupported,
    Failed,
    Cancelled,
}

/// The result of one item. Retries replace it and raise `attempts`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ItemResult {
    pub id: String,
    pub kind: ResourceKind,
    pub status: Status,
    pub attempts: u32,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reclaimed_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// The counts over the results of a job.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Totals {
    pub removed: u32,
    pub would_remove: u32,
    pub skipped_in_use: u32,
    pub skipped_missing: u32,
    pub unsupported: u32,
    pub failed: u32,
    pub cancelled: u32,
    pub reclaimed_bytes: u64,
}

/// The per-item results of a job and their totals.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Outcome {
    pub dry_run: bool,
    pub results: Vec<ItemResult>,
    pub totals: Totals,
}

impl Outcome {
    fn new(dry_run: bool, results: Vec<ItemResult>) -> Self {
        let mut totals = Totals::default();
        for result in &results {
            let counter = match result.status {
                Status::Removed => &mut totals.removed,
                Status::WouldRemove => &mut totals.would_remove,
                Status::SkippedInUse => &mut totals.skipped_in_use,
                Status::SkippedMissing => &mut totals.skipped_missing,
                Status::Unsupported => &mut totals.unsupported,
                Status::Failed => &mut totals.failed,
                Status::Cancelled => &mut totals.cancelled,
            };
            *counter += 1;
            if result.status == Status::Removed {
                totals.reclaimed_bytes += result.reclaimed_bytes.unwrap_or(0);
            }
        }
        Self {
            dry_run,
            results,
            totals,
        }
    }

    /// The ids of the items a [`retry`] would run again.
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "a retry is a new command with the failed items, the agent keeps no earlier outcome"
        )
    )]
    pub(crate) fn retryable_ids(&self) -> Vec<&str> {
        self.results
            .iter()
            .filter(|result| is_retryable(result))
            .map(|result| result.id.as_str())
            .collect()
    }
}

#[cfg_attr(
    not(test),
    expect(
        dead_code,
        reason = "a retry is a new command with the failed items, the agent keeps no earlier outcome"
    )
)]
fn is_retryable(result: &ItemResult) -> bool {
    result.status == Status::Failed && result.retryable && result.attempts < MAX_ATTEMPTS
}

fn validate(request: &Request) -> Result<(), RequestError> {
    if request.items.is_empty() {
        return Err(RequestError::Empty);
    }
    if request.items.len() > MAX_ITEMS {
        return Err(RequestError::TooMany);
    }
    let mut seen = BTreeSet::new();
    for item in &request.items {
        if !seen.insert(item.id.as_str()) {
            return Err(RequestError::Duplicate(item.id.clone()));
        }
    }
    Ok(())
}

fn result(item: &Selection, status: Status, attempts: u32, message: Option<&str>) -> ItemResult {
    ItemResult {
        id: item.id.clone(),
        kind: item.kind,
        status,
        attempts,
        retryable: false,
        estimated_bytes: None,
        reclaimed_bytes: None,
        message: message.map(|text| bounded(text, MAX_MESSAGE_CHARS)),
    }
}

fn failure(item: &Selection, error: ExecError, attempts: u32) -> ItemResult {
    match error {
        ExecError::Unsupported => result(
            item,
            Status::Unsupported,
            attempts,
            Some("this kind of object cannot be removed here"),
        ),
        ExecError::Protected { message } => ItemResult {
            retryable: false,
            ..result(item, Status::Failed, attempts, Some(&message))
        },
        ExecError::Failed { message, retryable } => ItemResult {
            retryable: retryable && attempts < MAX_ATTEMPTS,
            ..result(item, Status::Failed, attempts, Some(&message))
        },
    }
}

fn remove(
    executor: &mut dyn CleanupExecutor,
    item: &Selection,
    attempts: u32,
    estimated_bytes: Option<u64>,
) -> ItemResult {
    match executor.remove(item) {
        Ok(reclaimed_bytes) => ItemResult {
            estimated_bytes,
            reclaimed_bytes,
            ..result(item, Status::Removed, attempts, None)
        },
        Err(ExecError::Failed { message, retryable }) => match executor.probe(item) {
            Ok(Probe::Missing) => result(
                item,
                Status::SkippedMissing,
                attempts,
                Some("it disappeared while it was being removed"),
            ),
            Ok(Probe::Present { in_use: true, .. }) => result(
                item,
                Status::SkippedInUse,
                attempts,
                Some("it became used while it was being removed"),
            ),
            _ => failure(item, ExecError::Failed { message, retryable }, attempts),
        },
        Err(error) => failure(item, error, attempts),
    }
}

fn process(
    executor: &mut dyn CleanupExecutor,
    item: &Selection,
    dry_run: bool,
    attempts: u32,
    simulated_removed: &mut BTreeSet<String>,
) -> ItemResult {
    let probe = match executor.probe(item) {
        Ok(probe) => probe,
        Err(error) => return failure(item, error, attempts),
    };
    match probe {
        Probe::Missing => result(
            item,
            Status::SkippedMissing,
            attempts,
            Some("it no longer exists as it was selected"),
        ),
        Probe::Protected { reason } => ItemResult {
            retryable: false,
            ..result(item, Status::Failed, attempts, Some(&reason))
        },
        Probe::Present {
            in_use: true,
            estimated_bytes,
        } if dry_run
            && executor.stopped_holders(item).is_some_and(|holders| {
                !holders.is_empty() && holders.iter().all(|id| simulated_removed.contains(id))
            }) =>
        {
            if let Err(error) = executor.ensure_unprotected(item) {
                return failure(item, error, attempts);
            }
            ItemResult {
                estimated_bytes,
                ..result(item, Status::WouldRemove, attempts, None)
            }
        }
        Probe::Present { in_use: true, .. } => {
            result(item, Status::SkippedInUse, attempts, Some("it is used now"))
        }
        Probe::Present {
            in_use: false,
            estimated_bytes,
        } if dry_run => {
            if item.kind == ResourceKind::StoppedContainer {
                simulated_removed.insert(item.id.clone());
            }
            ItemResult {
                estimated_bytes,
                ..result(item, Status::WouldRemove, attempts, None)
            }
        }
        Probe::Present {
            in_use: false,
            estimated_bytes,
        } => remove(executor, item, attempts, estimated_bytes),
    }
}

fn cancelled(item: &Selection, attempts: u32) -> ItemResult {
    result(
        item,
        Status::Cancelled,
        attempts,
        Some("the job was cancelled"),
    )
}

/// Dependency execution rank: stopped containers, then images (and dangling layers), then volumes,
/// then build cache, then read-only/other kinds.
pub(crate) const fn execution_order(kind: ResourceKind) -> u8 {
    match kind {
        ResourceKind::StoppedContainer => 0,
        ResourceKind::Image | ResourceKind::DanglingLayer => 1,
        ResourceKind::Volume => 2,
        ResourceKind::BuildCache => 3,
        ResourceKind::UnusedClaim | ResourceKind::FinishedPod | ResourceKind::SystemLog => 4,
    }
}

/// Runs a job. Items run in dependency order (stopped containers, images, volumes, build cache),
/// preserving relative order within each kind. After `cancel` is set the remaining items are
/// reported as cancelled and nothing more is removed.
pub(crate) fn run(
    executor: &mut dyn CleanupExecutor,
    request: &Request,
    cancel: &AtomicBool,
) -> Result<Outcome, RequestError> {
    validate(request)?;
    let mut ordered: Vec<&Selection> = request.items.iter().collect();
    ordered.sort_by_key(|item| execution_order(item.kind));
    let mut simulated_removed = BTreeSet::new();
    let results = ordered
        .into_iter()
        .map(|item| {
            if cancel.load(Ordering::SeqCst) {
                cancelled(item, 0)
            } else {
                process(executor, item, request.dry_run, 1, &mut simulated_removed)
            }
        })
        .collect();
    Ok(Outcome::new(request.dry_run, results))
}

#[cfg_attr(
    not(test),
    expect(
        dead_code,
        reason = "a retry is a new command with the failed items, the agent keeps no earlier outcome"
    )
)]
fn retry_item(
    executor: &mut dyn CleanupExecutor,
    item: &Selection,
    previous: &Outcome,
    cancel: &AtomicBool,
    simulated_removed: &mut BTreeSet<String>,
) -> ItemResult {
    let earlier = previous.results.iter().find(|result| result.id == item.id);
    match earlier {
        Some(earlier) if !is_retryable(earlier) || cancel.load(Ordering::SeqCst) => earlier.clone(),
        None if cancel.load(Ordering::SeqCst) => cancelled(item, 0),
        _ => process(
            executor,
            item,
            previous.dry_run,
            earlier.map_or(1, |result| result.attempts + 1),
            simulated_removed,
        ),
    }
}

/// Runs the failed, retryable items of `previous` again. Every other result is kept as it was, and
/// so is a failed one when the job is cancelled before its turn.
#[cfg_attr(
    not(test),
    expect(
        dead_code,
        reason = "a retry is a new command with the failed items, the agent keeps no earlier outcome"
    )
)]
pub(crate) fn retry(
    executor: &mut dyn CleanupExecutor,
    request: &Request,
    previous: &Outcome,
    cancel: &AtomicBool,
) -> Result<Outcome, RequestError> {
    validate(request)?;
    let mut ordered: Vec<&Selection> = request.items.iter().collect();
    ordered.sort_by_key(|item| execution_order(item.kind));
    let mut simulated_removed = BTreeSet::new();
    let results = ordered
        .into_iter()
        .map(|item| retry_item(executor, item, previous, cancel, &mut simulated_removed))
        .collect();
    Ok(Outcome::new(previous.dry_run, results))
}

#[cfg(test)]
mod tests;
