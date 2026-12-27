//! Battery readings from the macOS `AppleSmartBattery` registry entry.
//!
//! The registry reports capacities in milliamp hours. They are converted to watt hours with the
//! live pack voltage, so the capacity is marked as a voltage estimate. The charge state follows the
//! measured current, because the charger flag stays set while a heavy load drains the battery from
//! an adapter that is too weak.

use super::model::{
    BatteryReading, CapacityBasis, ChargeState, DeviceKind, DeviceSource, PowerDevice,
    estimate_minutes, plausible_temperature_c, serial_number,
};
use crate::hardware::{SourceState, round};
use plist::{Dictionary, Value};

#[cfg(target_os = "macos")]
use std::ffi::CStr;

/// The registry class of the internal battery.
#[cfg(target_os = "macos")]
const BATTERY_CLASS: &CStr = c"AppleSmartBattery";
/// The child object of the battery that carries the gauge data, including `Temperature`. On Apple
/// silicon it is a separate registry entry, so the reader asks for it by its own class.
#[cfg(target_os = "macos")]
const PACK_CLASS: &CStr = c"AppleSmartBatteryPack";
/// The registry properties of the battery pack the reader needs.
#[cfg(target_os = "macos")]
const PACK_KEYS: &[(&str, &CStr)] = &[("BatteryData", c"BatteryData")];
/// The registry properties the reader needs.
#[cfg(target_os = "macos")]
const BATTERY_KEYS: &[(&str, &CStr)] = &[
    ("Serial", c"Serial"),
    ("DeviceName", c"DeviceName"),
    ("Manufacturer", c"Manufacturer"),
    ("CurrentCapacity", c"CurrentCapacity"),
    ("MaxCapacity", c"MaxCapacity"),
    ("DesignCapacity", c"DesignCapacity"),
    ("AppleRawMaxCapacity", c"AppleRawMaxCapacity"),
    ("AppleRawCurrentCapacity", c"AppleRawCurrentCapacity"),
    ("BatteryData", c"BatteryData"),
    ("CycleCount", c"CycleCount"),
    ("Voltage", c"Voltage"),
    ("InstantAmperage", c"InstantAmperage"),
    ("Amperage", c"Amperage"),
    ("ExternalConnected", c"ExternalConnected"),
    ("IsCharging", c"IsCharging"),
    ("FullyCharged", c"FullyCharged"),
    ("BatteryInstalled", c"BatteryInstalled"),
    ("AvgTimeToEmpty", c"AvgTimeToEmpty"),
    ("AvgTimeToFull", c"AvgTimeToFull"),
    ("TimeRemaining", c"TimeRemaining"),
];

const DEVICE_ID: &str = "iokit:AppleSmartBattery";
const DEVICE_NAME: &str = "Internal battery";
/// The registry reports an unknown time as the largest 16 bit value.
const UNKNOWN_MINUTES: i64 = 0xFFFF;
/// A current below this magnitude counts as an idle battery, in milliamps.
const IDLE_CURRENT_MA: f64 = 25.0;
const MILLI: f64 = 1e-3;
const MICRO: f64 = 1e-6;
/// The pack's `BatteryData.Temperature` (and `VirtualTemperature`) is in hundredths of a degree
/// Celsius (centi-Celsius). Verified on an Apple Silicon Mac where `Temperature` matches
/// `VirtualTemperature` (e.g. ~3169 -> 31.7 °C) alongside `LifetimeData` bounds (12..45 °C).
const CENTI_CELSIUS_SCALE: f64 = 100.0;
/// The longest text property that is passed on, in characters.
const MAX_TEXT_CHARS: usize = 64;
/// Plausible bounds of the pack voltage in millivolts. Anything outside is a bad reading.
const VOLTAGE_RANGE_MV: std::ops::RangeInclusive<f64> = 3_000.0..=60_000.0;
/// Capacity bounds in milliamp hours.
const CAPACITY_RANGE_MAH: std::ops::RangeInclusive<f64> = 1.0..=1_000_000.0;
/// Current bounds in milliamps.
const CURRENT_RANGE_MA: std::ops::RangeInclusive<f64> = -50_000.0..=50_000.0;

