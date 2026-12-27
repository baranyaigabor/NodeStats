//! The wire model of the `power` section.
//!
//! Optional fields are left out when the source does not report them, so a missing value never
//! looks like a measured zero. `chargeRateW` is positive while the device charges and negative
//! while it discharges.

use crate::hardware::{SourceState, SourceStatus, round};
use serde::Serialize;
use time::OffsetDateTime;

/// Whether a device is a laptop style battery or an uninterruptible power supply.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum DeviceKind {
    Battery,
    Ups,
}

/// The reader that produced a device.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum DeviceSource {
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    Sysfs,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    Iokit,
    #[cfg_attr(not(windows), allow(dead_code))]
    Wmi,
    Nut,
}

/// What the device is doing with its stored energy.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ChargeState {
    Charging,
    Discharging,
    Full,
    NotCharging,
    Unknown,
}

/// How the capacity in watt hours was obtained.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CapacityBasis {
    /// The platform reports energy in watt hours directly.
    #[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
    Reported,
    /// The platform reports charge, converted to energy with a voltage.
    #[cfg_attr(windows, allow(dead_code))]
    VoltageEstimate,
}

/// Which supply feeds the machine.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PowerSourceKind {
    Ac,
    Battery,
}

/// Fields that only a UPS reports.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpsDetails {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) runtime_seconds: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) load_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) input_voltage_v: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) output_voltage_v: Option<f64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) status_flags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) missed_polls: Option<u32>,
}

/// One battery or UPS.
#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PowerDevice {
    pub(crate) id: String,
    pub(crate) kind: DeviceKind,
    pub(crate) source: DeviceSource,
    pub(crate) status: SourceStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) manufacturer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) technology: Option<String>,
    /// Sensitive. Never logged, never a metric label and never part of an export.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) serial_number: Option<String>,
    /// `YYYY-MM-DD`, only for a real calendar date between 1990 and 2100.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) manufacture_date: Option<String>,
    /// Degrees Celsius, only inside the plausible battery range.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) temperature_c: Option<f64>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    pub(crate) collected_at: Option<OffsetDateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) state: Option<ChargeState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ac_online: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) cycle_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) design_wh: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) full_charge_wh: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) current_wh: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) health_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) capacity_basis: Option<CapacityBasis>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) charge_rate_w: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) voltage_v: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) time_to_empty_minutes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) time_to_full_minutes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ups: Option<UpsDetails>,
}

impl std::fmt::Debug for PowerDevice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PowerDevice")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("source", &self.source)
            .field("status", &self.status)
            .field("reason", &self.reason)
            .field("name", &self.name)
            .field("manufacturer", &self.manufacturer)
            .field("model", &self.model)
            .field("technology", &self.technology)
            .field(
                "serial_number",
                &self.serial_number.as_ref().map(|_| "<redacted>"),
            )
            .field("manufacture_date", &self.manufacture_date)
            .field("temperature_c", &self.temperature_c)
            .field("collected_at", &self.collected_at)
            .field("state", &self.state)
            .field("ac_online", &self.ac_online)
            .field("percent", &self.percent)
            .field("cycle_count", &self.cycle_count)
            .field("design_wh", &self.design_wh)
            .field("full_charge_wh", &self.full_charge_wh)
            .field("current_wh", &self.current_wh)
            .field("health_percent", &self.health_percent)
            .field("capacity_basis", &self.capacity_basis)
            .field("charge_rate_w", &self.charge_rate_w)
            .field("voltage_v", &self.voltage_v)
            .field("time_to_empty_minutes", &self.time_to_empty_minutes)
            .field("time_to_full_minutes", &self.time_to_full_minutes)
            .field("ups", &self.ups)
            .finish()
    }
}

impl PowerDevice {
    /// A device with a healthy status and no readings yet.
    pub(crate) fn new(id: impl Into<String>, kind: DeviceKind, source: DeviceSource) -> Self {
        Self {
            id: id.into(),
            kind,
            source,
            status: SourceStatus::Ok,
            reason: None,
            name: None,
            manufacturer: None,
            model: None,
            technology: None,
            serial_number: None,
            manufacture_date: None,
            temperature_c: None,
            collected_at: None,
            state: None,
            ac_online: None,
            percent: None,
            cycle_count: None,
            design_wh: None,
            full_charge_wh: None,
            current_wh: None,
            health_percent: None,
            capacity_basis: None,
            charge_rate_w: None,
            voltage_v: None,
            time_to_empty_minutes: None,
            time_to_full_minutes: None,
            ups: None,
        }
    }

    /// Applies a source state to the device status and reason.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub(crate) fn with_state(mut self, state: SourceState) -> Self {
        self.status = state.status;
        self.reason = state.reason;
        self
    }

    /// Derives the health percentage from the full charge and the design capacity, when both are
    /// known and the design capacity is positive.
    pub(crate) fn derive_health(&mut self) {
        if let (Some(full), Some(design)) = (self.full_charge_wh, self.design_wh)
            && design > 0.0
        {
            self.health_percent = Some(round(100.0 * full / design, 1));
        }
    }
}

