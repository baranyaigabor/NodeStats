//! The one sentence that sums up a stress run.

use super::figures::{Figures, ThermalReached};
use crate::benchmark::safety::{StopReason, ThermalSource};

const SECONDS_PER_MINUTE: u32 = 60;

/// The verdict of a run, for example "Throttles after 3 min 20 s, sustains 78% of burst, reached
/// serious thermal state". A run that stopped early says why first.
pub(crate) fn verdict(figures: &Figures, stop: Option<StopReason>, load_seconds: u32) -> String {
    let mut parts = Vec::new();
    if let Some(reason) = stop.filter(|reason| reason.is_safety()) {
        parts.push(format!(
            "Stopped after {}: {}",
            duration(load_seconds),
            reason.message().to_lowercase()
        ));
    } else if stop == Some(StopReason::Cancelled) {
        parts.push(format!(
            "Stopped on request after {}",
            duration(load_seconds)
        ));
    }
    if let Some(primary) = figures.workloads.first() {
        parts.push(match primary.time_to_throttle_seconds {
            Some(seconds) => format!("Throttles after {}", duration(seconds)),
            None => "Did not throttle".to_owned(),
        });
        parts.push(format!(
            "sustains {:.0}% of burst",
            primary.sustained_ratio_percent
        ));
    }
    if let Some(reached) = figures.thermal_state_reached.and_then(describe_thermal) {
        parts.push(reached);
    }
    if figures
        .interference
        .is_some_and(|interference| interference.warning)
    {
        parts.push("other processes loaded the machine, so the result may be distorted".to_owned());
    }
    let sentence = parts.join(", ");
    capitalize(&sentence)
}

fn describe_thermal(reached: ThermalReached) -> Option<String> {
    if reached.level == 0 {
        return None;
    }
    Some(match reached.source {
        ThermalSource::MacosThermalState => format!(
            "reached {} thermal state",
            match reached.level {
                1 => "fair",
                2 => "serious",
                _ => "critical",
            }
        ),
        ThermalSource::WindowsSpeedLimit => format!(
            "the processor speed was limited below {}%",
            match reached.level {
                1 => 100,
                2 => 70,
                _ => 40,
            }
        ),
        ThermalSource::LinuxThrottleCounter => "the kernel recorded thermal throttling".to_owned(),
    })
}

/// A time as minutes and seconds, for example `3 min 20 s`, `2 min` or `45 s`.
pub(crate) fn duration(seconds: u32) -> String {
    let minutes = seconds / SECONDS_PER_MINUTE;
    let rest = seconds % SECONDS_PER_MINUTE;
    match (minutes, rest) {
        (0, rest) => format!("{rest} s"),
        (minutes, 0) => format!("{minutes} min"),
        (minutes, rest) => format!("{minutes} min {rest} s"),
    }
}

fn capitalize(text: &str) -> String {
    let mut characters = text.chars();
    characters
        .next()
        .map(|first| first.to_uppercase().collect::<String>() + characters.as_str())
        .unwrap_or_default()
}
