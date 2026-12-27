//! The stability check.
//!
//! A fixed amount of deterministic work runs for the chosen time and every result is verified.
//! Each processor worker is pinned to its own core where the platform allows it and compares the
//! checksum it computes with the one a reference computation produced, so a single faulty core
//! shows up as a wrong checksum of that worker. The memory workers write and read back four
//! patterns over a share of the free memory. The disk worker writes a file in blocks that carry
//! their own number, flushes, and reads it back bypassing the cache. Any wrong value fails the
//! check and is reported with its location.

mod patterns;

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
    workers::Pinning,
};
use patterns::{MemoryPattern, PassCounters};
use serde::{Deserialize, Serialize};
use std::{
    sync::atomic::{AtomicU32, Ordering},
    thread,
    time::{Duration, Instant},
};

const TICK: Duration = Duration::from_secs(1);
const DISK_FILE: &str = "stability-disk.bin";

/// How often one memory pattern completed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PatternPasses {
    pub pattern: String,
    pub passes: u64,
}

/// The stability part of a report.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StabilityReport {
    /// Why the check ended before its planned time, when it did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<StopReason>,
    pub duration_seconds: u32,
    pub verification: Verification,
    pub pinning: Pinning,
    pub cpu_workers: u32,
    pub memory_bytes: u64,
    pub disk_bytes: u64,
    pub patterns: Vec<PatternPasses>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak_celsius: Option<f32>,
    pub verdict: String,
}

/// What a stability run hands back to the runner.
pub(super) struct Outcome {
    pub cases: Vec<CaseResult>,
    pub report: StabilityReport,
    pub status: RunStatus,
}

/// What a stability run needs from the run around it.
pub(super) struct Setup<'a> {
    pub settings: &'a Settings,
    pub environment: &'a Environment<'a>,
    pub control: &'a Control<'a>,
    pub sensors: &'a mut dyn Sensors,
    pub channel: Option<&'a ChannelLink>,
}

/// The reason a stability run of `setup` must not start, or `None` when it may.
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

/// What the workers did, for the report.
struct Work {
    pinned: AtomicU32,
    passes: PassCounters,
}

/// Runs the stability check.
pub(super) fn run(mut setup: Setup<'_>) -> Outcome {
    let settings = setup.settings;
    let environment = setup.environment;
    let control = setup.control;
    let mut monitor = monitor_of(&mut setup);
    let shared = Shared::new(true).counting_into(control.counters());
    let work = Work {
        pinned: AtomicU32::new(0),
        passes: PassCounters::default(),
    };
    let plan = Plan::of(settings);
    let started = Instant::now();
    control.begin(PhaseId::Load);
    let (ending, peak) = run_load(
        settings,
        environment,
        control,
        &shared,
        &work,
        &mut monitor,
        plan,
    );
    let elapsed = started.elapsed();
    control.end(PhaseState::Done);
    conclude(Conclusion {
        settings,
        shared: &shared,
        work: &work,
        plan,
        ending,
        peak,
        elapsed,
    })
}

fn run_load(
    settings: &Settings,
    environment: &Environment<'_>,
    control: &Control<'_>,
    shared: &Shared,
    work: &Work,
    monitor: &mut LoadMonitor<'_>,
    plan: Plan,
) -> (Ending, Option<f32>) {
    let expected = load::expected_checksums(plan.cpu);
    let disk = DiskJob {
        path: environment.scratch.path().join(DISK_FILE),
        blocks: settings.disk_bytes / settings.block_bytes.max(1),
        block_bytes: usize::try_from(settings.block_bytes).unwrap_or(usize::MAX),
    };
    let memory_bytes = worker_memory(settings, plan);
    thread::scope(|scope| {
        for index in 0..plan.cpu {
            let expected = expected.get(index as usize).copied();
            let pinned = &work.pinned;
            scope.spawn(move || load::cpu_worker(index, shared, expected, Some(pinned)));
        }
        for index in 0..plan.memory {
            let passes = &work.passes;
            scope.spawn(move || patterns::memory_worker(index, memory_bytes, shared, passes));
        }
        if plan.disk > 0 {
            let job = &disk;
            scope.spawn(move || load::disk_worker(job, shared));
        }
        let outcome = watch(settings, control, shared, monitor);
        shared.halt.store(true, Ordering::Relaxed);
        outcome
    })
}

fn worker_memory(settings: &Settings, plan: Plan) -> u64 {
    if plan.memory == 0 {
        return 0;
    }
    let share = settings.memory_bytes / u64::from(plan.memory);
    share - share % WORD_BYTES as u64
}

