//! The wire model of the `power` section.
//!
//! Optional fields are left out when the source does not report them, so a missing value never
//! looks like a measured zero. `chargeRateW` is positive while the device charges and negative
//! while it discharges.

use crate::hardware::{SourceState, SourceStatus};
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
#[derive(Clone, Debug, PartialEq, Serialize)]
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

/// Rounds `value` to `digits` decimal places.
pub(crate) fn round(value: f64, digits: i32) -> f64 {
    let factor = 10f64.powi(digits);
    (value * factor).round() / factor
}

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