/// What a platform battery reader found.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct BatteryReading {
    pub(crate) devices: Vec<PowerDevice>,
    pub(crate) mains_online: Option<bool>,
    pub(crate) state: SourceState,
}

impl BatteryReading {
    /// A machine without any battery reader or battery.
    pub(crate) fn none(reason: &str) -> Self {
        Self {
            devices: Vec::new(),
            mains_online: None,
            state: SourceState::unsupported(reason),
        }
    }
}

const SECONDS_PER_MINUTE: f64 = 60.0;
const MINUTES_PER_HOUR: f64 = 60.0;
/// A time estimate beyond a week is a driver artifact and is dropped.
const MAX_ESTIMATE_MINUTES: f64 = 7.0 * 24.0 * 60.0;

/// The supply that feeds the machine, derived from its batteries and the mains adapters.
///
/// A discharging battery without an online mains adapter means the machine runs on battery. An
/// online adapter, or a battery that charges or is full, means AC. A battery that merely does not
/// charge is no evidence, because the second battery of a laptop idles while the first one
/// discharges. UPS devices never decide this, because the machine behind a UPS still draws from
/// its own battery or adapter. Without evidence the result is `None`.
pub(crate) fn power_source(
    devices: &[PowerDevice],
    mains_online: Option<bool>,
) -> Option<PowerSourceKind> {
    let batteries = || {
        devices
            .iter()
            .filter(|device| device.kind == DeviceKind::Battery)
    };
    let on_battery = batteries().any(|device| device.state == Some(ChargeState::Discharging));
    let on_ac = mains_online == Some(true)
        || batteries().any(|device| {
            matches!(
                device.state,
                Some(ChargeState::Charging | ChargeState::Full)
            ) || device.ac_online == Some(true)
        });
    match (on_battery, on_ac) {
        (true, false) => Some(PowerSourceKind::Battery),
        (_, true) => Some(PowerSourceKind::Ac),
        (false, false) => None,
    }
}

/// The longest serial number that is passed on, in characters.
const MAX_SERIAL_CHARS: usize = 64;
/// Plausible battery temperatures in degrees Celsius. Anything outside is a bad reading.
const TEMPERATURE_RANGE_C: std::ops::RangeInclusive<f64> = -20.0..=100.0;
/// The earliest and latest manufacture year that is passed on.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
const MANUFACTURE_YEARS: std::ops::RangeInclusive<f64> = 1990.0..=2100.0;

/// A plausible battery temperature in degrees Celsius, rounded to one decimal, or `None`.
pub(crate) fn plausible_temperature_c(celsius: f64) -> Option<f64> {
    TEMPERATURE_RANGE_C
        .contains(&celsius)
        .then(|| round(celsius, 1))
}

/// A serial number as it is passed on: trimmed, without control characters, at most 64 characters.
/// `None` when nothing is left. The value is sensitive and must never be logged.
pub(crate) fn serial_number(raw: &str) -> Option<String> {
    let serial: String = raw
        .trim()
        .chars()
        .filter(|character| !character.is_control())
        .take(MAX_SERIAL_CHARS)
        .collect();
    (!serial.is_empty()).then_some(serial)
}

/// A manufacture date as `YYYY-MM-DD`. The parts must be whole numbers that form a real calendar
/// date with a year from 1990 to 2100. Anything else is `None`, never a guessed date.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
pub(crate) fn manufacture_date(year: f64, month: f64, day: f64) -> Option<String> {
    if [year, month, day].iter().any(|part| part.fract() != 0.0) {
        return None;
    }
    if !MANUFACTURE_YEARS.contains(&year) {
        return None;
    }
    let (year, month, day) = (year as u32, month as u32, day as u32);
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let days_in_month = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return None,
    };
    (1..=days_in_month)
        .contains(&day)
        .then(|| format!("{year:04}-{month:02}-{day:02}"))
}

/// A time estimate in whole minutes.
///
/// `applies` tells whether the device is in the state the estimate is about. A platform estimate
/// in `reported_seconds` wins over `from_energy`, which returns hours. Values that are not finite
/// or exceed a week are dropped.
pub(crate) fn estimate_minutes(
    reported_seconds: Option<f64>,
    applies: bool,
    from_energy: impl FnOnce() -> Option<f64>,
) -> Option<u32> {
    if !applies {
        return None;
    }
    let minutes = reported_seconds
        .filter(|seconds| *seconds > 0.0)
        .map(|seconds| seconds / SECONDS_PER_MINUTE)
        .or_else(|| from_energy().map(|hours| hours * MINUTES_PER_HOUR))?;
    (minutes.is_finite() && (0.0..=MAX_ESTIMATE_MINUTES).contains(&minutes))
        .then(|| minutes.round() as u32)
}
