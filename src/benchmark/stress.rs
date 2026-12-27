//! The sustained load test.
//!
//! Workers loop the processor, memory and disk workloads at the lowest priority for the chosen
//! time while the run records, once per second, the throughput of every workload together with
//! temperatures, the thermal level, the fan speed and the load of other processes. A cool-down
//! phase without load follows. The report states the burst and sustained speed, when the machine
//! throttled, the temperatures, the thermal state reached, the fan response, the recovery time
//! and the interference, and ends with one sentence. The run stops by itself under the rules of
//! [`crate::benchmark::safety`].

mod figures;
pub(super) mod live;
mod series;
mod verdict;

use super::{
    control::{ChannelLink, Control},
    disk::Environment,
    load::{self, DiskJob, Ending, Plan, Shared, wait_until},
    memory::WORD_BYTES,
    model::{CaseKind, CaseResult, CaseStatus, Metric, RunStatus, Settings},
    monitor::LoadMonitor,
    run_live::{PhaseId, PhaseState},
    safety::{Readings, SensorGroup, StopReason},
    sensors::Sensors,
    verify::Verification,
};
use serde::{Deserialize, Serialize};
use std::{
    sync::atomic::Ordering,
    thread,
    time::{Duration, Instant},
};

use self::{
    figures::Baseline,
    live::Publisher,
    series::{MAX_SERIES_POINTS, Phase, Sample},
};
pub(crate) use self::{
    figures::{Figures, WorkloadFigures},
    series::Series,
};

const TICK: Duration = Duration::from_secs(1);
const POLL: Duration = Duration::from_millis(50);
const MIB: f64 = 1_048_576.0;
const MEGA: f64 = 1_000_000.0;
const DISK_FILE: &str = "stress-disk.bin";
/// The most bytes the series of a report may take inside a command result frame.
pub(crate) const FRAME_SERIES_BYTES: usize = 40 * 1024;

/// The stress part of a report.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StressReport {
    /// Why the run ended before its planned load phase did, when it did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<StopReason>,
    pub load_seconds: u32,
    pub cool_down_seconds: u32,
    pub figures: Figures,
    pub series: Series,
    /// The verification of the results, when `verifyResults` was set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification: Option<Verification>,
    pub verdict: String,
}

impl StressReport {
    /// The same report with a series short enough for a command result frame.
    pub(crate) fn fitted_for_frame(&self) -> Self {
        Self {
            series: self.series.fitted(FRAME_SERIES_BYTES),
            ..self.clone()
        }
    }
}

/// What a stress run hands back to the runner.
pub(super) struct Outcome {
    pub cases: Vec<CaseResult>,
    pub report: StressReport,
    pub status: RunStatus,
}

/// What a stress run needs from the run around it.
pub(super) struct Setup<'a> {
    pub settings: &'a Settings,
    pub environment: &'a Environment<'a>,
    pub control: &'a Control<'a>,
    pub sensors: &'a mut dyn Sensors,
    pub channel: Option<&'a ChannelLink>,
    pub live: Option<&'a Publisher<'a>>,
}

/// The reason a stress run of `setup` must not start, or `None` when it may.
pub(super) fn refusal(setup: &mut Setup<'_>) -> Option<StopReason> {
    let settings = setup.settings;
    let limits = setup.environment.limits;
    let mut monitor = monitor_of(setup);
    let readings = monitor.look();
    monitor.refusal(settings, limits, &readings)
}

fn monitor_of<'a>(setup: &'a mut Setup<'_>) -> LoadMonitor<'a> {
    LoadMonitor::new(
        &mut *setup.sensors,
        setup.environment.space,
        setup.environment.scratch.path(),
        setup.channel,
        setup.settings,
        setup.environment.limits,
    )
}

/// Runs the stress test and its cool-down.
pub(super) fn run(mut setup: Setup<'_>) -> Outcome {
    let settings = setup.settings;
    let environment = setup.environment;
    let control = setup.control;
    let live = setup.live;
    let mut monitor = monitor_of(&mut setup);
    let first = monitor.look();
    let baseline = Baseline {
        celsius: hottest(&first),
        fan_rpm: first.fastest_fan(),
        thermal_source: first.thermal.map(|state| state.source),
    };
    let shared = Shared::new(settings.verify_results).counting_into(control.counters());
    let mut samples = Vec::new();
    let started = Instant::now();
    control.begin(PhaseId::Load);
    let ending = run_load(
        settings,
        environment,
        control,
        &shared,
        &mut monitor,
        Recording {
            samples: &mut samples,
            live,
        },
    );
    let load_elapsed = started.elapsed();
    let stop = ending.stop();
    control.end(PhaseState::Done);
    if wants_cool_down(ending, baseline) {
        control.begin(PhaseId::CoolDown);
        cool_down(
            control,
            &mut monitor,
            baseline,
            environment,
            Recording {
                samples: &mut samples,
                live,
            },
        );
        control.end(PhaseState::Done);
    } else {
        control.close_pending(PhaseId::CoolDown);
    }
    finish(Finish {
        settings,
        shared: &shared,
        samples: &samples,
        baseline,
        ending,
        stop,
        load_elapsed,
    })
}

