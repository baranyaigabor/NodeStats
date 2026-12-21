//! The figures of a stress report, computed from the per-second samples.
//!
//! The definitions follow the plan: burst is the median of the first 10 seconds, sustained the
//! median of the last 60 seconds of the load phase, the time to throttle is the first second after
//! which a 10 second rolling median stays below 90% of burst, recovery is the time the temperature
//! needs to come back within 5 °C of its starting value. Every function is pure.

use super::series::{Phase, Sample, unit_of};
use crate::benchmark::{
    model::CaseKind,
    safety::{SensorGroup, ThermalSource},
};
use serde::{Deserialize, Serialize};

pub(super) const BURST_SECONDS: usize = 10;
const SUSTAINED_SECONDS: usize = 60;
const ROLLING_SECONDS: usize = 10;
const THROTTLE_RATIO: f64 = 0.9;
pub(super) const RECOVERY_MARGIN_CELSIUS: f32 = 5.0;
const INTERFERENCE_THRESHOLD_PERCENT: f32 = 10.0;
const INTERFERENCE_WARNING_SHARE_PERCENT: f64 = 20.0;
const PERCENT: f64 = 100.0;
const ROUNDING: f64 = 10.0;

/// The speed figures of one workload.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkloadFigures {
    pub case: CaseKind,
    pub unit: String,
    pub burst: f64,
    pub sustained: f64,
    pub sustained_ratio_percent: f64,
    /// The second at which the speed fell for good, or `None` when it did not throttle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_to_throttle_seconds: Option<u32>,
}

/// The highest and the steady temperature of one sensor group.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TemperatureFigures {
    pub group: SensorGroup,
    pub peak_celsius: f32,
    pub steady_celsius: f32,
}

/// The highest thermal level the run saw and where the level comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThermalReached {
    pub source: ThermalSource,
    pub level: u8,
}

/// How the fans responded to the load.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FanFigures {
    pub idle_rpm: u32,
    pub peak_rpm: u32,
    pub steady_rpm: u32,
}

/// How long the machine needed to cool down after the load.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Recovery {
    pub seconds: u32,
    /// False when the cool-down ended before the temperature came back, so `seconds` is a cap.
    pub recovered: bool,
}

/// How much other processes loaded the machine during the run.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Interference {
    pub share_percent: f64,
    pub average_percent: f64,
    /// Whether the other load may have distorted the result.
    pub warning: bool,
}

/// The readings taken before the load started.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Baseline {
    pub celsius: Option<f32>,
    pub fan_rpm: Option<u32>,
    pub thermal_source: Option<ThermalSource>,
}

/// Everything a stress report states besides the series.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Figures {
    pub workloads: Vec<WorkloadFigures>,
    pub temperatures: Vec<TemperatureFigures>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thermal_state_reached: Option<ThermalReached>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fan: Option<FanFigures>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<Recovery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interference: Option<Interference>,
}

/// Computes the figures of a run from its samples.
pub(crate) fn compute(samples: &[Sample], cases: &[CaseKind], baseline: Baseline) -> Figures {
    let load: Vec<&Sample> = samples
        .iter()
        .filter(|sample| sample.phase == Phase::Load)
        .collect();
    Figures {
        workloads: cases
            .iter()
            .filter_map(|&case| workload_figures(&load, case))
            .collect(),
        temperatures: [SensorGroup::Cpu, SensorGroup::Gpu, SensorGroup::Soc]
            .into_iter()
            .filter_map(|group| temperature_figures(samples, &load, group))
            .collect(),
        thermal_state_reached: thermal_reached(samples, baseline),
        fan: fan_figures(samples, &load, baseline),
        recovery: recovery(samples, baseline),
        interference: interference(&load),
    }
}

fn workload_figures(load: &[&Sample], case: CaseKind) -> Option<WorkloadFigures> {
    let values: Vec<Option<f64>> = load.iter().map(|sample| sample.throughput(case)).collect();
    let burst = median(values.iter().take(BURST_SECONDS).flatten().copied())?;
    let tail = values.len().saturating_sub(SUSTAINED_SECONDS);
    let sustained = median(values[tail..].iter().flatten().copied())?;
    Some(WorkloadFigures {
        case,
        unit: unit_of(case).to_owned(),
        burst: round(burst),
        sustained: round(sustained),
        sustained_ratio_percent: if burst > 0.0 {
            round(sustained / burst * PERCENT)
        } else {
            0.0
        },
        time_to_throttle_seconds: time_to_throttle(&values, burst),
    })
}

