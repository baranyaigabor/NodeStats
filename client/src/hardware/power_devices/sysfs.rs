//! Battery and UPS readings from the Linux `power_supply` class.
//!
//! The reader walks a directory of supplies, so tests run it on a fixture tree. Energy is taken
//! from `energy_*` files in microwatt hours. When a driver only reports charge, it is converted
//! with the design voltage and the capacity is marked as a voltage estimate.

use super::model::{
    BatteryReading, CapacityBasis, ChargeState, DeviceKind, DeviceSource, PowerDevice,
    estimate_minutes, round,
};
use crate::hardware::{SourceState, SourceStatus};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// The class directory the kernel exposes.
#[cfg(target_os = "linux")]
pub(crate) const POWER_SUPPLY_ROOT: &str = "/sys/class/power_supply";

/// The most supplies one reading carries.
const MAX_SUPPLIES: usize = 16;
/// The longest identifier or text attribute that is passed on, in characters.
const MAX_TEXT_CHARS: usize = 64;
const MICRO: f64 = 1e-6;
const MICRO_SQUARED: f64 = 1e-12;
const PARTIAL_ACCESS: &str = "some attributes are not readable by this account";

/// A supply directory that remembers whether any attribute was refused.
struct Supply {
    dir: PathBuf,
    refused: bool,
}

impl Supply {
    fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            refused: false,
        }
    }

    fn text(&mut self, name: &str) -> Option<String> {
        match fs::read_to_string(self.dir.join(name)) {
            Ok(text) => Some(text.trim().to_owned()).filter(|text| !text.is_empty()),
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                self.refused = true;
                None
            }
            Err(_) => None,
        }
    }

    fn bounded_text(&mut self, name: &str) -> Option<String> {
        self.text(name)
            .map(|text| text.chars().take(MAX_TEXT_CHARS).collect())
    }

    fn number(&mut self, name: &str) -> Option<f64> {
        self.text(name)?
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite())
    }
}

/// Reads every battery, UPS and mains supply under `root`.
pub(crate) fn read(root: &Path) -> BatteryReading {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            return BatteryReading {
                devices: Vec::new(),
                mains_online: None,
                state: SourceState::denied("the power supply class is not readable"),
            };
        }
        Err(_) => return BatteryReading::none("this kernel exposes no power supply class"),
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    names.sort();
    names.truncate(MAX_SUPPLIES);

    let mut devices = Vec::new();
    let mut mains = Vec::new();
    for name in names {
        let mut supply = Supply::new(root.join(&name));
        let kind = supply.text("type").unwrap_or_default();
        if kind == "Battery" || kind == "UPS" {
            devices.extend(device(&name, &kind, &mut supply));
        } else if is_input_supply(&kind) {
            mains.extend(supply.number("online").map(|online| online > 0.0));
        }
    }
    let mains_online = (!mains.is_empty()).then(|| mains.iter().any(|online| *online));
    let state = if devices.is_empty() {
        SourceState::unsupported("no battery or UPS is present")
    } else if devices
        .iter()
        .all(|device| device.status == SourceStatus::Denied)
    {
        SourceState::denied("the battery attributes are not readable by this account")
    } else {
        SourceState::ok()
    };
    BatteryReading {
        devices,
        mains_online,
        state,
    }
}

fn is_input_supply(kind: &str) -> bool {
    kind == "Mains" || kind == "Wireless" || kind.starts_with("USB")
}

