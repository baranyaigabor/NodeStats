//! The hand-over of power readings from the sample collector to the section.
//!
//! The collector integrates every power reading into an energy estimate and publishes the latest
//! readings here after each sample. The section provider runs on its own thread and reads the
//! latest publication. A process-wide ledger is used because the collector and the section
//! registry are created separately.

use super::classify::{Kind, classify};
use crate::metrics::Metric;
use std::{
    sync::{Mutex, OnceLock},
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use time::OffsetDateTime;

/// The most readings a publication keeps.
pub(super) const MAX_READINGS: usize = 64;
const POWER_UNIT: &str = "W";

/// A power reading with the energy estimate integrated from it.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Reading {
    pub(super) key: String,
    pub(super) label: String,
    pub(super) kind: Kind,
    pub(super) watts: Option<f64>,
    pub(super) energy_wh: Option<f64>,
    pub(super) reason: Option<&'static str>,
}

/// The readings of one sample.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Observation {
    pub(super) at: OffsetDateTime,
    pub(super) readings: Vec<Reading>,
    pub(super) truncated: bool,
}

/// Turns the watt metrics of a sample into readings. `energy` gives the integrated watt hours of a
/// metric key.
pub(super) fn readings(
    metrics: &[Metric],
    energy: impl Fn(&str) -> Option<f64>,
) -> (Vec<Reading>, bool) {
    let mut readings: Vec<Reading> = metrics
        .iter()
        .filter(|metric| metric.unit == POWER_UNIT)
        .map(|metric| Reading {
            key: metric.key.clone(),
            label: metric.label.clone(),
            kind: classify(&metric.key, &metric.label, metric.scope),
            watts: metric.value,
            energy_wh: metric.value.and_then(|_| energy(&metric.key)),
            reason: metric.reason,
        })
        .collect();
    readings.sort_by(|left, right| left.key.cmp(&right.key));
    let truncated = readings.len() > MAX_READINGS;
    readings.truncate(MAX_READINGS);
    (readings, truncated)
}

/// The latest publication and the identity of this process run.
pub(crate) struct Ledger {
    epoch: String,
    latest: Option<(Instant, Observation)>,
}

impl Ledger {
    pub(super) fn new(epoch: String) -> Self {
        Self {
            epoch,
            latest: None,
        }
    }

    /// Replaces the latest publication.
    pub(super) fn publish(&mut self, at: Instant, observation: Observation) {
        self.latest = Some((at, observation));
    }

    /// The latest publication and how long ago it was made, or `None` before the first one.
    pub(super) fn latest(&self, now: Instant) -> Option<(std::time::Duration, &Observation)> {
        let (at, observation) = self.latest.as_ref()?;
        Some((now.saturating_duration_since(*at), observation))
    }

    /// The identity of the counters of this run. It differs after every restart, so a consumer
    /// never subtracts a counter of a previous run.
    pub(super) fn epoch(&self) -> &str {
        &self.epoch
    }
}

fn process_epoch() -> String {
    let started = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis());
    format!("{started:x}-{:x}", std::process::id())
}

/// The ledger of this process.
pub(crate) fn global() -> &'static Mutex<Ledger> {
    static LEDGER: OnceLock<Mutex<Ledger>> = OnceLock::new();
    LEDGER.get_or_init(|| Mutex::new(Ledger::new(process_epoch())))
}
