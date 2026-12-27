//! The thermal state check.
//!
//! macOS publishes its thermal pressure level (nominal, fair, serious, critical) through the
//! notification center, readable by any account. Linux counts thermal throttle events per CPU
//! under `thermal_throttle`, which only Intel CPUs provide. Windows reports its speed limit only
//! to the desktop app, so the agent says it cannot read it.

#[cfg(target_os = "macos")]
mod pressure;
#[cfg(any(target_os = "linux", test))]
mod throttle;

use super::model::Check;
#[cfg(not(all(target_os = "linux", not(test))))]
use super::model::CheckId;
#[cfg(target_os = "linux")]
use super::{counters::CounterHistory, thresholds::THROTTLE_WINDOW_HOURS};
#[cfg(any(target_os = "macos", test))]
use super::{model::Verdict, thresholds};
#[cfg(target_os = "linux")]
use std::time::Duration;
use std::time::Instant;

#[cfg(target_os = "linux")]
const CPU_ROOT: &str = "/sys/devices/system/cpu";
#[cfg(windows)]
const UNAVAILABLE: &str =
    "Windows reports the thermal speed limit to the desktop app only, not to the agent.";
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
const UNAVAILABLE: &str = "This platform reports no thermal state.";

/// The names of the macOS thermal pressure levels.
#[cfg(any(target_os = "macos", test))]
const LEVEL_NAMES: [&str; 4] = ["nominal", "fair", "serious", "critical"];

/// Remembers the throttle counter so a rise within the window can be told from history.
#[derive(Debug)]
pub(crate) struct ThermalMonitor {
    #[cfg(target_os = "linux")]
    throttle: CounterHistory,
}

impl ThermalMonitor {
    /// A monitor that watches throttle events over the window of the threshold table.
    pub(crate) fn new() -> Self {
        Self {
            #[cfg(target_os = "linux")]
            throttle: CounterHistory::new(Duration::from_secs(THROTTLE_WINDOW_HOURS * 3600)),
        }
    }

    /// Reads the thermal state of this machine and judges it.
    #[cfg(target_os = "macos")]
    pub(crate) fn check(&mut self, _now: Instant) -> Check {
        match pressure::level() {
            Some(level) => level_check(level),
            None => Check::unavailable(
                CheckId::ThermalState,
                "The thermal pressure level could not be read.",
            ),
        }
    }

    /// Reads the thermal state of this machine and judges it.
    #[cfg(target_os = "linux")]
    pub(crate) fn check(&mut self, now: Instant) -> Check {
        throttle::check(std::path::Path::new(CPU_ROOT), &mut self.throttle, now)
    }

    /// Reads the thermal state of this machine and judges it.
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    pub(crate) fn check(&mut self, _now: Instant) -> Check {
        Check::unavailable(CheckId::ThermalState, UNAVAILABLE)
    }
}

/// Judges a macOS thermal pressure level, where 0 is nominal and 3 critical.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn level_check(level: u8) -> Check {
    let verdict = thresholds::thermal_state(level);
    let name = LEVEL_NAMES[usize::from(level).min(LEVEL_NAMES.len() - 1)];
    let reason = match verdict {
        Verdict::Ok if level == 0 => "The thermal state is nominal.".to_owned(),
        Verdict::Ok => {
            format!("The thermal state is {name}. The system is warm but does not throttle yet.")
        }
        Verdict::Warning => {
            format!("The thermal state is {name}. The system is reducing performance to stay cool.")
        }
        Verdict::Critical => {
            format!("The thermal state is {name}. The system is heavily throttled.")
        }
        Verdict::Unavailable | Verdict::Unsupported => {
            "The thermal state could not be read.".to_owned()
        }
    };
    Check::new(CheckId::ThermalState, verdict, reason).measured(f64::from(level), "level")
}

#[cfg(test)]
mod tests;