fn device(name: &str, kind: &str, supply: &mut Supply) -> Option<PowerDevice> {
    if supply.number("present") == Some(0.0) {
        return None;
    }
    let kind = if kind == "UPS" {
        DeviceKind::Ups
    } else {
        DeviceKind::Battery
    };
    let id = format!(
        "sysfs:{}",
        name.chars().take(MAX_TEXT_CHARS).collect::<String>()
    );
    let mut device = PowerDevice::new(id, kind, DeviceSource::Sysfs);
    device.name = Some(name.chars().take(MAX_TEXT_CHARS).collect());
    device.manufacturer = supply.bounded_text("manufacturer");
    device.model = supply.bounded_text("model_name");
    device.technology = supply.bounded_text("technology");
    device.state = supply.text("status").map(|text| charge_state(&text));
    device.percent = supply
        .number("capacity")
        .filter(|percent| (0.0..=100.0).contains(percent));
    device.cycle_count = supply
        .number("cycle_count")
        .filter(|cycles| *cycles >= 0.0)
        .map(|cycles| cycles as u32);
    device.voltage_v = supply.number("voltage_now").map(|volts| volts * MICRO);
    apply_capacity(&mut device, supply);
    apply_rate_and_time(&mut device, supply);
    device.derive_health();
    if supply.refused {
        let nothing_read = device.percent.is_none() && device.state.is_none();
        let state = if nothing_read {
            SourceState::denied(PARTIAL_ACCESS)
        } else {
            SourceState::because(SourceStatus::Ok, PARTIAL_ACCESS)
        };
        device = device.with_state(state);
    }
    Some(device)
}

fn charge_state(text: &str) -> ChargeState {
    match text.to_ascii_lowercase().as_str() {
        "charging" => ChargeState::Charging,
        "discharging" => ChargeState::Discharging,
        "full" => ChargeState::Full,
        "not charging" => ChargeState::NotCharging,
        _ => ChargeState::Unknown,
    }
}

fn apply_capacity(device: &mut PowerDevice, supply: &mut Supply) {
    let energy = |supply: &mut Supply, name: &str| supply.number(name).map(|uwh| uwh * MICRO);
    let design = energy(supply, "energy_full_design");
    let full = energy(supply, "energy_full");
    let now = energy(supply, "energy_now");
    if design.is_some() || full.is_some() || now.is_some() {
        device.design_wh = design;
        device.full_charge_wh = full;
        device.current_wh = now;
        device.capacity_basis = Some(CapacityBasis::Reported);
        round_capacity(device);
        return;
    }
    let Some(volts) = supply
        .number("voltage_min_design")
        .or_else(|| supply.number("voltage_now"))
        .map(|microvolts| microvolts * MICRO)
        .filter(|volts| *volts > 0.0)
    else {
        return;
    };
    let from_charge = |supply: &mut Supply, name: &str| {
        supply
            .number(name)
            .map(|microamp_hours| microamp_hours * MICRO * volts)
    };
    device.design_wh = from_charge(supply, "charge_full_design");
    device.full_charge_wh = from_charge(supply, "charge_full");
    device.current_wh = from_charge(supply, "charge_now");
    if device.design_wh.is_some() || device.full_charge_wh.is_some() || device.current_wh.is_some()
    {
        device.capacity_basis = Some(CapacityBasis::VoltageEstimate);
    }
    round_capacity(device);
}

fn round_capacity(device: &mut PowerDevice) {
    for value in [
        &mut device.design_wh,
        &mut device.full_charge_wh,
        &mut device.current_wh,
    ]
    .into_iter()
    .flatten()
    {
        *value = round(*value, 3);
    }
}

fn apply_rate_and_time(device: &mut PowerDevice, supply: &mut Supply) {
    let magnitude = supply
        .number("power_now")
        .map(|microwatts| microwatts * MICRO)
        .or_else(|| {
            let microamps = supply.number("current_now")?;
            let microvolts = supply.number("voltage_now")?;
            Some(microamps * microvolts * MICRO_SQUARED)
        })
        .map(f64::abs);
    device.charge_rate_w = magnitude.and_then(|watts| match device.state {
        Some(ChargeState::Charging) => Some(round(watts, 3)),
        Some(ChargeState::Discharging) => Some(round(-watts, 3)),
        _ => (watts == 0.0).then_some(0.0),
    });
    if let Some(rate) = device.charge_rate_w {
        device.time_to_empty_minutes = estimate_minutes(
            supply.number("time_to_empty_now"),
            device.state == Some(ChargeState::Discharging),
            || device.current_wh.map(|wh| wh / -rate),
        );
        device.time_to_full_minutes = estimate_minutes(
            supply.number("time_to_full_now"),
            device.state == Some(ChargeState::Charging),
            || {
                let (full, now) = (device.full_charge_wh?, device.current_wh?);
                Some((full - now).max(0.0) / rate)
            },
        );
    }
}

#[cfg(test)]
mod tests;