/// Reads the internal battery of this Mac.
#[cfg(target_os = "macos")]
pub(crate) fn read() -> BatteryReading {
    let dictionaries = crate::macos::native_registry(BATTERY_CLASS, BATTERY_KEYS)
        .unwrap_or_else(|| crate::macos::registry("AppleSmartBattery"));
    let pack = crate::macos::native_registry(PACK_CLASS, PACK_KEYS)
        .and_then(|packs| packs.into_iter().next())
        .and_then(|pack| {
            pack.get("BatteryData")
                .and_then(Value::as_dictionary)
                .cloned()
        });
    from_registry(&dictionaries, pack.as_ref())
}

/// Maps registry entries to a reading. An empty list is a Mac without a battery.
#[cfg(test)]
pub(crate) fn from_dictionaries(dictionaries: &[Dictionary]) -> BatteryReading {
    from_registry(dictionaries, None)
}

/// Maps the battery entries and the optional gauge data of the battery pack to a reading.
fn from_registry(dictionaries: &[Dictionary], pack: Option<&Dictionary>) -> BatteryReading {
    let devices: Vec<PowerDevice> = dictionaries
        .iter()
        .filter_map(|dictionary| device(dictionary, pack))
        .collect();
    if devices.is_empty() {
        return BatteryReading::none("this Mac has no battery");
    }
    let mains_online = dictionaries
        .iter()
        .find_map(|dictionary| boolean(dictionary, "ExternalConnected"));
    BatteryReading {
        devices,
        mains_online,
        state: SourceState::ok(),
    }
}

fn device(dictionary: &Dictionary, pack: Option<&Dictionary>) -> Option<PowerDevice> {
    if boolean(dictionary, "BatteryInstalled") == Some(false) {
        return None;
    }
    let battery_data = dictionary
        .get("BatteryData")
        .and_then(Value::as_dictionary)
        .cloned()
        .unwrap_or_default();
    let pack_data = pack.cloned().unwrap_or_default();
    let property = |key: &str| number(dictionary, key).or_else(|| number(&battery_data, key));
    // Identity and temperature are read from the battery entry first, then from the pack.
    let text_of = |key: &str| {
        text_value(dictionary, key)
            .or_else(|| text_value(&battery_data, key))
            .or_else(|| text_value(&pack_data, key))
    };

    let mut device = PowerDevice::new(DEVICE_ID, DeviceKind::Battery, DeviceSource::Iokit);
    device.name = Some(DEVICE_NAME.into());
    device.manufacturer = text_of("Manufacturer");
    device.model = text_of("DeviceName");
    device.serial_number = text_of("Serial").as_deref().and_then(serial_number);
    // The manufacture date is not populated on macOS. The `ManufactureDate` value that Apple's
    // gauge reports is outside the 16 bit SBS date layout, so it is not decoded.
    device.temperature_c = [dictionary, &battery_data, &pack_data]
        .into_iter()
        .find_map(|source| number(source, "Temperature"))
        .and_then(|centi_c| plausible_temperature_c(centi_c / CENTI_CELSIUS_SCALE));
    device.cycle_count = property("CycleCount")
        .filter(|cycles| *cycles >= 0.0)
        .map(|cycles| cycles as u32);
    device.ac_online = boolean(dictionary, "ExternalConnected");

    let voltage_mv = property("Voltage").filter(|millivolts| VOLTAGE_RANGE_MV.contains(millivolts));
    device.voltage_v = voltage_mv.map(|millivolts| round(millivolts * MILLI, 3));
    let current_ma = signed(dictionary, "InstantAmperage")
        .or_else(|| signed(dictionary, "Amperage"))
        .filter(|milliamps| CURRENT_RANGE_MA.contains(milliamps));

    let design = property("DesignCapacity").filter(|mah| CAPACITY_RANGE_MAH.contains(mah));
    let full = property("AppleRawMaxCapacity")
        .or_else(|| property("FullChargeCapacity"))
        .filter(|mah| CAPACITY_RANGE_MAH.contains(mah));
    let now = property("AppleRawCurrentCapacity").filter(|mah| *mah >= 0.0);
    if let Some(millivolts) = voltage_mv {
        let watt_hours = |mah: Option<f64>| mah.map(|mah| round(mah * millivolts * MICRO, 3));
        device.design_wh = watt_hours(design);
        device.full_charge_wh = watt_hours(full);
        device.current_wh = watt_hours(now);
        if device.design_wh.is_some() || device.full_charge_wh.is_some() {
            device.capacity_basis = Some(CapacityBasis::VoltageEstimate);
        }
    }
    device.percent = percent(property("CurrentCapacity"), property("MaxCapacity"));
    device.state = Some(charge_state(dictionary, current_ma));
    device.charge_rate_w = match (current_ma, voltage_mv) {
        (Some(milliamps), Some(millivolts)) => Some(round(milliamps * millivolts * MICRO, 3)),
        _ => None,
    };
    apply_times(&mut device, dictionary);
    device.derive_health();
    Some(device)
}

