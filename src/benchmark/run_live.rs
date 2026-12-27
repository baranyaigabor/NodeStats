//! The live record of a running benchmark, one shape for the standard test, the storage test and the stress and
//! stability runs. The network speed test keeps its own record. The shape is `BenchmarkRunLiveSchema` of
//! `shared/src/sections/benchmark-live.ts`.
//!
//! The tests count what they do into a [`Meter`]: a few atomic additions per block, never more. A second thread turns
//! those counts into speeds every [`SAMPLE_INTERVAL`] and replaces `run-live.json`, which the desktop app reads and
//! the `benchmark` section delivers as `runLive`. The record is removed when the run ends, however it ends.

use super::{
    live::{read_record, write_record},
    load::Counters,
    model::{CaseKind, Report, RunMode, RunStatus, Settings},
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

/// The file name in the benchmark directory.
pub(crate) const LIVE_FILE: &str = "run-live.json";
/// How often the speeds are sampled and the record is replaced.
pub(crate) const SAMPLE_INTERVAL: Duration = Duration::from_millis(200);
/// Most samples of one record. A longer run thins out its whole course.
pub(crate) const MAX_SAMPLES: usize = 400;
const STALE_AFTER: Duration = Duration::from_secs(10);
/// A phase that ends within this of its last sample needs no sample of its own for the rest.
const SHORTEST_TAIL: Duration = Duration::from_millis(50);
/// The warm-up of a sequential phase of the storage test, and the length from which a phase has one. Both are the
/// figures the report of the phase uses.
const WARMUP: Duration = Duration::from_millis(500);
const LONG_PHASE: Duration = Duration::from_secs(3);
const MAX_VALUE: f64 = 1_000_000_000.0;
const MIB: f64 = 1_048_576.0;
const MEGA: f64 = 1_000_000.0;

/// A phase of a run.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PhaseId {
    CpuSingle,
    CpuMulti,
    MemoryWrite,
    MemoryRead,
    MemoryCopy,
    DiskWrite,
    DiskRead,
    DiskRandomRead,
    DiskRandomWrite,
    Load,
    CoolDown,
}

impl PhaseId {
    /// The unit a test is measured in during this phase. The random phases count operations.
    fn unit(self, case: CaseKind) -> &'static str {
        match (self, case) {
            (Self::DiskRandomRead | Self::DiskRandomWrite, _) => "IOPS",
            (_, CaseKind::Cpu) => "Mops/s",
            (_, CaseKind::Memory | CaseKind::Disk) => "MiB/s",
        }
    }

    /// How much of its unit one counted thing is: a hash round, a byte or an operation.
    fn scale(self, case: CaseKind) -> f64 {
        match (self, case) {
            (Self::DiskRandomRead | Self::DiskRandomWrite, _) => 1.0,
            (_, CaseKind::Cpu) => 1.0 / MEGA,
            (_, CaseKind::Memory | CaseKind::Disk) => 1.0 / MIB,
        }
    }
}

/// Where a phase is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PhaseState {
    Pending,
    Running,
    Done,
    Skipped,
    Failed,
}

/// One phase of the record.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LivePhase {
    pub id: PhaseId,
    pub state: PhaseState,
    /// Absent for a phase that measures several tests at once, or none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
}

/// The newest speed of one test.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Current {
    pub case: CaseKind,
    pub value: f64,
    pub unit: String,
}

/// The speed of one test over a short interval. `at_ms` counts from the start of the phase.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LiveSample {
    pub phase: PhaseId,
    pub case: CaseKind,
    pub at_ms: u64,
    pub value: f64,
    pub warmup: bool,
}

/// The record of a run that is measuring.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunLive {
    pub run_id: String,
    pub mode: RunMode,
    pub test_version: String,
    pub started_at: String,
    pub updated_at: String,
    pub elapsed_ms: u64,
    pub expected_ms: Option<u64>,
    pub phase: Option<PhaseId>,
    pub phases: Vec<LivePhase>,
    pub current: Vec<Current>,
    pub samples: Vec<LiveSample>,
    pub bytes_written: u64,
    pub bytes_read: u64,
    pub planned_write_bytes: Option<u64>,
}

