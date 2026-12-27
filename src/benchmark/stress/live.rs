//! The live record of a stress run, built from the seconds measured so far.

use super::{
    figures::{BURST_SECONDS, median, round, time_to_throttle},
    series::{Phase, Sample, Series, unit_of},
};
use crate::benchmark::{
    live::{LIVE_WINDOW_POINTS, LiveFile, LivePhase, LiveReport, LiveWorkload},
    model::{CaseKind, RunMode, Settings},
    runner,
};

const PUBLISH_EVERY: usize = 2;

/// Writes the live record of one stress run every few seconds.
pub(in crate::benchmark) struct Publisher<'a> {
    file: &'a LiveFile,
    run_id: &'a str,
    started_at: &'a str,
    planned_load_seconds: u32,
    cases: &'a [CaseKind],
}

impl<'a> Publisher<'a> {
    /// A publisher of the run `run_id` that started at `started_at` with `settings`.
    pub(in crate::benchmark) fn new(
        file: &'a LiveFile,
        run_id: &'a str,
        started_at: &'a str,
        settings: &'a Settings,
    ) -> Self {
        Self {
            file,
            run_id,
            started_at,
            planned_load_seconds: settings.duration_seconds,
            cases: &settings.cases,
        }
    }

    /// Publishes the state after `samples`, on every second sample.
    pub(super) fn publish(&self, samples: &[Sample]) {
        if samples.len().is_multiple_of(PUBLISH_EVERY) {
            self.file.publish(&self.report(samples));
        }
    }

    pub(super) fn report(&self, samples: &[Sample]) -> LiveReport {
        let window_start = samples.len().saturating_sub(LIVE_WINDOW_POINTS);
        let phase = match samples.last().map(|sample| sample.phase) {
            Some(Phase::CoolDown) => LivePhase::CoolDown,
            Some(Phase::Load) | None => LivePhase::Load,
        };
        LiveReport {
            run_id: self.run_id.to_owned(),
            mode: RunMode::Stress,
            phase,
            started_at: self.started_at.to_owned(),
            updated_at: runner::now(),
            elapsed_seconds: seconds(samples.len()),
            planned_load_seconds: self.planned_load_seconds,
            window_start_seconds: seconds(window_start),
            workloads: workloads(samples, self.cases),
            series: Series::from_samples(&samples[window_start..], self.cases, LIVE_WINDOW_POINTS)
                .rounded(),
        }
    }
}

fn seconds(count: usize) -> u32 {
    u32::try_from(count).unwrap_or(u32::MAX)
}

fn workloads(samples: &[Sample], cases: &[CaseKind]) -> Vec<LiveWorkload> {
    let load: Vec<&Sample> = samples
        .iter()
        .filter(|sample| sample.phase == Phase::Load)
        .collect();
    cases
        .iter()
        .filter_map(|&case| workload(&load, case))
        .collect()
}

fn workload(load: &[&Sample], case: CaseKind) -> Option<LiveWorkload> {
    if load.len() < BURST_SECONDS {
        return None;
    }
    let values: Vec<Option<f64>> = load.iter().map(|sample| sample.throughput(case)).collect();
    let burst = median(values.iter().take(BURST_SECONDS).flatten().copied())?;
    Some(LiveWorkload {
        case,
        unit: unit_of(case).to_owned(),
        burst: round(burst),
        time_to_throttle_seconds: time_to_throttle(&values, burst),
    })
}
