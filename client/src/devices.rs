//! Volumes and temperature sensors as a fast tier provider.
//!
//! They live in their own slot because refreshing a volume list can block on an unresponsive
//! network mount. The CPU, memory and network readings of the same sample never wait for it.

use crate::{
    metrics::{Metric, id},
    scheduler::{Context, Provider},
};
use std::time::Instant;
use sysinfo::{Components, Disks};

const MIN_PLAUSIBLE_TEMPERATURE: f32 = -100.;
const MAX_PLAUSIBLE_TEMPERATURE: f32 = 250.;
const WORKLOAD_VOLUME: &str = "/";

/// Collects volume usage, volume throughput and temperatures.
pub struct Devices {
    disks: Disks,
    temps: Components,
    previous: Option<Instant>,
    workload: bool,
}

impl Devices {
    /// Creates the provider. A workload agent only reports its backing filesystem.
    pub fn new(workload: bool) -> Self {
        Self {
            disks: Disks::new_with_refreshed_list(),
            temps: Components::new_with_refreshed_list(),
            previous: None,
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
    fn collect(&mut self, _context: &Context) -> Vec<Metric> {
        let now = Instant::now();
        let seconds = self
            .previous
            .map(|previous| now.duration_since(previous).as_secs_f64().max(0.001));
        self.previous = Some(now);
        self.disks.refresh(true);
        self.temps.refresh(true);
        let mut rows = self.volumes(seconds);
        rows.extend(self.temperatures());
        rows
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::Tier;
    use std::time::Duration;

    fn context() -> Context {
        Context {
            tier: Tier::Fast,
            interval: Duration::from_secs(1),
        }
    }

    #[test]
    fn the_first_collection_reports_usage_without_throughput() {
        let mut devices = Devices::new(false);
        let first = devices.collect(&context());
        assert!(first.iter().all(|row| row.unit != "B/s"));
        assert!(first.iter().all(|row| row.key != "storage.read"));
    }

    #[test]
    fn later_collections_report_throughput_for_every_volume() {
        let mut devices = Devices::new(false);
        devices.collect(&context());
        let second = devices.collect(&context());
        let volumes = second
            .iter()
            .filter(|row| row.key.ends_with(".capacity"))
            .count();
        let reads = second
            .iter()
            .filter(|row| row.key.ends_with(".read"))
            .count();
        assert_eq!(reads, volumes);
    }

    #[test]
    fn a_workload_agent_never_reports_throughput_or_foreign_volumes() {
        let mut devices = Devices::new(true);
        devices.collect(&context());
        let rows = devices.collect(&context());
        assert!(rows.iter().all(|row| row.unit != "B/s"));
        assert!(
            rows.iter()
                .filter(|row| row.group == "storage")
                .all(|row| row.scope == "backing filesystem")
        );
    }
}
