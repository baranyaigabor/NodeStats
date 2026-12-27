use crate::{
    config::Sampling,
    devices::{Devices, Readings as DeviceReadings},
    scheduler::{Handle, Registration, Scheduler, SectionReport, Tier},
    smart::{self, Smart},
    workloads::Discovery,
};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    time::{Duration, Instant},
};
use sysinfo::{Networks, System};
use time::OffsetDateTime;

#[derive(Clone, Debug, Serialize)]
pub struct Metric {
    pub key: String,
    pub label: String,
    pub group: &'static str,
    pub unit: &'static str,
    pub value: Option<f64>,
    pub scope: &'static str,
    #[serde(rename = "composeProject", skip_serializing_if = "Option::is_none")]
    pub compose_project: Option<String>,
    #[serde(rename = "composeService", skip_serializing_if = "Option::is_none")]
    pub compose_service: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}
impl Metric {
    pub fn new(
        key: impl Into<String>,
        label: impl Into<String>,
        group: &'static str,
        unit: &'static str,
        value: f64,
        scope: &'static str,
    ) -> Self {
        let mut label = label.into();
        let trimmed = label.trim();
        if trimmed.is_empty() {
            label = "Sensor".into();
        } else if trimmed.len() != label.len() || trimmed.len() > 160 {
            let mut utf16_length = 0;
            label = trimmed
                .chars()
                .take_while(|ch| {
                    utf16_length += ch.len_utf16();
                    utf16_length <= 160
                })
                .collect();
        }
        Self {
            key: key.into(),
            label,
            group,
            unit,
            value: value.is_finite().then_some(value),
            scope,
            compose_project: None,
            compose_service: None,
            reason: None,
        }
    }
    pub fn missing(
        key: &str,
        label: &str,
        group: &'static str,
        unit: &'static str,
        scope: &'static str,
        reason: &'static str,
    ) -> Self {
        Self {
            key: key.into(),
            label: label.into(),
            group,
            unit,
            value: None,
            scope,
            compose_project: None,
            compose_service: None,
            reason: Some(reason),
        }
    }
}
#[derive(Serialize)]
pub struct Sample {
    #[serde(with = "time::serde::rfc3339")]
    pub at: OffsetDateTime,
    pub metrics: Vec<Metric>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub sections: BTreeMap<&'static str, SectionReport>,
    /// The optional top-level sections of the registered section providers.
    #[serde(flatten)]
    pub extensions: BTreeMap<&'static str, Value>,
    #[cfg(target_os = "macos")]
    #[serde(skip)]
    pub(crate) metal_fps: Option<crate::macos::MetalFrameRate>,
}

/// A stable ASCII key for hardware paths, including Windows volume mount points.
pub fn id(s: &str) -> String {
    let mut hash = 2166136261u32;
    for b in s.bytes() {
        hash = (hash ^ b as u32).wrapping_mul(16777619);
    }
    format!("{hash:08x}")
}

/// Whether the clock the operating system library reports for a core is a measurement. On Apple
/// Silicon it is the nominal frequency of the fastest state, constant while the cores scale, so it
/// is not reported there until a real source exists.
const CORE_CLOCK_IS_MEASURED: bool = !cfg!(target_os = "macos");

/// The clock metric of core `index`, or `None` where the clock is unknown (0 MHz) or not a
/// measurement. A missing clock is never reported as a number.
fn core_clock(index: usize, megahertz: u64, measured: bool, scope: &'static str) -> Option<Metric> {
    (measured && megahertz > 0).then(|| {
        Metric::new(
            format!("cpu.frequency.{index}"),
            format!("Core {index} clock"),
            "cpu",
            "MHz",
            megahertz as f64,
            scope,
        )
    })
}

/// What a [`Collector`] gathers besides the always-on CPU, memory and network readings.
#[derive(Clone, Copy, Debug)]
pub struct Options {
    pub workload: bool,
    pub interactive: bool,
    pub desktop: bool,
    /// Collect S.M.A.R.T. even when no desktop app is attached. Opt-in in service mode.
    pub smart: bool,
}

