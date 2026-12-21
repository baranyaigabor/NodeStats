//! The per-second record of a load run and its bounded wire form.
//!
//! A run keeps one [`Sample`] per second. The wire form is columnar, one array per signal, which
//! keeps a series of [`MAX_SERIES_POINTS`] points small enough for the `benchmark` section. A longer
//! run is downsampled by merging neighbouring samples: throughput and interference by mean,
//! temperature, thermal level and fan speed by maximum.

use crate::benchmark::{model::CaseKind, safety::SensorGroup};
use serde::{Deserialize, Serialize};

/// The most points a stored series has.
pub(crate) const MAX_SERIES_POINTS: usize = 1800;
const ROUNDING: f64 = 10.0;

/// Which part of the run a sample belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Phase {
    Load,
    CoolDown,
}

/// What one second of a run measured. A signal the machine cannot read is `None`.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Sample {
    pub phase: Phase,
    pub cpu: Option<f64>,
    pub memory: Option<f64>,
    pub disk: Option<f64>,
    pub cpu_celsius: Option<f32>,
    pub gpu_celsius: Option<f32>,
    pub soc_celsius: Option<f32>,
    pub thermal_level: Option<u8>,
    pub fan_rpm: Option<u32>,
    pub other_cpu_percent: Option<f32>,
}

impl Sample {
    /// The throughput of `case`.
    pub(crate) fn throughput(&self, case: CaseKind) -> Option<f64> {
        match case {
            CaseKind::Cpu => self.cpu,
            CaseKind::Memory => self.memory,
            CaseKind::Disk => self.disk,
        }
    }

    /// The temperature of a sensor group.
    pub(crate) fn temperature(&self, group: SensorGroup) -> Option<f32> {
        match group {
            SensorGroup::Cpu => self.cpu_celsius,
            SensorGroup::Gpu => self.gpu_celsius,
            SensorGroup::Soc => self.soc_celsius,
        }
    }

    /// The highest of the processor and system temperatures, which is what the safety rules watch.
    pub(crate) fn hottest(&self) -> Option<f32> {
        self.cpu_celsius
            .into_iter()
            .chain(self.soc_celsius)
            .reduce(f32::max)
    }
}

/// The throughput of one workload over the run.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThroughputSeries {
    pub case: CaseKind,
    pub unit: String,
    pub values: Vec<Option<f64>>,
}

/// The temperature of one sensor group over the run.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TemperatureSeries {
    pub group: SensorGroup,
    pub values: Vec<Option<f32>>,
}

/// The signals of a run on one time axis. Point `i` ends `(i + 1) * interval_seconds` seconds after
/// the load started, and the first `load_points` points belong to the load phase.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Series {
    pub interval_seconds: u32,
    pub points: u32,
    pub load_points: u32,
    pub throughput: Vec<ThroughputSeries>,
    pub temperature_celsius: Vec<TemperatureSeries>,
    pub thermal_level: Vec<Option<u8>>,
    pub fan_rpm: Vec<Option<u32>>,
    pub other_cpu_percent: Vec<Option<f32>>,
}

/// The unit a workload reports its throughput in.
pub(crate) const fn unit_of(case: CaseKind) -> &'static str {
    match case {
        CaseKind::Cpu => "Mops/s",
        CaseKind::Memory | CaseKind::Disk => "MiB/s",
    }
}

impl Series {
    /// The columnar form of `samples` for the workloads in `cases`, at most `max_points` long.
    pub(crate) fn from_samples(samples: &[Sample], cases: &[CaseKind], max_points: usize) -> Self {
        let width = samples.len().div_ceil(max_points.max(1)).max(1);
        let merged: Vec<Sample> = samples.chunks(width).map(merge).collect();
        let load_points = samples
            .chunks(width)
            .filter(|chunk| chunk.iter().any(|sample| sample.phase == Phase::Load))
            .count();
        Self {
            interval_seconds: u32::try_from(width).unwrap_or(u32::MAX),
            points: u32::try_from(merged.len()).unwrap_or(u32::MAX),
            load_points: u32::try_from(load_points).unwrap_or(u32::MAX),
            throughput: cases
                .iter()
                .map(|&case| ThroughputSeries {
                    case,
                    unit: unit_of(case).to_owned(),
                    values: merged
                        .iter()
                        .map(|sample| sample.throughput(case))
                        .collect(),
                })
                .collect(),
            temperature_celsius: [SensorGroup::Cpu, SensorGroup::Gpu, SensorGroup::Soc]
                .into_iter()
                .filter(|&group| {
                    merged
                        .iter()
                        .any(|sample| sample.temperature(group).is_some())
                })
                .map(|group| TemperatureSeries {
                    group,
                    values: merged
                        .iter()
                        .map(|sample| sample.temperature(group))
                        .collect(),
                })
                .collect(),
            thermal_level: merged.iter().map(|sample| sample.thermal_level).collect(),
            fan_rpm: merged.iter().map(|sample| sample.fan_rpm).collect(),
            other_cpu_percent: merged
                .iter()
                .map(|sample| sample.other_cpu_percent)
                .collect(),
        }
    }

