//! Timestamped storage for the latest collection of one provider.

use serde::Serialize;
use std::{
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};
use time::OffsetDateTime;

use super::tier::{Tier, Windows};

/// How trustworthy a section is right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Status {
    /// The latest collection is within the freshness window.
    Ok,
    /// The latest collection is older than the freshness window. Its `collectedAt` is unchanged.
    Stale,
    /// Nothing was ever collected.
    Unknown,
}

/// The metadata that accompanies a section on the wire.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SectionReport {
    pub tier: Tier,
    pub status: Status,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    pub collected_at: Option<OffsetDateTime>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
    pub interval_ms: u64,
}

/// The latest value of a provider together with its metadata.
#[derive(Debug)]
pub(crate) struct Reading<T> {
    /// `None` when nothing was collected yet or the value aged out of the retention window.
    pub value: Option<Arc<T>>,
    pub report: SectionReport,
}

#[derive(Debug)]
struct Stored<T> {
    value: Arc<T>,
    at: Instant,
    wall: OffsetDateTime,
}

/// The cell a worker writes and every reader shares.
#[derive(Debug)]
pub(crate) struct Slot<T> {
    stored: Mutex<Option<Stored<T>>>,
}

impl<T> Default for Slot<T> {
    fn default() -> Self {
        Self {
            stored: Mutex::new(None),
        }
    }
}

impl<T> Slot<T> {
    fn lock(&self) -> MutexGuard<'_, Option<Stored<T>>> {
        self.stored.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Replaces the stored value with a collection that finished at `at` / `wall`.
    pub(crate) fn store(&self, value: T, at: Instant, wall: OffsetDateTime) {
        *self.lock() = Some(Stored {
            value: Arc::new(value),
            at,
            wall,
        });
    }

    /// Classifies the stored value against the windows at time `now`.
    pub(crate) fn read(
        &self,
        tier: Tier,
        partial: bool,
        interval: Duration,
        now: Instant,
    ) -> Reading<T> {
        let windows = tier.windows(interval);
        let interval_ms = u64::try_from(interval.as_millis()).unwrap_or(u64::MAX);
        let report = |status, collected_at| SectionReport {
            tier,
            status,
            collected_at,
            partial,
            interval_ms,
        };
        match &*self.lock() {
            None => Reading {
                value: None,
                report: report(Status::Unknown, None),
            },
            Some(stored) => {
                let age = now.saturating_duration_since(stored.at);
                Reading {
                    value: retained(&stored.value, age, windows),
                    report: report(status(age, windows), Some(stored.wall)),
                }
            }
        }
    }
}

fn status(age: Duration, windows: Windows) -> Status {
    if age <= windows.fresh {
        Status::Ok
    } else {
        Status::Stale
    }
}

fn retained<T>(value: &Arc<T>, age: Duration, windows: Windows) -> Option<Arc<T>> {
    (age <= windows.retain).then(|| Arc::clone(value))
}
