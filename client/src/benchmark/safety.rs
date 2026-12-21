//! The automatic stop rules of a load run, decided from the readings of the machine.
//!
//! A stress or stability run stops by itself when the machine is in danger or the user's
//! circumstances changed: a processor or system sensor passes its hard limit, macOS reaches the
//! critical thermal state, Windows lowers the processor speed under a floor for a grace period, the
//! machine switches to battery power, memory or disk space fall under their reserve, or the
//! control channel to the server is lost. The rules are pure, so they are tested with injected
//! readings.

use super::model::{CaseKind, Limits, Settings};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

/// The critical level of the macOS thermal state and of the normalized levels of the other platforms.
pub(crate) const CRITICAL_THERMAL_LEVEL: u8 = 3;
/// The sensor margin under the platform critical temperature at which a run stops.
const CRITICAL_MARGIN_CELSIUS: f32 = 5.0;
const SPEED_LIMIT_FLOOR_PERCENT: u8 = 40;
const SPEED_LIMIT_GRACE: Duration = Duration::from_secs(30);

/// Why a load run ended before it finished its planned load phase.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum StopReason {
    Cancelled,
    TimeBudget,
    Temperature,
    ThermalCritical,
    SpeedLimit,
    OnBattery,
    LowMemory,
    LowDisk,
    ChannelLost,
}

impl StopReason {
    /// The failure code of a command that ended for this reason.
    pub(crate) const fn failure_code(self) -> &'static str {
        match self {
            Self::Cancelled | Self::TimeBudget => "benchmarkCancelled",
            Self::Temperature => "benchmarkTemperature",
            Self::ThermalCritical => "benchmarkThermal",
            Self::SpeedLimit => "benchmarkSpeedLimit",
            Self::OnBattery => "benchmarkBattery",
            Self::LowMemory => "benchmarkMemory",
            Self::LowDisk => "benchmarkDisk",
            Self::ChannelLost => "benchmarkChannelLost",
        }
    }

    /// The sentence shown to the user.
    pub(crate) const fn message(self) -> &'static str {
        match self {
            Self::Cancelled => "The run was stopped on request",
            Self::TimeBudget => "The run used up its time budget",
            Self::Temperature => "A temperature reached its safety limit",
            Self::ThermalCritical => "The system reached the critical thermal state",
            Self::SpeedLimit => "The system held the processor speed below 40% of its maximum",
            Self::OnBattery => "The machine runs on battery power",
            Self::LowMemory => "Available memory fell under its reserve",
            Self::LowDisk => "Free disk space fell under its reserve",
            Self::ChannelLost => "The control channel to the server was lost",
        }
    }

    /// Whether the reason is a safety stop of the agent, not a request or the time budget.
    pub(crate) const fn is_safety(self) -> bool {
        !matches!(self, Self::Cancelled | Self::TimeBudget)
    }
}

/// The part of the machine a temperature sensor belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SensorGroup {
    Cpu,
    Gpu,
    Soc,
}

/// One temperature sensor reading.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct TemperatureReading {
    pub group: SensorGroup,
    pub celsius: f32,
    /// The temperature the platform calls critical for this sensor, when it says.
    pub critical: Option<f32>,
}

/// Where a thermal level comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ThermalSource {
    /// The macOS thermal state: 0 nominal, 1 fair, 2 serious, 3 critical.
    MacosThermalState,
    /// The Linux thermal throttle counters: 0 none, 1 a counter rose recently.
    LinuxThrottleCounter,
    /// The Windows processor speed limit: 0 none, 1 below 100%, 2 below 70%, 3 below 40%.
    WindowsSpeedLimit,
}

/// The thermal level of the machine at one moment, normalized to 0 to 3.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ThermalState {
    pub source: ThermalSource,
    pub level: u8,
}

/// Everything one look at the machine reports. A field the platform cannot read is `None`.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Readings {
    pub temperatures: Vec<TemperatureReading>,
    pub thermal: Option<ThermalState>,
    /// The processor speed as a percentage of the maximum, where the platform reports a limit.
    pub speed_limit_percent: Option<u8>,
    pub on_battery: Option<bool>,
    pub available_memory: Option<u64>,
    pub free_disk: Option<u64>,
    pub channel_alive: Option<bool>,
    pub fan_rpm: Vec<u32>,
    /// The processor share of the whole machine used by processes other than the run.
    pub other_cpu_percent: Option<f32>,
}