/// What a record says about its run besides the measurement.
#[derive(Clone, Debug)]
pub(crate) struct Header {
    pub run_id: String,
    pub mode: RunMode,
    pub test_version: String,
    pub started_at: String,
}

/// A phase as the run plans it: what it measures.
pub(crate) type Plan = Vec<(PhaseId, Vec<CaseKind>)>;

/// The phases of a run of `settings`, in the order they run. A network speed test has its own record.
pub(crate) fn plan_of(settings: &Settings) -> Plan {
    use CaseKind::{Cpu, Disk, Memory};
    use PhaseId::{
        CoolDown, CpuMulti, CpuSingle, DiskRandomRead, DiskRandomWrite, DiskRead, DiskWrite, Load,
        MemoryCopy, MemoryRead, MemoryWrite,
    };
    match settings.mode {
        RunMode::Standard if settings.volume.is_some() => {
            [DiskWrite, DiskRead, DiskRandomRead, DiskRandomWrite]
                .map(|phase| (phase, vec![Disk]))
                .to_vec()
        }
        RunMode::Standard => settings
            .cases
            .iter()
            .flat_map(|&case| {
                let phases = match case {
                    Cpu if settings.threads > 1 => vec![CpuSingle, CpuMulti],
                    Cpu => vec![CpuSingle],
                    Memory => vec![MemoryWrite, MemoryRead, MemoryCopy],
                    Disk if settings.random_reads > 0 => vec![DiskWrite, DiskRead, DiskRandomRead],
                    Disk => vec![DiskWrite, DiskRead],
                };
                phases.into_iter().map(move |phase| (phase, vec![case]))
            })
            .collect(),
        RunMode::Stress => vec![(Load, settings.cases.clone()), (CoolDown, Vec::new())],
        RunMode::Stability => vec![(Load, settings.cases.clone())],
        RunMode::Network => Vec::new(),
    }
}

/// How long a run of `settings` is expected to take: as long as the newest completed run of the same kind in
/// `reports` (newest first), and for a load run without one the planned load.
pub(crate) fn expected_ms(settings: &Settings, reports: &[Report]) -> Option<u64> {
    let alike = |report: &&Report| {
        let earlier = &report.settings;
        report.status == RunStatus::Completed
            && report.test_version == settings.test_version()
            && earlier.cases == settings.cases
            && earlier.volume == settings.volume
            && earlier.preset == settings.preset
            && earlier.sustained_bytes == settings.sustained_bytes
            && earlier.duration_seconds == settings.duration_seconds
    };
    let earlier = reports.iter().find(alike);
    match settings.mode {
        RunMode::Standard => earlier
            .map(|report| report.cases.iter().map(|case| case.duration_ms).sum())
            .filter(|total| *total > 0),
        RunMode::Stress | RunMode::Stability => {
            let cool_down = earlier
                .and_then(|report| report.stress.as_ref())
                .map_or(0, |stress| stress.cool_down_seconds);
            Some(u64::from(settings.duration_seconds + cool_down) * 1000)
        }
        RunMode::Network => None,
    }
}

/// The counted work of the three tests at one moment.
#[derive(Clone, Copy)]
struct Mark {
    at: Instant,
    work: [u64; 3],
}

struct Planned {
    id: PhaseId,
    cases: Vec<CaseKind>,
    state: PhaseState,
}

/// The phase that runs now.
struct Active {
    index: usize,
    started: Instant,
    /// Where the current value is measured from.
    tick: Mark,
    /// Where the next sample is measured from.
    sample: Mark,
    sampled: bool,
    warmup: bool,
}

/// The samples of one moment, one value per test of the phase.
struct Moment {
    phase: PhaseId,
    at_ms: u64,
    warmup: bool,
    values: Vec<(CaseKind, f64)>,
}