    /// The same series with the throughput rounded to one decimal, which keeps a live record small.
    pub(crate) fn rounded(mut self) -> Self {
        for series in &mut self.throughput {
            for value in series.values.iter_mut().flatten() {
                *value = (*value * ROUNDING).round() / ROUNDING;
            }
        }
        self
    }

    /// The same series with neighbouring points merged, repeatedly, until its JSON form fits
    /// `max_bytes`. A series that already fits is returned unchanged.
    pub(crate) fn fitted(&self, max_bytes: usize) -> Self {
        let mut series = self.clone();
        while series.points > 1 && series.json_bytes() > max_bytes {
            series = series.halved();
        }
        series
    }

    fn json_bytes(&self) -> usize {
        serde_json::to_vec(self).map_or(0, |bytes| bytes.len())
    }

    fn halved(&self) -> Self {
        Self {
            interval_seconds: self.interval_seconds.saturating_mul(2),
            points: u32::try_from(self.thermal_level.len().div_ceil(2)).unwrap_or(u32::MAX),
            load_points: self.load_points.div_ceil(2),
            throughput: self
                .throughput
                .iter()
                .map(|series| ThroughputSeries {
                    values: pairs(&series.values, mean),
                    ..series.clone()
                })
                .collect(),
            temperature_celsius: self
                .temperature_celsius
                .iter()
                .map(|series| TemperatureSeries {
                    group: series.group,
                    values: pairs(&series.values, highest),
                })
                .collect(),
            thermal_level: pairs(&self.thermal_level, highest),
            fan_rpm: pairs(&self.fan_rpm, highest),
            other_cpu_percent: pairs(&self.other_cpu_percent, mean_f32),
        }
    }
}

fn pairs<T: Copy>(values: &[Option<T>], merge: fn(&[Option<T>]) -> Option<T>) -> Vec<Option<T>> {
    values.chunks(2).map(merge).collect()
}

fn highest<T: Copy + PartialOrd>(values: &[Option<T>]) -> Option<T> {
    values
        .iter()
        .flatten()
        .copied()
        .reduce(|left, right| if right > left { right } else { left })
}

fn mean_f32(values: &[Option<f32>]) -> Option<f32> {
    let present: Vec<f32> = values.iter().flatten().copied().collect();
    (!present.is_empty()).then(|| present.iter().sum::<f32>() / present.len() as f32)
}

fn mean(values: &[Option<f64>]) -> Option<f64> {
    let present: Vec<f64> = values.iter().flatten().copied().collect();
    (!present.is_empty()).then(|| present.iter().sum::<f64>() / present.len() as f64)
}

fn merge(chunk: &[Sample]) -> Sample {
    let phase = if chunk.iter().any(|sample| sample.phase == Phase::Load) {
        Phase::Load
    } else {
        Phase::CoolDown
    };
    let column =
        |read: fn(&Sample) -> Option<f64>| -> Vec<Option<f64>> { chunk.iter().map(read).collect() };
    let readings =
        |read: fn(&Sample) -> Option<f32>| -> Vec<Option<f32>> { chunk.iter().map(read).collect() };
    Sample {
        phase,
        cpu: mean(&column(|sample| sample.cpu)),
        memory: mean(&column(|sample| sample.memory)),
        disk: mean(&column(|sample| sample.disk)),
        cpu_celsius: highest(&readings(|sample| sample.cpu_celsius)),
        gpu_celsius: highest(&readings(|sample| sample.gpu_celsius)),
        soc_celsius: highest(&readings(|sample| sample.soc_celsius)),
        thermal_level: highest(
            &chunk
                .iter()
                .map(|sample| sample.thermal_level)
                .collect::<Vec<_>>(),
        ),
        fan_rpm: highest(
            &chunk
                .iter()
                .map(|sample| sample.fan_rpm)
                .collect::<Vec<_>>(),
        ),
        other_cpu_percent: mean_f32(&readings(|sample| sample.other_cpu_percent)),
    }
}