fn watch(
    settings: &Settings,
    control: &Control<'_>,
    shared: &Shared,
    monitor: &mut LoadMonitor<'_>,
) -> (Ending, Option<f32>) {
    let started = Instant::now();
    let mut peak: Option<f32> = None;
    for tick in 1..=u64::from(settings.duration_seconds) {
        let due = started + TICK * u32::try_from(tick).unwrap_or(u32::MAX);
        if let Some(ending) = wait_until(due, control, shared) {
            return (ending, peak);
        }
        let readings = monitor.look();
        peak = hottest(&readings).into_iter().chain(peak).reduce(f32::max);
        if let Some(reason) = monitor.verdict(&readings) {
            return (Ending::Stopped(reason), peak);
        }
    }
    (Ending::Finished, peak)
}

fn hottest(readings: &Readings) -> Option<f32> {
    [SensorGroup::Cpu, SensorGroup::Soc]
        .into_iter()
        .filter_map(|group| readings.hottest(group))
        .reduce(f32::max)
}

struct Conclusion<'a> {
    settings: &'a Settings,
    shared: &'a Shared,
    work: &'a Work,
    plan: Plan,
    ending: Ending,
    peak: Option<f32>,
    elapsed: Duration,
}

fn conclude(conclusion: Conclusion<'_>) -> Outcome {
    let Conclusion {
        settings,
        shared,
        work,
        plan,
        ending,
        peak,
        elapsed,
    } = conclusion;
    let verification = shared.ledger.finish(&settings.cases);
    let failure = shared.failure();
    let stop = ending.stop();
    let pinned = usize::try_from(work.pinned.load(Ordering::Relaxed)).unwrap_or(usize::MAX);
    let report = StabilityReport {
        stop_reason: stop,
        duration_seconds: u32::try_from(elapsed.as_secs()).unwrap_or(u32::MAX),
        pinning: Pinning::of(pinned, plan.cpu as usize),
        cpu_workers: plan.cpu,
        memory_bytes: if plan.memory > 0 {
            settings.memory_bytes
        } else {
            0
        },
        disk_bytes: if plan.disk > 0 {
            settings.disk_bytes
        } else {
            0
        },
        patterns: pattern_passes(plan, &work.passes),
        peak_celsius: peak,
        verdict: verdict(&verification, stop, failure.as_ref(), elapsed),
        verification: verification.clone(),
    };
    let status = load::run_status(ending, failure.is_some(), verification.passed);
    Outcome {
        cases: case_results(settings, &verification, stop, failure.as_ref(), elapsed),
        report,
        status,
    }
}

fn pattern_passes(plan: Plan, passes: &PassCounters) -> Vec<PatternPasses> {
    if plan.memory == 0 {
        return Vec::new();
    }
    MemoryPattern::ALL
        .into_iter()
        .map(|pattern| PatternPasses {
            pattern: pattern.name().to_owned(),
            passes: passes.count(pattern),
        })
        .collect()
}

fn verdict(
    verification: &Verification,
    stop: Option<StopReason>,
    failure: Option<&(CaseKind, String)>,
    elapsed: Duration,
) -> String {
    let seconds = elapsed.as_secs();
    if let Some((case, reason)) = failure {
        return format!("The {} check could not run: {reason}.", case.name());
    }
    if !verification.passed {
        return format!(
            "Not stable: {} wrong result(s) in {seconds} seconds, see the locations below.",
            verification.total_mismatches
        );
    }
    match stop {
        Some(reason) => format!(
            "No wrong result in {seconds} seconds, but the check stopped early: {}.",
            reason.message()
        ),
        None => format!("Stable: no wrong result in {seconds} seconds."),
    }
}

fn case_results(
    settings: &Settings,
    verification: &Verification,
    stop: Option<StopReason>,
    failure: Option<&(CaseKind, String)>,
    elapsed: Duration,
) -> Vec<CaseResult> {
    let duration_ms = u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX);
    settings
        .cases
        .iter()
        .map(|&case| {
            let mismatches = verification
                .cases
                .iter()
                .find(|entry| entry.case == case)
                .map_or(0, |entry| entry.mismatches);
            let (status, reason) = match (failure, stop) {
                (Some((failed, reason)), _) if *failed == case => {
                    (CaseStatus::Failed, Some(reason.clone()))
                }
                (_, _) if mismatches > 0 => (
                    CaseStatus::Failed,
                    Some(format!("{mismatches} wrong result(s)")),
                ),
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
                metrics: vec![Metric::new("mismatches", mismatches as f64, "count")],
                io_mode: None,
                checksum: None,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests;