struct Course {
    phases: Vec<Planned>,
    active: Option<Active>,
    current: Vec<Current>,
    moments: Vec<Moment>,
    /// The spacing of the samples. It doubles whenever the record is full.
    interval: Duration,
    expected_ms: Option<u64>,
    planned_write: Option<u64>,
}

/// What a run has counted and the course of its phases.
pub(crate) struct Meter {
    counters: Arc<Counters>,
    started: Instant,
    course: Mutex<Course>,
}

impl std::fmt::Debug for Meter {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Meter")
    }
}

impl Meter {
    /// A meter of a run with the phases of `plan`, all of them still to come.
    pub(crate) fn new(plan: Plan, expected_ms: Option<u64>) -> Self {
        Self {
            counters: Arc::default(),
            started: Instant::now(),
            course: Mutex::new(Course {
                phases: plan
                    .into_iter()
                    .map(|(id, cases)| Planned {
                        id,
                        cases,
                        state: PhaseState::Pending,
                    })
                    .collect(),
                active: None,
                current: Vec::new(),
                moments: Vec::new(),
                interval: SAMPLE_INTERVAL,
                expected_ms,
                planned_write: None,
            }),
        }
    }

    /// The counters the tests add to. The workers of a load run share them.
    pub(super) fn counters(&self) -> Arc<Counters> {
        Arc::clone(&self.counters)
    }

    /// Counts `units` of work of `case`: hash rounds, bytes or operations, as the running phase measures.
    pub(crate) fn add(&self, case: CaseKind, units: u64) {
        self.counters.of(case).fetch_add(units, Ordering::Relaxed);
    }

    /// Counts bytes written to the drive under test.
    pub(crate) fn wrote(&self, bytes: u64) {
        self.counters.written.fetch_add(bytes, Ordering::Relaxed);
    }

    /// Counts bytes read from the drive under test.
    pub(crate) fn read(&self, bytes: u64) {
        self.counters.read.fetch_add(bytes, Ordering::Relaxed);
    }

    /// States the most the sequential write of a storage test is going to write.
    pub(crate) fn plan_write(&self, bytes: u64) {
        self.course().planned_write = Some(bytes);
    }

    /// Starts the phase `id`. A phase that still runs is done. A phase the plan does not have is ignored.
    pub(crate) fn begin(&self, id: PhaseId) {
        self.begin_at(id, Instant::now());
    }

    /// Ends the running phase, if one runs, as `state`.
    pub(crate) fn end(&self, state: PhaseState) {
        self.end_at(state, Instant::now());
    }

    /// Marks the phase `id` as skipped when it has not started.
    pub(crate) fn skip(&self, id: PhaseId) {
        for phase in &mut self.course().phases {
            if phase.id == id && phase.state == PhaseState::Pending {
                phase.state = PhaseState::Skipped;
            }
        }
    }

    /// Closes every phase of `case` once its test is over: the running one ends as `state`, and what never started
    /// is skipped.
    pub(crate) fn close(&self, case: CaseKind, state: PhaseState) {
        let running = {
            let course = self.course();
            course
                .active
                .as_ref()
                .is_some_and(|active| course.phases[active.index].cases.contains(&case))
        };
        if running {
            self.end(state);
        }
        for phase in &mut self.course().phases {
            if phase.state == PhaseState::Pending && phase.cases.contains(&case) {
                phase.state = PhaseState::Skipped;
            }
        }
    }

    fn course(&self) -> MutexGuard<'_, Course> {
        self.course.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn mark(&self, at: Instant) -> Mark {
        Mark {
            at,
            work: [CaseKind::Cpu, CaseKind::Memory, CaseKind::Disk]
                .map(|case| self.counters.of(case).load(Ordering::Relaxed)),
        }
    }

