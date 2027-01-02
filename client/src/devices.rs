//! Volumes and temperature sensors as a fast tier provider.
//!
//! They live in their own slot because refreshing a volume list can block on an unresponsive
//! network mount. The CPU, memory and network readings of the same sample never wait for it.

use crate::{
    metrics::{Metric, id},
    scheduler::{Context, Provider},
};
use std::time::{Duration, Instant};
use sysinfo::{Components, Disks};

const MIN_PLAUSIBLE_TEMPERATURE: f32 = -100.;
const MAX_PLAUSIBLE_TEMPERATURE: f32 = 250.;
const WORKLOAD_VOLUME: &str = "/";
const MIN_REFRESH_SPACING: Duration = Duration::from_millis(250);
const FULL_REFRESH_INTERVAL: Duration = Duration::from_secs(20);

/// Collects volume usage, volume throughput and temperatures.
pub struct Devices {
    disks: Disks,
    temps: Components,
    previous: Option<Instant>,
    last_full_refresh: Instant,
    latest: Vec<Metric>,
    workload: bool,
}

impl Devices {
    /// Creates the provider. A workload agent only reports its backing filesystem.
    pub fn new(workload: bool) -> Self {
        Self {
            disks: Disks::new_with_refreshed_list(),
            temps: Components::new_with_refreshed_list(),
            previous: None,
            last_full_refresh: Instant::now(),
            latest: Vec::new(),
            workload,
        }
    }

    fn volumes(&self, seconds: Option<f64>) -> Vec<Metric> {
        let mut rows = Vec::new();
        let mut disks = self
            .disks
            .list()
            .iter()
            .filter(|d| d.total_space() > 0)
            .collect::<Vec<_>>();
        disks.sort_by_key(|d| d.mount_point());
        for disk in disks {
            let mount = disk.mount_point().to_string_lossy();
            if self.workload && mount != WORKLOAD_VOLUME {
                continue;
            }
            let k = id(&mount);
            let label = if mount == WORKLOAD_VOLUME {
                "Root volume"
            } else {
                mount.as_ref()
            };
            let total = disk.total_space();
            let used = total.saturating_sub(disk.available_space());
            let scope = if self.workload {
                "backing filesystem"
            } else {
                "volume"
            };
            for (field, unit, value) in [
                ("usage", "%", 100.0 * used as f64 / total as f64),
                ("used", "B", used as f64),
                ("capacity", "B", total as f64),
            ] {
                rows.push(Metric::new(
                    format!("storage.{k}.{field}"),
                    format!("{label} {field}"),
                    "storage",
                    unit,
                    value,
                    scope,
                ));
            }
            if let (false, Some(seconds)) = (self.workload, seconds) {
                for (field, bytes) in [
                    ("read", disk.usage().read_bytes),
                    ("write", disk.usage().written_bytes),
                ] {
                    rows.push(Metric::new(
                        format!("storage.{k}.{field}"),
                        format!("{label} {field}"),
                        "storage",
                        "B/s",
                        bytes as f64 / seconds,
                        scope,
                    ));
                }
            }
        }
        rows
    }

    fn temperatures(&self) -> Vec<Metric> {
        self.temps
            .list()
            .iter()
            .filter_map(|component| {
                let value = component.temperature().filter(|v| {
                    v.is_finite()
                        && *v > MIN_PLAUSIBLE_TEMPERATURE
                        && *v < MAX_PLAUSIBLE_TEMPERATURE
                })?;
                Some(Metric::new(
                    format!("temperature.{}", id(component.label())),
                    component.label(),
                    "temperature",
                    "°C",
                    value as f64,
                    "host",
                ))
            })
            .collect()
    }
}

impl Provider for Devices {
    type Output = Vec<Metric>;

    /// The first collection only primes the byte counters, so it reports usage but no throughput.
    /// Collections closer than the refresh spacing, measured from the end of the previous refresh,
    /// repeat the previous rows, because refreshing the volume list more often is costly and would
    /// make the throughput inconsistent.
    fn collect(&mut self, _context: &Context) -> Vec<Metric> {
        if self
            .previous
            .is_some_and(|previous| previous.elapsed() < MIN_REFRESH_SPACING)
        {
            return self.latest.clone();
        }
        let full_refresh = self.last_full_refresh.elapsed() >= FULL_REFRESH_INTERVAL;
        self.disks.refresh(full_refresh);
        self.temps.refresh(full_refresh);
        if full_refresh {
            self.last_full_refresh = Instant::now();
        }
        let refreshed = Instant::now();
        let seconds = self
            .previous
            .map(|previous| refreshed.duration_since(previous).as_secs_f64().max(0.001));
        self.previous = Some(refreshed);
        let mut rows = self.volumes(seconds);
        rows.extend(self.temperatures());
        self.latest.clone_from(&rows);
        rows
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    fn context() -> Context {
        Context {
            interval: Duration::from_secs(1),
        }
    }

    fn settle() {
        thread::sleep(MIN_REFRESH_SPACING + Duration::from_millis(20));
    }

    fn keys(rows: &[Metric]) -> Vec<&str> {
        rows.iter().map(|row| row.key.as_str()).collect()
    }

    #[test]
    fn the_first_collection_reports_usage_without_throughput() {
        let mut devices = Devices::new(false);
        let first = devices.collect(&context());
        assert!(first.iter().all(|row| row.unit != "B/s"));
        assert!(first.iter().any(|row| row.key.ends_with(".capacity")));
    }

    #[test]
    fn later_collections_report_throughput_for_every_volume() {
        let mut devices = Devices::new(false);
        devices.collect(&context());
        settle();
        let second = devices.collect(&context());
        let volumes = second
            .iter()
            .filter(|row| row.key.ends_with(".capacity"))
            .count();
        let reads = second
            .iter()
            .filter(|row| row.key.ends_with(".read"))
            .count();
        assert!(volumes > 0);
        assert_eq!(reads, volumes);
    }

    #[test]
    fn collections_closer_than_the_refresh_spacing_repeat_the_previous_rows() {
        let mut devices = Devices::new(false);
        devices.collect(&context());
        settle();
        let refreshed = devices.collect(&context());
        let repeated = devices.collect(&context());
        assert_eq!(keys(&repeated), keys(&refreshed));
        assert_eq!(
            repeated.iter().map(|row| row.value).collect::<Vec<_>>(),
            refreshed.iter().map(|row| row.value).collect::<Vec<_>>()
        );
    }

    #[test]
    fn a_workload_agent_never_reports_throughput_or_foreign_volumes() {
        let mut devices = Devices::new(true);
        devices.collect(&context());
        settle();
        let rows = devices.collect(&context());
        assert!(rows.iter().all(|row| row.unit != "B/s"));
        assert!(
            rows.iter()
                .filter(|row| row.group == "storage")
                .all(|row| row.scope == "backing filesystem")
        );
    }
}