impl Readings {
    /// The highest temperature of a group, if the group has a sensor.
    pub(crate) fn hottest(&self, group: SensorGroup) -> Option<f32> {
        self.temperatures
            .iter()
            .filter(|reading| reading.group == group)
            .map(|reading| reading.celsius)
            .reduce(f32::max)
    }

    /// The highest fan speed, if any fan is readable.
    pub(crate) fn fastest_fan(&self) -> Option<u32> {
        self.fan_rpm.iter().copied().max()
    }
}

/// The thresholds the guard applies.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct SafetyLimits {
    /// The temperature at which a processor or system sensor stops the run.
    pub temperature_celsius: f32,
    /// Whether a run may start and continue on battery power.
    pub allow_on_battery: bool,
    pub reserved_memory_bytes: u64,
    /// The free disk space under which the run stops, or `None` while no disk is written.
    pub reserved_disk_bytes: Option<u64>,
}

impl SafetyLimits {
    /// The thresholds of a run of `settings` on a host that allows `limits`.
    pub(crate) fn for_run(settings: &Settings, limits: &Limits) -> Self {
        Self {
            temperature_celsius: limits.temperature_limit_celsius,
            allow_on_battery: settings.allow_on_battery,
            reserved_memory_bytes: limits.reserved_memory_bytes,
            reserved_disk_bytes: settings
                .exercises(CaseKind::Disk)
                .then_some(limits.reserved_free_bytes),
        }
    }
}

/// Applies the stop rules to a series of readings.
#[derive(Debug)]
pub(crate) struct Guard {
    limits: SafetyLimits,
    speed_limited_since: Option<Instant>,
}

impl Guard {
    pub(crate) fn new(limits: SafetyLimits) -> Self {
        Self {
            limits,
            speed_limited_since: None,
        }
    }

    /// The reason to stop at `now` given `readings`, or `None` while the run may continue.
    pub(crate) fn evaluate(&mut self, now: Instant, readings: &Readings) -> Option<StopReason> {
        if readings.channel_alive == Some(false) {
            return Some(StopReason::ChannelLost);
        }
        if readings.on_battery == Some(true) && !self.limits.allow_on_battery {
            return Some(StopReason::OnBattery);
        }
        if self.too_hot(readings) {
            return Some(StopReason::Temperature);
        }
        if readings
            .thermal
            .is_some_and(|state| state.level >= CRITICAL_THERMAL_LEVEL && is_macos(state))
        {
            return Some(StopReason::ThermalCritical);
        }
        if self.speed_limited_for_too_long(now, readings.speed_limit_percent) {
            return Some(StopReason::SpeedLimit);
        }
        self.too_little_room(readings)
    }

    fn too_hot(&self, readings: &Readings) -> bool {
        readings
            .temperatures
            .iter()
            .filter(|reading| matches!(reading.group, SensorGroup::Cpu | SensorGroup::Soc))
            .any(|reading| reading.celsius >= self.limit_of(reading))
    }

    fn limit_of(&self, reading: &TemperatureReading) -> f32 {
        reading
            .critical
            .map_or(self.limits.temperature_celsius, |critical| {
                self.limits
                    .temperature_celsius
                    .min(critical - CRITICAL_MARGIN_CELSIUS)
            })
    }

    fn speed_limited_for_too_long(&mut self, now: Instant, percent: Option<u8>) -> bool {
        match percent {
            Some(percent) if percent < SPEED_LIMIT_FLOOR_PERCENT => {
                let since = *self.speed_limited_since.get_or_insert(now);
                now.duration_since(since) >= SPEED_LIMIT_GRACE
            }
            _ => {
                self.speed_limited_since = None;
                false
            }
        }
    }

    fn too_little_room(&self, readings: &Readings) -> Option<StopReason> {
        if readings
            .available_memory
            .is_some_and(|available| available < self.limits.reserved_memory_bytes)
        {
            return Some(StopReason::LowMemory);
        }
        let reserve = self.limits.reserved_disk_bytes?;
        readings
            .free_disk
            .is_some_and(|free| free < reserve)
            .then_some(StopReason::LowDisk)
    }
}

fn is_macos(state: ThermalState) -> bool {
    state.source == ThermalSource::MacosThermalState
}

#[cfg(test)]
mod tests;
