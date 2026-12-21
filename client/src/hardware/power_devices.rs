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
use crate::{
    policy::PolicyHandle,
    scheduler::{Context, Tier},
    sections::{Delivery, SectionProvider},
};
use model::{BatteryReading, PowerDevice, PowerSourceKind};
use nut::{NutPoller, NutReading};
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;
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
        let ups = self.nut.refresh(self.policy.nut().as_ref());
        let payload = PowerPayload::assemble(batteries, ups, OffsetDateTime::now_utc());
        serde_json::to_value(payload).ok()
    }
}

#[cfg(test)]
mod tests;
