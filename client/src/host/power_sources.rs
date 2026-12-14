//! The `powerSources` section: the power readings of the machine, one designated source and a
//! monotonic energy counter for it.
//!
//! Readings overlap: the power of a package contains the power of its cores, and the power of the
//! system contains both. Every source therefore carries an `overlap` marker, and a consumer sums
//! sources only when none of them overlaps another. One source is designated for the node by a
//! fixed order, system first, so the server accumulates a single series per node. Its `coverage`
//! tells whether it measures the whole machine.
//!
//! The energy counter is the trapezoid integral the collector already keeps for every power
//! reading, with its large-gap skip. It grows monotonically within a `counterEpoch`. The epoch
//! changes when the collector restarts and when another source becomes the designated one, because
//! the new counter starts from zero. A consumer must treat a changed epoch as a reset and never
//! subtract across epochs.

use crate::{
    metrics::Metric,
    scheduler::{Availability, Context, Tier},
    sections::SectionProvider,
};
use classify::Kind;
use ledger::{Ledger, Observation, Reading};
use serde::Serialize;
use serde_json::Value;
use std::{
    sync::{Mutex, PoisonError},
    time::{Duration, Instant},
};
use time::OffsetDateTime;

mod classify;
mod ledger;
#[cfg(test)]
mod tests;

/// The name of the section in a sample.
pub(crate) const SECTION: &str = "powerSources";
/// Readings older than this are not reported, so a stalled collector reads as unknown.
const MAX_AGE: Duration = Duration::from_secs(90);

/// Publishes the watt metrics of one sample for the section. `energy` gives the integrated watt
/// hours of a metric key.
pub(crate) fn publish(metrics: &[Metric], energy: impl Fn(&str) -> Option<f64>) {
    let (readings, truncated) = ledger::readings(metrics, energy);
    let observation = Observation {
        at: OffsetDateTime::now_utc(),
        readings,
        truncated,
    };
    ledger::global()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .publish(Instant::now(), observation);
}

/// How much of the machine a source measures.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Coverage {
    /// The whole machine.
    System,
    /// Only a part of the machine.
    Partial,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Source {
    key: String,
    kind: Kind,
    label: String,
    watts: f64,
    overlap: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Unavailable {
    key: String,
    kind: Kind,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Designated {
    key: String,
    kind: Kind,
    label: String,
    coverage: Coverage,
    watts: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    energy_wh: Option<f64>,
}

/// The payload of the section.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Payload {
    #[serde(skip_serializing_if = "Option::is_none")]
    counter_epoch: Option<String>,
    #[serde(with = "time::serde::rfc3339")]
    observed_at: OffsetDateTime,
    #[serde(skip_serializing_if = "Option::is_none")]
    designated: Option<Designated>,
    sources: Vec<Source>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unavailable: Vec<Unavailable>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    truncated: bool,
}

/// Picks the designated reading: the best kind, then `power.system.load` over its siblings, then
/// the smallest key, so the choice is stable between samples.
fn designate(readings: &[Reading]) -> Option<&Reading> {
    readings
        .iter()
        .filter(|reading| reading.watts.is_some_and(|watts| watts >= 0.))
        .filter_map(|reading| Some((reading.kind.priority()?, reading)))
        .min_by_key(|(priority, reading)| {
            (
                *priority,
                !reading.key.ends_with(".load"),
                reading.key.as_str(),
            )
        })
        .map(|(_, reading)| reading)
}

/// Builds the payload from one publication. `epoch` is the identity of the collector run.
fn payload(epoch: &str, observation: &Observation) -> Payload {
    let present: Vec<&Reading> = observation
        .readings
        .iter()
        .filter(|reading| reading.watts.is_some())
        .collect();
    let sources = present
        .iter()
        .map(|reading| Source {
            key: reading.key.clone(),
            kind: reading.kind,
            label: reading.label.clone(),
            watts: reading.watts.unwrap_or_default(),
            overlap: present
                .iter()
                .any(|other| other.key != reading.key && reading.kind.overlaps(other.kind)),
        })
        .collect();
    let unavailable = observation
        .readings
        .iter()
        .filter(|reading| reading.watts.is_none())
        .map(|reading| Unavailable {
            key: reading.key.clone(),
            kind: reading.kind,
            reason: reading.reason,
        })
        .collect();
    let designated = designate(&observation.readings);
    Payload {
        counter_epoch: designated.map(|reading| format!("{epoch}:{}", reading.key)),
        observed_at: observation.at,
        designated: designated.map(|reading| Designated {
            key: reading.key.clone(),
            kind: reading.kind,
            label: reading.label.clone(),
            coverage: if reading.kind == Kind::System {
                Coverage::System
            } else {
                Coverage::Partial
            },
            watts: reading.watts.unwrap_or_default(),
            energy_wh: reading.energy_wh,
        }),
        sources,
        unavailable,
        truncated: observation.truncated,
    }
}

/// The medium tier provider of the section.
pub(crate) struct PowerSources {
    ledger: &'static Mutex<Ledger>,
    availability: Availability,
}

impl PowerSources {
    /// Creates the provider over the process-wide ledger the collector publishes to.
    pub(crate) fn new() -> Self {
        Self::with_ledger(ledger::global())
    }

    fn with_ledger(ledger: &'static Mutex<Ledger>) -> Self {
        Self {
            ledger,
            availability: Availability::Available,
        }
    }

    fn report(&mut self, now: Instant) -> Option<Value> {
        let guard = self.ledger.lock().unwrap_or_else(PoisonError::into_inner);
        let (age, observation) = guard.latest(now)?;
        if age > MAX_AGE {
            return None;
        }
        let payload = payload(guard.epoch(), observation);
        drop(guard);
        if payload.sources.is_empty() && payload.unavailable.is_empty() {
            self.availability = Availability::Unsupported;
            return None;
        }
        self.availability = Availability::Available;
        serde_json::to_value(payload).ok()
    }
}

impl SectionProvider for PowerSources {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Medium
    }

    fn availability(&self) -> Availability {
        self.availability
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        self.report(Instant::now())
    }
}
