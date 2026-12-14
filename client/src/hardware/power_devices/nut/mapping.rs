//! Maps the variables of one NUT device to a [`PowerDevice`].
//!
//! Every number is parsed, checked for a plausible range and left out when it is not usable, so a
//! garbled variable never turns into a measurement.

use super::super::model::{ChargeState, DeviceKind, DeviceSource, PowerDevice, UpsDetails};
use std::collections::BTreeMap;
use time::OffsetDateTime;

const MAX_TEXT_CHARS: usize = 64;
const MAX_STATUS_FLAGS: usize = 16;
const MAX_STATUS_FLAG_CHARS: usize = 8;
const MAX_VOLTAGE: f64 = 1_000.0;
const MAX_LOAD_PERCENT: f64 = 200.0;
const MAX_RUNTIME_SECONDS: f64 = 10_000_000.0;
const SECONDS_PER_MINUTE: u32 = 60;
const FLAG_ON_LINE: &str = "OL";
const FLAG_ON_BATTERY: &str = "OB";
const FLAG_CHARGING: &str = "CHRG";
const FLAG_DISCHARGING: &str = "DISCHRG";

/// Builds the device of the UPS `name` from its variables.
pub(crate) fn device(
    name: &str,
    variables: &BTreeMap<String, String>,
    collected_at: OffsetDateTime,
) -> PowerDevice {
    let text = |keys: &[&str]| {
        keys.iter()
            .find_map(|key| variables.get(*key))
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .map(|value| value.chars().take(MAX_TEXT_CHARS).collect::<String>())
    };
    let number = |key: &str, maximum: f64| {
        variables
            .get(key)
            .and_then(|value| value.trim().parse::<f64>().ok())
            .filter(|value| value.is_finite() && (0.0..=maximum).contains(value))
    };
    let flags = status_flags(variables.get("ups.status").map(String::as_str));
    let has = |flag: &str| flags.iter().any(|candidate| candidate == flag);

    let mut device = PowerDevice::new(format!("nut:{name}"), DeviceKind::Ups, DeviceSource::Nut);
    device.name = Some(name.to_owned());
    device.manufacturer = text(&["ups.mfr", "device.mfr"]);
    device.model = text(&["ups.model", "device.model"]);
    device.technology = text(&["battery.type"]);
    device.collected_at = Some(collected_at);
    device.percent = number("battery.charge", 100.0);
    device.voltage_v = number("battery.voltage", MAX_VOLTAGE).filter(|volts| *volts > 0.0);
    device.ac_online = match (has(FLAG_ON_LINE), has(FLAG_ON_BATTERY)) {
        (true, false) => Some(true),
        (false, true) => Some(false),
        _ => None,
    };
    device.state = Some(charge_state(&flags, device.percent));
    let runtime_seconds = number("battery.runtime", MAX_RUNTIME_SECONDS).map(|s| s as u32);
    if has(FLAG_ON_BATTERY) {
        device.time_to_empty_minutes = runtime_seconds.map(|seconds| seconds / SECONDS_PER_MINUTE);
    }
    device.ups = Some(UpsDetails {
        runtime_seconds,
        load_percent: number("ups.load", MAX_LOAD_PERCENT),
        input_voltage_v: number("input.voltage", MAX_VOLTAGE),
        output_voltage_v: number("output.voltage", MAX_VOLTAGE),
        status_flags: flags,
        missed_polls: None,
    });
    device
}

fn charge_state(flags: &[String], percent: Option<f64>) -> ChargeState {
    let has = |flag: &str| flags.iter().any(|candidate| candidate == flag);
    if has(FLAG_CHARGING) {
        ChargeState::Charging
    } else if has(FLAG_DISCHARGING) || has(FLAG_ON_BATTERY) {
        ChargeState::Discharging
    } else if has(FLAG_ON_LINE) {
        match percent {
            Some(percent) if percent >= 100.0 => ChargeState::Full,
            _ => ChargeState::NotCharging,
        }
    } else {
        ChargeState::Unknown
    }
}

fn status_flags(status: Option<&str>) -> Vec<String> {
    let mut flags: Vec<String> = Vec::new();
    for token in status.unwrap_or_default().split_whitespace() {
        let valid = token.len() <= MAX_STATUS_FLAG_CHARS
            && token
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
        if valid && !flags.iter().any(|flag| flag == token) && flags.len() < MAX_STATUS_FLAGS {
            flags.push(token.to_owned());
        }
    }
    flags
}

#[cfg(test)]
mod tests;