fn wants_cool_down(ending: Ending, baseline: Baseline) -> bool {
    let useful = baseline.celsius.is_some();
    useful
        && match ending {
            Ending::Finished => true,
            Ending::Stopped(reason) => matches!(
                reason,
                StopReason::Temperature | StopReason::ThermalCritical | StopReason::SpeedLimit
            ),
            Ending::Failed => false,
        }
}

fn hottest(readings: &Readings) -> Option<f32> {
    [SensorGroup::Cpu, SensorGroup::Soc]
        .into_iter()
        .filter_map(|group| readings.hottest(group))
        .reduce(f32::max)
}

fn run_load(
    settings: &Settings,
    environment: &Environment<'_>,
    control: &Control<'_>,
    shared: &Shared,
    monitor: &mut LoadMonitor<'_>,
    recording: Recording<'_, '_>,
) -> Ending {
    let plan = Plan::of(settings);
    let expected = if settings.verify_results {
        load::expected_checksums(plan.cpu)
    } else {
        Vec::new()
    };
    let disk = disk_job(settings, environment);
    let memory_bytes = worker_memory(settings, plan);
    thread::scope(|scope| {
        for index in 0..plan.cpu {
            let expected = expected.get(index as usize).copied();
            scope.spawn(move || load::cpu_worker(index, shared, expected, None));
        }
        for index in 0..plan.memory {
            scope.spawn(move || load::memory_worker(index, memory_bytes, shared));
        }
        if plan.disk > 0 {
            let job = &disk;
            scope.spawn(move || load::disk_worker(job, shared));
        }
        let ending = sample_load(settings, control, shared, monitor, recording);
        shared.halt.store(true, Ordering::Relaxed);
        ending
    })
}

fn worker_memory(settings: &Settings, plan: Plan) -> u64 {
    if plan.memory == 0 {
        return 0;
    }
    let share = settings.memory_bytes / u64::from(plan.memory);
    share - share % WORD_BYTES as u64
}

fn disk_job(settings: &Settings, environment: &Environment<'_>) -> DiskJob {
    DiskJob {
        path: environment.scratch.path().join(DISK_FILE),
        blocks: settings.disk_bytes / settings.block_bytes.max(1),
        block_bytes: usize::try_from(settings.block_bytes).unwrap_or(usize::MAX),
    }
}

fn sample_load(
    settings: &Settings,
    control: &Control<'_>,
    shared: &Shared,
    monitor: &mut LoadMonitor<'_>,
    recording: Recording<'_, '_>,
) -> Ending {
    let Recording { samples, live } = recording;
    let load_started = Instant::now();
    let seconds = u64::from(settings.duration_seconds);
    let mut previous = Snapshot::take(shared);
    let mut previous_at = load_started;
    for tick in 1..=seconds {
        let due = load_started + TICK * u32::try_from(tick).unwrap_or(u32::MAX);
        if let Some(ending) = wait_until(due, control, shared) {
            return ending;
        }
        let now = Instant::now();
        let current = Snapshot::take(shared);
        let readings = monitor.look();
        let elapsed = now
            .duration_since(previous_at)
            .as_secs_f64()
            .max(f64::EPSILON);
        let rates = current.rate_since(previous, elapsed, settings);
        samples.push(sample_of(Phase::Load, rates, &readings));
        publish(live, samples);
        previous = current;
        previous_at = now;
        if let Some(reason) = monitor.verdict(&readings) {
            return Ending::Stopped(reason);
        }
    }
    Ending::Finished
}

fn cool_down(
    control: &Control<'_>,
    monitor: &mut LoadMonitor<'_>,
    baseline: Baseline,
    environment: &Environment<'_>,
    recording: Recording<'_, '_>,
) {
    let Recording { samples, live } = recording;
    let started = Instant::now();
    let target = baseline
        .celsius
        .map(|start| start + figures::RECOVERY_MARGIN_CELSIUS);
    let seconds = environment.limits.cool_down.as_secs();
    for tick in 1..=seconds {
        let due = started + TICK * u32::try_from(tick).unwrap_or(u32::MAX);
        while Instant::now() < due {
            if control.check().is_err() {
                return;
            }
            thread::sleep(POLL.min(due.saturating_duration_since(Instant::now())));
        }
        let readings = monitor.look();
        let sample = sample_of(Phase::CoolDown, Rates::default(), &readings);
        let cooled = target
            .zip(sample.hottest())
            .is_some_and(|(limit, now)| now <= limit);
        samples.push(sample);
        publish(live, samples);
        if cooled {
            return;
        }
    }
}

/// Where a run keeps its seconds, and the live record it refreshes with every new one.
struct Recording<'a, 'p> {
    samples: &'a mut Vec<Sample>,
    live: Option<&'a Publisher<'p>>,
}

fn publish(live: Option<&Publisher<'_>>, samples: &[Sample]) {
    if let Some(publisher) = live {
        publisher.publish(samples);
    }
}