/// The second at which a rolling median fell under 90% of `burst` and stayed there.
///
/// `values` holds one entry per second of the load phase. `None` means the speed held, or the load
/// phase was too short to fill one rolling window.
pub(crate) fn time_to_throttle(values: &[Option<f64>], burst: f64) -> Option<u32> {
    if values.len() < ROLLING_SECONDS || burst <= 0.0 {
        return None;
    }
    let threshold = burst * THROTTLE_RATIO;
    let below: Vec<bool> = values
        .windows(ROLLING_SECONDS)
        .map(|window| median(window.iter().flatten().copied()).is_some_and(|m| m < threshold))
        .collect();
    let last_above = below.iter().rposition(|&under| !under);
    let first_stable_below = last_above.map_or(0, |index| index + 1);
    if first_stable_below >= below.len() {
        return None;
    }
    u32::try_from(first_stable_below + ROLLING_SECONDS).ok()
}

fn temperature_figures(
    samples: &[Sample],
    load: &[&Sample],
    group: SensorGroup,
) -> Option<TemperatureFigures> {
    let peak = samples
        .iter()
        .filter_map(|sample| sample.temperature(group))
        .reduce(f32::max)?;
    let tail = load.len().saturating_sub(SUSTAINED_SECONDS);
    let steady = median(
        load[tail..]
            .iter()
            .filter_map(|sample| sample.temperature(group))
            .map(f64::from),
    )?;
    Some(TemperatureFigures {
        group,
        peak_celsius: peak,
        steady_celsius: round(steady) as f32,
    })
}

fn thermal_reached(samples: &[Sample], baseline: Baseline) -> Option<ThermalReached> {
    let source = baseline.thermal_source?;
    let level = samples
        .iter()
        .filter_map(|sample| sample.thermal_level)
        .max()?;
    Some(ThermalReached { source, level })
}

fn fan_figures(samples: &[Sample], load: &[&Sample], baseline: Baseline) -> Option<FanFigures> {
    let peak = samples.iter().filter_map(|sample| sample.fan_rpm).max()?;
    let tail = load.len().saturating_sub(SUSTAINED_SECONDS);
    let steady = median(
        load[tail..]
            .iter()
            .filter_map(|sample| sample.fan_rpm)
            .map(f64::from),
    )?;
    let idle = baseline
        .fan_rpm
        .or_else(|| load.iter().find_map(|sample| sample.fan_rpm))?;
    Some(FanFigures {
        idle_rpm: idle,
        peak_rpm: peak,
        steady_rpm: steady.round() as u32,
    })
}

fn recovery(samples: &[Sample], baseline: Baseline) -> Option<Recovery> {
    let start = baseline.celsius?;
    let cool: Vec<Option<f32>> = samples
        .iter()
        .filter(|sample| sample.phase == Phase::CoolDown)
        .map(Sample::hottest)
        .collect();
    if cool.iter().all(Option::is_none) {
        return None;
    }
    let target = start + RECOVERY_MARGIN_CELSIUS;
    let recovered_at = cool
        .iter()
        .position(|reading| reading.is_some_and(|celsius| celsius <= target));
    Some(match recovered_at {
        Some(index) => Recovery {
            seconds: u32::try_from(index + 1).unwrap_or(u32::MAX),
            recovered: true,
        },
        None => Recovery {
            seconds: u32::try_from(cool.len()).unwrap_or(u32::MAX),
            recovered: false,
        },
    })
}

fn interference(load: &[&Sample]) -> Option<Interference> {
    let readings: Vec<f32> = load
        .iter()
        .filter_map(|sample| sample.other_cpu_percent)
        .collect();
    if readings.is_empty() {
        return None;
    }
    let count = readings.len() as f64;
    let busy = readings
        .iter()
        .filter(|&&percent| percent > INTERFERENCE_THRESHOLD_PERCENT)
        .count() as f64;
    let share = busy / count * PERCENT;
    let average = readings
        .iter()
        .map(|&percent| f64::from(percent))
        .sum::<f64>()
        / count;
    Some(Interference {
        share_percent: round(share),
        average_percent: round(average),
        warning: share >= INTERFERENCE_WARNING_SHARE_PERCENT,
    })
}

/// The median of `values`, or `None` when there are none.
pub(crate) fn median(values: impl Iterator<Item = f64>) -> Option<f64> {
    let mut sorted: Vec<f64> = values.filter(|value| value.is_finite()).collect();
    if sorted.is_empty() {
        return None;
    }
    sorted.sort_by(f64::total_cmp);
    let middle = sorted.len() / 2;
    Some(if sorted.len() % 2 == 1 {
        sorted[middle]
    } else {
        (sorted[middle - 1] + sorted[middle]) / 2.0
    })
}

pub(super) fn round(value: f64) -> f64 {
    (value * ROUNDING).round() / ROUNDING
}