fn percent(current: Option<f64>, maximum: Option<f64>) -> Option<f64> {
    let (current, maximum) = (current?, maximum?);
    (maximum > 0.0 && current >= 0.0).then(|| round(100.0 * current / maximum, 1).min(100.0))
}

fn charge_state(dictionary: &Dictionary, current_ma: Option<f64>) -> ChargeState {
    let fully_charged = boolean(dictionary, "FullyCharged") == Some(true);
    let external = boolean(dictionary, "ExternalConnected") == Some(true);
    match current_ma {
        Some(milliamps) if milliamps > IDLE_CURRENT_MA => ChargeState::Charging,
        Some(milliamps) if milliamps < -IDLE_CURRENT_MA => ChargeState::Discharging,
        Some(_) if fully_charged => ChargeState::Full,
        Some(_) if external => ChargeState::NotCharging,
        Some(_) => ChargeState::Unknown,
        None if boolean(dictionary, "IsCharging") == Some(true) => ChargeState::Charging,
        None if fully_charged => ChargeState::Full,
        None if external => ChargeState::NotCharging,
        None => ChargeState::Discharging,
    }
}

fn apply_times(device: &mut PowerDevice, dictionary: &Dictionary) {
    let minutes = |key: &str| {
        number(dictionary, key)
            .filter(|minutes| *minutes >= 0.0 && *minutes != UNKNOWN_MINUTES as f64)
            .map(|minutes| minutes * 60.0)
    };
    device.time_to_empty_minutes = estimate_minutes(
        minutes("AvgTimeToEmpty").or_else(|| minutes("TimeRemaining")),
        device.state == Some(ChargeState::Discharging),
        || None,
    );
    device.time_to_full_minutes = estimate_minutes(
        minutes("AvgTimeToFull"),
        device.state == Some(ChargeState::Charging),
        || None,
    );
}

fn number(dictionary: &Dictionary, key: &str) -> Option<f64> {
    let value = dictionary.get(key)?;
    value
        .as_real()
        .or_else(|| value.as_signed_integer().map(|integer| integer as f64))
        .or_else(|| value.as_unsigned_integer().map(|integer| integer as f64))
}

fn text_value(dictionary: &Dictionary, key: &str) -> Option<String> {
    dictionary
        .get(key)
        .and_then(Value::as_string)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(|text| text.chars().take(MAX_TEXT_CHARS).collect())
}

fn signed(dictionary: &Dictionary, key: &str) -> Option<f64> {
    let value = dictionary.get(key)?;
    value
        .as_signed_integer()
        .or_else(|| value.as_unsigned_integer().map(|integer| integer as i64))
        .map(|integer| integer as f64)
        .or_else(|| value.as_real())
}

fn boolean(dictionary: &Dictionary, key: &str) -> Option<bool> {
    dictionary.get(key).and_then(Value::as_boolean)
}

#[cfg(test)]
mod tests;