/// The three work counters at one moment.
#[derive(Clone, Copy)]
struct Snapshot {
    cpu: u64,
    memory: u64,
    disk: u64,
}

impl Snapshot {
    fn take(shared: &Shared) -> Self {
        Self {
            cpu: shared.counters.cpu.load(Ordering::Relaxed),
            memory: shared.counters.memory.load(Ordering::Relaxed),
            disk: shared.counters.disk.load(Ordering::Relaxed),
        }
    }

    fn rate_since(self, earlier: Self, seconds: f64, settings: &Settings) -> Rates {
        let rate = |case: CaseKind, work: u64, unit: f64| {
            settings
                .exercises(case)
                .then_some(work as f64 / unit / seconds)
        };
        Rates {
            cpu: rate(CaseKind::Cpu, self.cpu - earlier.cpu, MEGA),
            memory: rate(CaseKind::Memory, self.memory - earlier.memory, MIB),
            disk: rate(CaseKind::Disk, self.disk - earlier.disk, MIB),
        }
    }
}

/// The throughput of the three workloads over one interval.
#[derive(Clone, Copy, Default)]
struct Rates {
    cpu: Option<f64>,
    memory: Option<f64>,
    disk: Option<f64>,
}

fn sample_of(phase: Phase, rates: Rates, readings: &Readings) -> Sample {
    Sample {
        phase,
        cpu: rates.cpu,
        memory: rates.memory,
        disk: rates.disk,
        cpu_celsius: readings.hottest(SensorGroup::Cpu),
        gpu_celsius: readings.hottest(SensorGroup::Gpu),
        soc_celsius: readings.hottest(SensorGroup::Soc),
        thermal_level: readings.thermal.map(|state| state.level),
        fan_rpm: readings.fastest_fan(),
        other_cpu_percent: readings.other_cpu_percent,
    }
}

struct Finish<'a> {
    settings: &'a Settings,
    shared: &'a Shared,
    samples: &'a [Sample],
    baseline: Baseline,
    ending: Ending,
    stop: Option<StopReason>,
    load_elapsed: Duration,
}

fn finish(finish: Finish<'_>) -> Outcome {
    let Finish {
        settings,
        shared,
        samples,
        baseline,
        ending,
        stop,
        load_elapsed,
    } = finish;
    let figures = figures::compute(samples, &settings.cases, baseline);
    let load_seconds = u32::try_from(
        samples
            .iter()
            .filter(|sample| sample.phase == Phase::Load)
            .count(),
    )
    .unwrap_or(u32::MAX);
    let total_seconds = u32::try_from(samples.len()).unwrap_or(u32::MAX);
    let cool_seconds = total_seconds.saturating_sub(load_seconds);
    let failure = shared.failure();
    let verification = settings
        .verify_results
        .then(|| shared.ledger.finish(&settings.cases));
    let verified = verification.as_ref().is_none_or(|checked| checked.passed);
    let report = StressReport {
        verification,
        stop_reason: stop,
        load_seconds,
        cool_down_seconds: cool_seconds,
        verdict: verdict::verdict(&figures, stop, load_seconds),
        series: Series::from_samples(samples, &settings.cases, MAX_SERIES_POINTS),
        figures: figures.clone(),
    };
    let status = load::run_status(ending, failure.is_some(), verified);
    Outcome {
        cases: case_results(settings, &figures, stop, failure.as_ref(), load_elapsed),
        report,
        status,
    }
}

fn case_results(
    settings: &Settings,
    figures: &Figures,
    stop: Option<StopReason>,
    failure: Option<&(CaseKind, String)>,
    load_elapsed: Duration,
) -> Vec<CaseResult> {
    let duration_ms = u64::try_from(load_elapsed.as_millis()).unwrap_or(u64::MAX);
    settings
        .cases
        .iter()
        .map(|&case| {
            let (status, reason) = match (failure, stop) {
                (Some((failed, reason)), _) if *failed == case => {
                    (CaseStatus::Failed, Some(reason.clone()))
                }
                (Some(_), _) => (
                    CaseStatus::Cancelled,
                    Some("stopped because another workload failed".to_owned()),
                ),
                (None, Some(reason)) => (CaseStatus::Cancelled, Some(reason.message().to_owned())),
                (None, None) => (CaseStatus::Ok, None),
            };
            CaseResult {
                case,
                status,
                reason,
                duration_ms,
                metrics: figures
                    .workloads
                    .iter()
                    .find(|workload| workload.case == case)
                    .map(metrics_of)
                    .unwrap_or_default(),
                io_mode: None,
                checksum: None,
            }
        })
        .collect()
}

fn metrics_of(workload: &WorkloadFigures) -> Vec<Metric> {
    vec![
        Metric::new("burst", workload.burst, &workload.unit),
        Metric::new("sustained", workload.sustained, &workload.unit),
        Metric::new("sustainedRatio", workload.sustained_ratio_percent, "%"),
    ]
}

#[cfg(test)]
mod tests;
