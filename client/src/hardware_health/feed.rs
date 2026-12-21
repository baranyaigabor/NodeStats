//! The metric rows the health report reads from the sampler.
//!
//! SMART, fan and temperature readings already exist as metrics of the sampler. The sampler
//! publishes the rows once per sample and the slow tier health provider reads the latest copy, so
//! the report never runs `smartctl` or reads a sensor a second time.

use crate::{
    hardware::fans::{Fans, metrics as fan_metrics},
    metrics::Metric,
    smart,
};
use std::{
    sync::{Mutex, PoisonError},
    time::{Duration, Instant},
};

/// The key prefix of the SMART rows.
pub(crate) const SMART_PREFIX: &str = "storage.smart.";
/// The key prefix of the fan rows.
pub(crate) const FAN_PREFIX: &str = "fan.";
/// The key of the row that tells SMART collection runs on this agent.
pub(crate) const SMART_ENABLED_KEY: &str = "storage.smart.enabled";
/// The key of the row that carries the reason a drive scan produced no value.
pub(crate) const SMART_STATUS_KEY: &str = "storage.smart.status";
/// A published sample older than this is not used.
const MAX_AGE: Duration = Duration::from_secs(15 * 60);
/// Temperatures above this are sensor glitches and never decide a verdict.
const MAX_PLAUSIBLE_CELSIUS: f64 = 150.0;

/// The rows of one published sample that the health report needs.
#[derive(Clone, Debug, Default)]
pub(crate) struct Snapshot {
    pub(crate) smart: Vec<Metric>,
    pub(crate) fans: Vec<Metric>,
    pub(crate) hottest_celsius: Option<f64>,
    /// Whether the SMART provider has not finished its first scan yet.
    pub(crate) smart_pending: bool,
}

impl Snapshot {
    /// A snapshot that holds only the rows of a direct fan reading, for the time before the
    /// sampler has published its first sample.
    pub(crate) fn fans_only(fans: &Fans) -> Self {
        Self {
            fans: fan_metrics(fans),
            ..Self::default()
        }
    }

    /// Picks the rows the report needs out of the metrics of one sample.
    pub(crate) fn from_metrics(metrics: &[Metric]) -> Self {
        let mut snapshot = Self::default();
        for metric in metrics {
            if metric.key.starts_with(SMART_PREFIX) {
                if metric.key == SMART_STATUS_KEY && metric.reason == Some(smart::WAITING_REASON) {
                    snapshot.smart_pending = true;
                }
                snapshot.smart.push(metric.clone());
            } else if metric.key.starts_with(FAN_PREFIX) {
                snapshot.fans.push(metric.clone());
            }
            if metric.group == "temperature"
                && metric.unit == "°C"
                && let Some(value) = metric.value.filter(|v| *v <= MAX_PLAUSIBLE_CELSIUS)
            {
                snapshot.hottest_celsius = Some(
                    snapshot
                        .hottest_celsius
                        .map_or(value, |hottest| hottest.max(value)),
                );
            }
        }
        snapshot
    }
}

static FEED: Mutex<Option<(Instant, Snapshot)>> = Mutex::new(None);

/// Publishes the metrics of one sample for the health report.
pub(crate) fn publish(metrics: &[Metric]) {
    let snapshot = Snapshot::from_metrics(metrics);
    *FEED.lock().unwrap_or_else(PoisonError::into_inner) = Some((Instant::now(), snapshot));
}

/// The latest published rows, or `None` while nothing recent was published.
pub(crate) fn latest() -> Option<Snapshot> {
    let guard = FEED.lock().unwrap_or_else(PoisonError::into_inner);
    let (at, snapshot) = guard.as_ref()?;
    (at.elapsed() <= MAX_AGE).then(|| snapshot.clone())
}

/// Whether a recent sample was published and its SMART rows hold the result of a finished scan, so
/// a report collected now would not call the drives unchecked only because the agent just started.
pub(crate) fn ready() -> bool {
    latest().is_some_and(|snapshot| !snapshot.smart_pending)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn metric(key: &str, group: &'static str, unit: &'static str, value: f64) -> Metric {
        Metric::new(key, key, group, unit, value, "host")
    }

    #[test]
    fn the_snapshot_keeps_smart_and_fan_rows_and_the_hottest_sensor() {
        let metrics = vec![
            metric("cpu.usage", "cpu", "%", 12.0),
            metric("storage.smart.abc.health", "storage", "bool", 1.0),
            metric("fan.0.rpm", "temperature", "RPM", 1300.0),
            metric("temperature.sensor.a", "temperature", "°C", 51.0),
            metric("temperature.sensor.b", "temperature", "°C", 73.5),
            metric("temperature.sensor.glitch", "temperature", "°C", 900.0),
        ];
        let snapshot = Snapshot::from_metrics(&metrics);
        assert_eq!(snapshot.smart.len(), 1);
        assert_eq!(snapshot.fans.len(), 1);
        assert_eq!(snapshot.hottest_celsius, Some(73.5));
    }

    #[test]
    fn a_sample_waiting_for_the_first_smart_scan_is_pending() {
        let waiting = Metric::missing(
            SMART_STATUS_KEY,
            "Drive health",
            "storage",
            "bool",
            "physical drive",
            smart::WAITING_REASON,
        );
        assert!(Snapshot::from_metrics(&[waiting]).smart_pending);
        let denied = Metric::missing(
            SMART_STATUS_KEY,
            "Drive health",
            "storage",
            "bool",
            "physical drive",
            "Access to the physical drives was denied.",
        );
        assert!(!Snapshot::from_metrics(&[denied]).smart_pending);
        assert!(!Snapshot::from_metrics(&[metric("cpu.usage", "cpu", "%", 1.0)]).smart_pending);
    }

    #[test]
    fn a_sample_without_a_temperature_has_no_hottest_value() {
        let snapshot = Snapshot::from_metrics(&[metric("cpu.usage", "cpu", "%", 1.0)]);
        assert_eq!(snapshot.hottest_celsius, None);
    }

    #[test]
    fn a_direct_fan_reading_becomes_a_snapshot_without_smart_rows() {
        let snapshot = Snapshot::fans_only(&Fans::NoFan);
        assert!(snapshot.smart.is_empty());
        assert!(
            snapshot
                .fans
                .iter()
                .any(|row| row.key == "fan.count" && row.value == Some(0.0))
        );
    }
}
