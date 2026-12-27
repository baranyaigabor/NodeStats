//! Volumes and temperature sensors as a fast tier provider.
//!
//! They live in their own slot because refreshing a volume list can block on an unresponsive
//! network mount. The CPU, memory and network readings of the same sample never wait for it.

use crate::{
    metrics::{Metric, id},
    scheduler::{Context, Provider},
    volume_drives::{Link, Mapping},
};
use std::time::{Duration, Instant};
use sysinfo::{Components, Disks};

const MIN_PLAUSIBLE_TEMPERATURE: f32 = -100.;
const MAX_PLAUSIBLE_TEMPERATURE: f32 = 250.;
const WORKLOAD_VOLUME: &str = "/";
const MIN_REFRESH_SPACING: Duration = Duration::from_millis(250);

/// How a volume row describes itself. A read-only mount, such as a disk image, is full by design and the disk
/// alert skips it. macOS seals its system volume read-only, but that volume shows how full the disk is.
fn volume_scope(workload: bool, read_only: bool, mount: &str, macos: bool) -> &'static str {
    if workload {
        "backing filesystem"
    } else if read_only && !(macos && mount == WORKLOAD_VOLUME) {
        "read-only volume"
    } else {
        "volume"
    }
}

/// Collects volume usage, volume throughput, temperatures and the physical drive of each volume.
pub struct Devices {
    disks: Disks,
    temps: Components,
    previous: Option<Instant>,
    latest: Readings,
    workload: bool,
    mapping: Mapping,
}

/// What one collection reports: the volume and temperature rows, and the physical drive each host volume
/// sits on. A workload agent reports no drive, because its drive readings are not collected.
#[derive(Clone, Default)]
pub struct Readings {
    pub(crate) rows: Vec<Metric>,
    pub(crate) links: Vec<Link>,
}

impl Devices {
    /// Creates the provider. A workload agent only reports its backing filesystem.
    pub fn new(workload: bool) -> Self {
        Self {
            disks: Disks::new_with_refreshed_list(),
            temps: Components::new_with_refreshed_list(),
            previous: None,
            latest: Readings::default(),
            workload,
            mapping: Mapping::default(),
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
            let scope = volume_scope(
                self.workload,
                disk.is_read_only(),
                &mount,
                cfg!(target_os = "macos"),
            );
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

    /// The mount points of the volumes with a capacity, as the volume rows name them. Sorted, so the same
    /// volumes always compare equal, whatever order the operating system lists them in.
    fn mounts(&self) -> Vec<String> {
        let mut mounts: Vec<String> = self
            .disks
            .list()
            .iter()
            .filter(|d| d.total_space() > 0)
            .map(|d| d.mount_point().to_string_lossy().into_owned())
            .collect();
        mounts.sort_unstable();
        mounts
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
    type Output = Readings;

    /// The first collection only primes the byte counters, so it reports usage but no throughput.
    /// Collections closer than the refresh spacing, measured from the end of the previous refresh,
    /// repeat the previous rows, because refreshing the volume list more often is costly and would
    /// make the throughput inconsistent. The drive of each volume is resolved only when the mount points
    /// change or its last answer is old, so it costs nothing on the other collections.
    fn collect(&mut self, _context: &Context) -> Readings {
        if self
            .previous
            .is_some_and(|previous| previous.elapsed() < MIN_REFRESH_SPACING)
        {
            return self.latest.clone();
        }
        self.disks.refresh(true);
        self.temps.refresh(true);
        let refreshed = Instant::now();
        let seconds = self
            .previous
            .map(|previous| refreshed.duration_since(previous).as_secs_f64().max(0.001));
        self.previous = Some(refreshed);
        let mut rows = self.volumes(seconds);
        rows.extend(self.temperatures());
        let links = if self.workload {
            Vec::new()
        } else {
            let mounts = self.mounts();
            self.mapping.links(&mounts, refreshed).to_vec()
        };
        self.latest = Readings { rows, links };
        self.latest.clone()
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

    fn rows(devices: &mut Devices) -> Vec<Metric> {
        devices.collect(&context()).rows
    }

    #[test]
    fn a_read_only_volume_says_so_except_the_sealed_macos_system_volume() {
        assert_eq!(volume_scope(false, false, "/data", false), "volume");
        assert_eq!(
            volume_scope(false, true, "/media/disc", false),
            "read-only volume"
        );
        assert_eq!(volume_scope(false, true, "/", false), "read-only volume");
        assert_eq!(volume_scope(false, true, "/", true), "volume");
        assert_eq!(
            volume_scope(false, true, "/Volumes/Example Installer", true),
            "read-only volume"
        );
        assert_eq!(volume_scope(true, true, "/", false), "backing filesystem");
    }

    #[test]
    fn the_first_collection_reports_usage_without_throughput() {
        let mut devices = Devices::new(false);
        let first = rows(&mut devices);
        assert!(first.iter().all(|row| row.unit != "B/s"));
        assert!(first.iter().any(|row| row.key.ends_with(".capacity")));
    }

    #[test]
    fn later_collections_report_throughput_for_every_volume() {
        let mut devices = Devices::new(false);
        rows(&mut devices);
        settle();
        let second = rows(&mut devices);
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
        rows(&mut devices);
        settle();
        let refreshed = rows(&mut devices);
        let repeated = rows(&mut devices);
        assert_eq!(keys(&repeated), keys(&refreshed));
        assert_eq!(
            repeated.iter().map(|row| row.value).collect::<Vec<_>>(),
            refreshed.iter().map(|row| row.value).collect::<Vec<_>>()
        );
    }

    #[test]
    fn a_workload_agent_never_reports_throughput_or_foreign_volumes() {
        let mut devices = Devices::new(true);
        rows(&mut devices);
        settle();
        let collected = devices.collect(&context());
        assert!(collected.links.is_empty());
        assert!(collected.rows.iter().all(|row| row.unit != "B/s"));
        assert!(
            collected
                .rows
                .iter()
                .filter(|row| row.group == "storage")
                .all(|row| row.scope == "backing filesystem")
        );
    }
}
