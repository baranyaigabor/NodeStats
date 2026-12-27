//! The `power` section: batteries and uninterruptible power supplies.
//!
//! The platform reader reports the internal batteries: Linux `power_supply` sysfs, the macOS
//! `AppleSmartBattery` registry entry or the Windows `root/wmi` battery classes. The optional NUT
//! adapter adds the UPS devices of a Network UPS Tools server named in the configuration. Each of
//! the two sources reports its own status, so a machine without a battery, a refused server and an
//! unreachable server stay distinct. The wire shape is documented in
//! `docs/spec/sections/hardware.md`.

#[cfg(target_os = "macos")]
mod iokit;
pub(crate) mod model;
pub(crate) mod nut;
#[cfg(any(target_os = "linux", test))]
mod sysfs;
#[cfg(any(windows, test))]
mod wmi;

use super::SourceState;
use crate::metrics::{Metric, id};
use crate::{
    policy::PolicyHandle,
    scheduler::{Context, Tier},
    sections::{Delivery, SectionProvider},
};
use model::{BatteryReading, DeviceKind, DeviceSource, PowerDevice, PowerSourceKind};
use nut::{NutPoller, NutReading};
use serde::Serialize;
use serde_json::Value;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use time::OffsetDateTime;

/// The name of the section in a sample.
pub(crate) const SECTION: &str = "power";

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
const NO_BATTERY_READER: &str = "batteries cannot be read on this platform";

/// The status of each source of the section.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Sources {
    battery: SourceState,
    ups: SourceState,
}

/// The payload of the `power` section.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PowerPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    power_source: Option<PowerSourceKind>,
    devices: Vec<PowerDevice>,
    sources: Sources,
}

impl PowerPayload {
    /// Combines the battery reading and the UPS reading taken at `collected_at`.
    ///
    /// Batteries come first, each group ordered by identifier. A battery without its own time
    /// carries the collection time.
    pub(crate) fn assemble(
        batteries: BatteryReading,
        ups: NutReading,
        collected_at: OffsetDateTime,
    ) -> Self {
        let power_source = model::power_source(&batteries.devices, batteries.mains_online);
        let mut devices = batteries.devices;
        devices.sort_by(|left, right| left.id.cmp(&right.id));
        for device in &mut devices {
            device.collected_at.get_or_insert(collected_at);
        }
        let mut ups_devices = ups.devices;
        ups_devices.sort_by(|left, right| left.id.cmp(&right.id));
        devices.extend(ups_devices);
        Self {
            power_source,
            devices,
            sources: Sources {
                battery: batteries.state,
                ups: ups.state,
            },
        }
    }
}

/// Reads the batteries of this machine with the reader of the platform.
pub(crate) fn read_batteries() -> BatteryReading {
    #[cfg(target_os = "linux")]
    {
        sysfs::read(std::path::Path::new(sysfs::POWER_SUPPLY_ROOT))
    }
    #[cfg(target_os = "macos")]
    {
        iokit::read()
    }
    #[cfg(windows)]
    {
        wmi::read()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        BatteryReading::none(NO_BATTERY_READER)
    }
}

/// How often the battery metrics are read. Health and cycle count change over months, and a Windows
/// read starts a process, so the fast sensors do not read them.
const BATTERY_METRICS_CADENCE: Duration = Duration::from_secs(60);

/// The token that names a battery inside a metric key: the hash the agent gives every name part, so
/// the key never holds the name, the identifier or a serial number.
fn battery_token(device: &PowerDevice) -> String {
    id(device.name.as_deref().unwrap_or(&device.id))
}

/// Metrics of the batteries that the fast sensors do not report.
///
/// Health and cycle count are emitted for every battery that reports them. The charge is emitted
/// only for Windows, because macOS and Linux already report it from the fast sensors under their
/// own keys. Keys are `battery.health.<token>`, `battery.cycles.<token>` and `system.battery.<token>`.
/// None of them starts with `power.`, so the power source classifier never sees them.
pub(crate) fn battery_metrics(devices: &[PowerDevice]) -> Vec<Metric> {
    let mut metrics = Vec::new();
    for device in devices
        .iter()
        .filter(|device| device.kind == DeviceKind::Battery)
    {
        let token = battery_token(device);
        let name = device.name.as_deref().unwrap_or(&device.id);
        if let Some(health) = device.health_percent {
            metrics.push(Metric::new(
                format!("battery.health.{token}"),
                format!("{name} health"),
                "system",
                "%",
                health,
                "battery",
            ));
        }
        if let Some(cycles) = device.cycle_count {
            metrics.push(Metric::new(
                format!("battery.cycles.{token}"),
                format!("{name} cycle count"),
                "system",
                "cycles",
                f64::from(cycles),
                "battery",
            ));
        }
        if device.source == DeviceSource::Wmi
            && let Some(percent) = device.percent
        {
            metrics.push(Metric::new(
                format!("system.battery.{token}"),
                format!("{name} charge"),
                "system",
                "%",
                percent,
                "battery",
            ));
        }
    }
    metrics
}

/// Latest battery metrics published by the medium-tier [`PowerSection`] collect.
///
/// Sharing these lets the fast sensor loop emit battery health, cycle count and Windows charge
/// metrics without duplicating reads or running a slow Windows PowerShell query on the fast tier.
static LATEST_BATTERY_METRICS: Mutex<Option<Vec<Metric>>> = Mutex::new(None);

/// Stores the latest battery metrics derived from a [`PowerSection`] collect.
pub(crate) fn publish_battery_metrics(devices: &[PowerDevice]) {
    let metrics = battery_metrics(devices);
    if let Ok(mut guard) = LATEST_BATTERY_METRICS.lock() {
        *guard = Some(metrics);
    }
}

/// Returns the latest battery metrics published by [`PowerSection`], if any.
pub(crate) fn latest_battery_metrics() -> Option<Vec<Metric>> {
    LATEST_BATTERY_METRICS
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

/// Caches the battery metrics between samples of the fast tier.
#[cfg_attr(windows, allow(dead_code))]
#[derive(Default)]
pub(crate) struct BatteryMetrics {
    last: Option<(Instant, Vec<Metric>)>,
}

impl BatteryMetrics {
    /// The metrics at `now`. `read` runs only when the last read is older than the cadence.
    #[cfg_attr(windows, allow(dead_code))]
    pub(crate) fn sample(
        &mut self,
        now: Instant,
        read: impl FnOnce() -> Vec<PowerDevice>,
    ) -> Vec<Metric> {
        if let Some((at, metrics)) = &self.last
            && now.duration_since(*at) < BATTERY_METRICS_CADENCE
        {
            return metrics.clone();
        }
        let metrics = battery_metrics(&read());
        self.last = Some((now, metrics.clone()));
        metrics
    }
}

/// The provider of the `power` section.
pub(crate) struct PowerSection {
    policy: Arc<PolicyHandle>,
    nut: NutPoller,
}

impl PowerSection {
    /// A provider that reads the NUT settings from `policy` on every collection.
    pub(crate) fn new(policy: Arc<PolicyHandle>) -> Self {
        Self {
            policy,
            nut: NutPoller::new(),
        }
    }
}

impl SectionProvider for PowerSection {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Medium
    }

    fn delivery(&self) -> Delivery {
        Delivery::Always
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        let batteries = read_batteries();
        publish_battery_metrics(&batteries.devices);
        let ups = self.nut.refresh(self.policy.nut().as_ref());
        let payload = PowerPayload::assemble(batteries, ups, OffsetDateTime::now_utc());
        serde_json::to_value(payload).ok()
    }
}

#[cfg(test)]
mod tests;