    fn begin_at(&self, id: PhaseId, now: Instant) {
        self.end_at(PhaseState::Done, now);
        let mark = self.mark(now);
        let mut course = self.course();
        let Some(index) = course
            .phases
            .iter()
            .position(|phase| phase.id == id && phase.state == PhaseState::Pending)
        else {
            return;
        };
        course.phases[index].state = PhaseState::Running;
        // The report of a storage test leaves the start of its sequential phases out, so the record marks it.
        let warmup = matches!(id, PhaseId::DiskWrite | PhaseId::DiskRead)
            && course
                .phases
                .iter()
                .any(|phase| phase.id == PhaseId::DiskRandomWrite);
        course.active = Some(Active {
            index,
            started: now,
            tick: mark,
            sample: mark,
            sampled: false,
            warmup,
        });
    }

    fn end_at(&self, state: PhaseState, now: Instant) {
        let mark = self.mark(now);
        let mut course = self.course();
        let Some(active) = course.active.take() else {
            return;
        };
        course.current.clear();
        let tail = now.saturating_duration_since(active.sample.at);
        if state == PhaseState::Done && (!active.sampled || tail >= SHORTEST_TAIL) {
            push(&mut course, &active, mark);
        }
        let id = course.phases[active.index].id;
        course.phases[active.index].state = state;
        // A phase that ended early has no warm-up, its report counts all of it.
        if now.saturating_duration_since(active.started) < LONG_PHASE {
            for moment in course.moments.iter_mut().filter(|m| m.phase == id) {
                moment.warmup = false;
            }
        }
    }

    /// Takes the current speeds, and a sample when the last one is old enough.
    pub(crate) fn tick(&self) {
        self.tick_at(Instant::now());
    }

    fn tick_at(&self, now: Instant) {
        let mark = self.mark(now);
        let mut course = self.course();
        let Some(mut active) = course.active.take() else {
            return;
        };
        let phase = &course.phases[active.index];
        let current = rates(phase, active.tick, mark)
            .into_iter()
            .map(|(case, value)| Current {
                case,
                value,
                unit: phase.id.unit(case).to_owned(),
            })
            .collect();
        course.current = current;
        active.tick = mark;
        // The ticks of the sampling thread jitter, so one a little early still counts.
        if now.saturating_duration_since(active.sample.at) + SAMPLE_INTERVAL / 4 >= course.interval
        {
            push(&mut course, &active, mark);
            active.sample = mark;
            active.sampled = true;
        }
        course.active = Some(active);
    }

    /// The record of the run as it is now.
    pub(crate) fn record(&self, header: &Header) -> RunLive {
        let count = |counter: &std::sync::atomic::AtomicU64| counter.load(Ordering::Relaxed);
        let course = self.course();
        RunLive {
            run_id: header.run_id.clone(),
            mode: header.mode,
            test_version: header.test_version.clone(),
            started_at: header.started_at.clone(),
            updated_at: timestamp(),
            elapsed_ms: millis(self.started.elapsed()),
            expected_ms: course.expected_ms,
            phase: course
                .active
                .as_ref()
                .map(|active| course.phases[active.index].id),
            phases: course
                .phases
                .iter()
                .map(|phase| LivePhase {
                    id: phase.id,
                    state: phase.state,
                    unit: match phase.cases.as_slice() {
                        [case] => Some(phase.id.unit(*case).to_owned()),
                        _ => None,
                    },
                })
                .collect(),
            current: course.current.clone(),
            samples: course
                .moments
                .iter()
                .flat_map(|moment| {
                    moment.values.iter().map(|&(case, value)| LiveSample {
                        phase: moment.phase,
                        case,
                        at_ms: moment.at_ms,
                        value,
                        warmup: moment.warmup,
                    })
                })
                .collect(),
            bytes_written: count(&self.counters.written),
            bytes_read: count(&self.counters.read),
            planned_write_bytes: course.planned_write,
        }
    }
}

/// The speed of every test of `phase` between two marks.
fn rates(phase: &Planned, from: Mark, to: Mark) -> Vec<(CaseKind, f64)> {
    let seconds = to
        .at
        .saturating_duration_since(from.at)
        .as_secs_f64()
        .max(1e-6);
    phase
        .cases
        .iter()
        .map(|&case| {
            let index = case as usize;
            let done = to.work[index].saturating_sub(from.work[index]) as f64;
            let value = (done * phase.id.scale(case) / seconds).min(MAX_VALUE);
            (case, (value * 1000.0).round() / 1000.0)
        })
        .collect()
}