pub struct Collector {
    sys: System,
    nets: Networks,
    last: Instant,
    scheduler: Scheduler,
    devices: Handle<DeviceReadings>,
    extended: crate::platform::Extras,
    smart: Option<Handle<Vec<Metric>>>,
    discovery: Option<Handle<Vec<Metric>>>,
    interval: Duration,
    workload: bool,
    #[cfg(target_os = "linux")]
    cg: crate::linux::Cgroup,
    energy: HashMap<String, (f64, Instant, f64)>,
}
impl Collector {
    pub fn new(workload: bool, interactive: bool, desktop: bool, interval: Duration) -> Self {
        let scheduler = Scheduler::new(interval, &Sampling::default());
        let options = Options {
            workload,
            interactive,
            desktop,
            smart: false,
        };
        Self::with_scheduler(&scheduler, options, interval)
    }
    pub fn with_scheduler(scheduler: &Scheduler, options: Options, interval: Duration) -> Self {
        let Options {
            workload,
            interactive,
            desktop,
            smart,
        } = options;
        let mut sys = System::new();
        if workload {
            // Capacity fallback needs the CPU count, not per-core usage or clocks.
            sys.refresh_cpu_list(sysinfo::CpuRefreshKind::nothing());
        } else {
            sys.refresh_cpu_all();
            sys.refresh_memory();
        }
        let discovery = (!workload).then(|| {
            scheduler.register(
                Registration::new("workloads", Tier::Medium),
                Discovery::new(sys.cpus().len() as f64, sys.total_memory() as f64),
            )
        });
        Self {
            sys,
            nets: Networks::new_with_refreshed_list(),
            last: Instant::now(),
            scheduler: scheduler.clone(),
            devices: scheduler.register(
                Registration::new("devices", Tier::Fast),
                Devices::new(workload),
            ),
            extended: crate::platform::Extras::new(scheduler, interactive, desktop, !workload),
            smart: ((desktop || smart) && !workload)
                .then(|| scheduler.register(Registration::new("smart", Tier::Slow), Smart::new())),
            discovery,
            interval,
            workload,
            #[cfg(target_os = "linux")]
            cg: crate::linux::Cgroup::new(),
            energy: HashMap::new(),
        }
    }
    pub fn set_interval(&mut self, interval: Duration) {
        self.interval = interval;
        self.scheduler.set_interval(Tier::Fast, interval);
    }
    pub fn sample(&mut self) -> Sample {
        let now = Instant::now();
        let dt = (now - self.last).as_secs_f64().max(0.001);
        self.last = now;
        if !self.workload {
            self.sys.refresh_cpu_all();
            self.sys.refresh_memory();
        }
        self.nets.refresh(true);
        let mut m = Vec::new();
        let mut sections = BTreeMap::new();
        let scope = if self.workload { "workload" } else { "host" };
        if !self.workload {
            m.push(Metric::new(
                "cpu.usage",
                "CPU utilization",
                "cpu",
                "%",
                self.sys.global_cpu_usage() as f64,
                scope,
            ));
            for (i, cpu) in self.sys.cpus().iter().enumerate() {
                m.push(Metric::new(
                    format!("cpu.core.{i}"),
                    format!("Core {i}"),
                    "cpu",
                    "%",
                    cpu.cpu_usage() as f64,
                    scope,
                ));
                m.extend(core_clock(
                    i,
                    cpu.frequency(),
                    CORE_CLOCK_IS_MEASURED,
                    scope,
                ));
            }
            let used = self.sys.used_memory() as f64;
            let total = self.sys.total_memory() as f64;
            if total > 0.0 {
                m.push(Metric::new(
                    "memory.usage",
                    "Memory utilization",
                    "memory",
                    "%",
                    100.0 * used / total,
                    scope,
                ));
                m.push(Metric::new(
                    "memory.used",
                    "Memory used",
                    "memory",
                    "B",
                    used,
                    scope,
                ));
                m.push(Metric::new(
                    "memory.total",
                    "Installed memory",
                    "memory",
                    "B",
                    total,
                    scope,
                ));
            }
            m.push(Metric::new(
                "memory.swap",
                "Swap used",
                "memory",
                "B",
                self.sys.used_swap() as f64,
                scope,
            ));
            m.push(Metric::new(
                "system.uptime",
                "System uptime",
                "system",
                "s",
                System::uptime() as f64,
                scope,
            ));
        }
        #[cfg(target_os = "linux")]
        if self.workload {
            m.extend(self.cg.sample(self.sys.cpus().len()));
        }
        let devices = self.devices.read();
        let mut links = Vec::new();
        if let Some(readings) = &devices.value {
            m.extend(readings.rows.iter().cloned());
            links.clone_from(&readings.links);
        }
        sections.insert(self.devices.name(), devices.report);
        let mut download = 0u64;
        let mut upload = 0u64;
        let mut has_network = false;
        for (name, net) in &self.nets {
            let addresses = net.ip_networks();
            if !matches!(name.as_str(), "lo" | "lo0")
                && !name.to_ascii_lowercase().contains("loopback")
                && (addresses.is_empty()
                    || addresses.iter().any(|address| !address.addr.is_loopback()))
            {
                has_network = true;
                download = download.saturating_add(net.received());
                upload = upload.saturating_add(net.transmitted());
            }
            if net.total_received() == 0 && net.total_transmitted() == 0 {
                continue;
            }
            let interface = id(name);
            for (field, bytes) in [("rx", net.received()), ("tx", net.transmitted())] {
                m.push(Metric::new(
                    format!("network.{interface}.{field}"),
                    format!("{name} {field}"),
                    "network",
                    "B/s",
                    bytes as f64 / dt,
                    scope,
                ));
            }
        }
        for (key, label, bytes) in [
            ("network.download", "Download", download),
            ("network.upload", "Upload", upload),
        ] {
            m.push(if has_network {
                Metric::new(
                    key,
                    label,
                    "network",
                    "B/s",
                    bytes as f64 / dt,
                    "Non-loopback interfaces",
                )
            } else {
                Metric::missing(
                    key,
                    label,
                    "network",
                    "B/s",
                    "Non-loopback interfaces",
                    "No non-loopback network interfaces reported.",
                )
            });
        }
        let extended = self.extended.read();
        sections.extend(extended.sections);
        m.extend(extended.readings.sensors);
        // Estimate session energy per sensor, without bridging outages or double-counting domains.
        let mut estimates = Vec::new();
        let max_energy_gap =
            (self.interval * 2 + Duration::from_secs(4)).max(Duration::from_secs(8));
        for metric in m.iter().filter(|v| v.unit == "W") {
            if let Some(watts) = metric.value {
                let (prev, last, wh) = self
                    .energy
                    .entry(metric.key.clone())
                    .or_insert((watts, now, 0.));
                let elapsed = now.duration_since(*last);
                if elapsed < max_energy_gap {
                    *wh += (watts + *prev) * 0.5 * elapsed.as_secs_f64() / 3600.;
                }
                *prev = watts;
                *last = now;
                estimates.push(Metric::new(
                    format!("{}.energy", metric.key),
                    format!("{} · session energy estimate", metric.label),
                    "power",
                    "Wh",
                    *wh,
                    metric.scope,
                ));
            }
        }
        m.extend(estimates);
        crate::host::power_sources::publish(&m, |key| self.energy.get(key).map(|entry| entry.2));
        for (group, key, label, unit, reason) in [
            (
                "gpu",
                "gpu.usage",
                "GPU utilization",
                "%",
                "No supported GPU usage counter is accessible.",
            ),
            (
                "temperature",
                "temperature.sensor",
                "Temperature",
                "°C",
                "No readable temperature sensor was reported.",
            ),
            (
                "power",
                "power.draw",
                "Power draw",
                "W",
                "No readable hardware power counter was reported.",
            ),
        ] {
            if !m.iter().any(|v| v.group == group && v.unit == unit) {
                m.push(Metric::missing(key, label, group, unit, "host", reason));
            }
        }
        // After the placeholders above, so a value here never hides a missing reading of its group.
        #[cfg(target_os = "macos")]
        m.extend(crate::hardware::apple_silicon::graphics_metrics());
        if let Some(smart) = &self.smart {
            let reading = smart.read();
            m.extend(smart::rows(&reading));
            sections.insert(smart.name(), reading.report);
        }
        let mut keys = std::collections::HashSet::new();
        m.retain(|v| keys.insert(v.key.clone()));
        crate::hardware_health::publish(&m);
        if let Some(discovery) = &self.discovery {
            let reading = discovery.read();
            if let Some(rows) = &reading.value {
                m.extend(rows.iter().take(4096usize.saturating_sub(m.len())).cloned());
            }
            sections.insert(discovery.name(), reading.report);
        }
        // The drive readings of each volume follow the device rows. Preserve room for the ping added by the
        // reporting and desktop callers.
        let drive_rows = crate::volume_drives::drive_rows(&links, &extended.readings.io);
        m.extend(
            extended
                .readings
                .io
                .into_iter()
                .chain(drive_rows)
                .take(4095usize.saturating_sub(m.len())),
        );
        Sample {
            at: OffsetDateTime::now_utc(),
            metrics: m,
            sections,
            extensions: BTreeMap::new(),
            #[cfg(target_os = "macos")]
            metal_fps: extended.readings.metal_fps,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::{Context, Provider};
    use serde_json::json;
    use std::{
        sync::{Mutex, mpsc},
        thread,
    };

    struct Stuck(Mutex<mpsc::Receiver<()>>);

    impl Provider for Stuck {
        type Output = ();

        fn collect(&mut self, _context: &Context) {
            let _ = self.0.lock().unwrap().recv();
        }
    }

    fn workload_options() -> Options {
        Options {
            workload: true,
            interactive: false,
            desktop: false,
            smart: false,
        }
    }

    #[test]
    fn a_core_clock_is_reported_only_when_it_is_a_measurement() {
        let metric = core_clock(3, 3200, true, "host").expect("a measured clock is reported");
        assert_eq!(metric.key, "cpu.frequency.3");
        assert_eq!(metric.value, Some(3200.0));
        assert!(core_clock(3, 0, true, "host").is_none());
        assert!(core_clock(3, 4608, false, "host").is_none());
    }

    #[test]
    fn the_nominal_clock_of_apple_silicon_is_not_published() {
        assert_eq!(CORE_CLOCK_IS_MEASURED, !cfg!(target_os = "macos"));
        let mut collector = Collector::new(false, false, false, Duration::from_secs(1));
        let sample = collector.sample();
        assert!(
            sample
                .metrics
                .iter()
                .any(|metric| metric.key == "cpu.usage")
        );
        // Per core clocks (`cpu.frequency.<index>`). The cluster clocks of the NodeStats system
        // helper (`cpu.frequency.<cluster>`, `cpu.frequency.average`) are measurements and allowed.
        let published = sample.metrics.iter().any(|metric| {
            metric
                .key
                .strip_prefix("cpu.frequency.")
                .is_some_and(|rest| rest.bytes().all(|byte| byte.is_ascii_digit()))
        });
        if cfg!(target_os = "macos") {
            assert!(!published);
        }
    }

    #[test]
    fn a_stuck_slow_or_medium_provider_never_delays_the_fast_sample() {
        let scheduler = Scheduler::new(Duration::from_secs(1), &Sampling::default());
        let (release, gate) = mpsc::channel();
        let stuck_medium = scheduler.register(
            Registration::new("stuck-docker", Tier::Medium),
            Stuck(Mutex::new(gate)),
        );
        let (_hold, gate) = mpsc::channel();
        let stuck_slow = scheduler.register(
            Registration::new("stuck-smart", Tier::Slow),
            Stuck(Mutex::new(gate)),
        );
        let mut collector =
            Collector::with_scheduler(&scheduler, workload_options(), Duration::from_secs(1));
        let started = Instant::now();
        let sample = collector.sample();
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(
            sample
                .metrics
                .iter()
                .any(|metric| metric.key.starts_with("network."))
        );
        assert_eq!(
            stuck_medium.read().report.status,
            crate::scheduler::Status::Unknown
        );
        assert_eq!(
            stuck_slow.read().report.status,
            crate::scheduler::Status::Unknown
        );
        drop(release);
    }

    #[test]
    fn the_sample_names_the_sections_of_the_providers_it_read() {
        let mut collector = Collector::new(true, false, false, Duration::from_secs(1));
        thread::sleep(Duration::from_millis(400));
        let sample = collector.sample();
        for name in ["devices", "sensors"] {
            let section = sample.sections.get(name).expect(name);
            assert_eq!(section.tier, Tier::Fast);
        }
        let json = serde_json::to_value(&sample).unwrap();
        assert_eq!(json["sections"]["devices"]["tier"], "fast");
        assert!(json.get("capabilities").is_none());
        assert!(json.get("processSample").is_none());
    }

    #[test]
    fn extension_sections_serialize_as_top_level_fields_beside_the_metrics() {
        let mut collector = Collector::new(true, false, false, Duration::from_secs(1));
        let mut sample = collector.sample();
        let plain = serde_json::to_value(&sample).unwrap();
        sample.extensions.insert("inventory", json!({"hosts": 3}));
        let json = serde_json::to_value(&sample).unwrap();
        assert_eq!(json["inventory"], json!({"hosts": 3}));
        assert_eq!(json["metrics"], plain["metrics"]);
        assert!(json["at"].is_string());
        assert!(plain.get("inventory").is_none());
    }

    #[test]
    fn collector_propagates_interval_to_energy_window_and_subsystems() {
        let mut collector = Collector::new(true, false, false, Duration::from_secs(30));
        assert_eq!(collector.interval, Duration::from_secs(30));
        collector.set_interval(Duration::from_secs(45));
        assert_eq!(collector.interval, Duration::from_secs(45));
        assert_eq!(
            collector.scheduler.interval(Tier::Fast),
            Duration::from_secs(45)
        );

        let ping = crate::network::Ping::start("http://127.0.0.1:1", Duration::from_secs(30));
        assert_eq!(ping.current_interval(), Duration::from_secs(30));
        ping.set_interval(Duration::from_secs(1));
        assert_eq!(ping.current_interval(), Duration::from_secs(1));
    }
}