/// Appends the sample from the last one to `mark`, thinning the record out when it is full.
fn push(course: &mut Course, active: &Active, mark: Mark) {
    let phase = &course.phases[active.index];
    if phase.cases.is_empty() {
        return;
    }
    let at = mark.at.saturating_duration_since(active.started);
    let moment = Moment {
        phase: phase.id,
        at_ms: millis(at),
        warmup: active.warmup && at <= WARMUP,
        values: rates(phase, active.sample, mark),
    };
    course.moments.push(moment);
    while count(&course.moments) > MAX_SAMPLES {
        let before = course.moments.len();
        thin(&mut course.moments);
        course.interval *= 2;
        if course.moments.len() == before {
            course.moments.remove(0);
        }
    }
}

fn count(moments: &[Moment]) -> usize {
    moments.iter().map(|moment| moment.values.len()).sum()
}

/// Merges neighbouring moments of the same phase two by two, so the whole course stays in the record.
fn thin(moments: &mut Vec<Moment>) {
    let mut thinned: Vec<Moment> = Vec::with_capacity(moments.len() / 2 + 1);
    let mut open = false;
    for moment in moments.drain(..) {
        match thinned.last_mut() {
            Some(last) if open && last.phase == moment.phase && last.warmup == moment.warmup => {
                last.at_ms = moment.at_ms;
                for (value, (_, other)) in last.values.iter_mut().zip(&moment.values) {
                    value.1 = ((value.1 + other) * 500.0).round() / 1000.0;
                }
                open = false;
            }
            _ => {
                thinned.push(moment);
                open = true;
            }
        }
    }
    *moments = thinned;
}

fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

/// Now, to the millisecond, so every refresh of a record has its own time.
fn timestamp() -> String {
    let time = OffsetDateTime::now_utc();
    time.replace_nanosecond(time.nanosecond() / 1_000_000 * 1_000_000)
        .unwrap_or(time)
        .format(&Rfc3339)
        .unwrap_or_default()
}

/// The place of the live record of one run. Dropping it removes the record.
#[derive(Debug)]
pub(crate) struct LiveFile {
    root: PathBuf,
    path: PathBuf,
}

impl LiveFile {
    /// The record below the benchmark directory `root`.
    pub(super) fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            path: root.join(LIVE_FILE),
        }
    }

    /// Replaces the record. A record that cannot be written is skipped: the live view must never disturb a run.
    fn publish(&self, record: &RunLive) {
        let _ = write_record(&self.root, &self.path, record);
    }
}

impl Drop for LiveFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// The record of the run that is measuring right now, or `None` when there is none or it is stale.
pub(super) fn read(path: &Path) -> Option<RunLive> {
    read_record(path, STALE_AFTER)
}

/// Runs `work` while a second thread samples `meter` and keeps the record in `file` current.
pub(super) fn publishing<R>(
    meter: &Meter,
    file: &LiveFile,
    header: &Header,
    work: impl FnOnce() -> R,
) -> R {
    let done = AtomicBool::new(false);
    let done = &done;
    thread::scope(|scope| {
        let sampler = scope.spawn(move || {
            while !done.load(Ordering::Acquire) {
                file.publish(&meter.record(header));
                thread::park_timeout(SAMPLE_INTERVAL);
                meter.tick();
            }
        });
        // Stops the sampler also when the work unwinds, or the scope would wait for it for ever.
        let stop = Stop {
            done,
            sampler: sampler.thread().clone(),
        };
        let result = work();
        drop(stop);
        result
    })
}

/// Stops the sampling thread when dropped.
struct Stop<'a> {
    done: &'a AtomicBool,
    sampler: thread::Thread,
}

impl Drop for Stop<'_> {
    fn drop(&mut self) {
        self.done.store(true, Ordering::Release);
        self.sampler.unpark();
    }
}

#[cfg(test)]
mod tests;
