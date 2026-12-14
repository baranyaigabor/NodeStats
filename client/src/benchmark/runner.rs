//! Runs the selected tests of one benchmark under the limits, the lock and the cancel request.

use super::{
    control::{Cancel, Control},
    cpu, disk,
    disk::Environment,
    memory,
    model::{
        CaseKind, CaseResult, CaseStatus, Host, Limits, REPORT_VERSION, Report, RunStatus,
        Settings, SettingsError, TEST_VERSION,
    },
    scratch::{Scratch, SpaceProbe},
    store::{InvalidRunId, Store, validate_run_id},
};
use std::{fmt, io, thread};
use sysinfo::System;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const NOT_STARTED: &str = "not started because the run was stopped";

/// Why a run did not happen. A run that started always yields a report, even a failed one.
#[derive(Debug)]
pub(crate) enum RunError {
    InvalidRunId(InvalidRunId),
    Settings(SettingsError),
    /// Another run holds the lock. Only one run exists at a time.
    Busy,
    Storage(io::Error),
}

impl fmt::Display for RunError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidRunId(error) => error.fmt(formatter),
            Self::Settings(error) => error.fmt(formatter),
            Self::Busy => formatter.write_str("another benchmark run is in progress"),
            Self::Storage(error) => write!(formatter, "the benchmark storage failed: {error}"),
        }
    }
}

impl From<io::Error> for RunError {
    fn from(error: io::Error) -> Self {
        Self::Storage(error)
    }
}

/// The result of a dispatch.
#[derive(Debug)]
pub(crate) struct Run {
    pub report: Report,
    /// True when the run id had a stored result, so nothing ran again.
    pub replayed: bool,
}

/// The limits of this machine: its cores and a share of its free memory.
pub(crate) fn host_limits() -> Limits {
    let mut system = System::new();
    system.refresh_memory();
    let headroom = memory_headroom(system.available_memory(), system.free_memory());
    Limits::for_host(logical_cores(), headroom)
}

/// The memory a run may plan with. Some platforms report no available memory, and then the
/// smaller free memory is the conservative figure.
pub(super) fn memory_headroom(available: u64, free: u64) -> u64 {
    if available == 0 { free } else { available }
}

fn logical_cores() -> u32 {
    thread::available_parallelism()
        .map_or(1, |cores| u32::try_from(cores.get()).unwrap_or(u32::MAX))
}

/// Runs benchmarks one at a time, each under a resource budget.
pub(crate) struct Runner<'a> {
    store: &'a Store,
    space: &'a dyn SpaceProbe,
    limits: Limits,
}

impl<'a> Runner<'a> {
    pub(crate) fn new(store: &'a Store, space: &'a dyn SpaceProbe, limits: Limits) -> Self {
        Self {
            store,
            space,
            limits,
        }
    }

    /// Runs the benchmark `run_id`, or returns its stored result when the id was run before.
    ///
    /// Dispatching an id twice never measures twice, whatever settings the second dispatch carries.
    /// The disk test file is removed when the run ends, however it ends. Leftovers of a run that
    /// was killed are removed before the next run starts.
    pub(crate) fn run(
        &self,
        run_id: &str,
        settings: Settings,
        cancel: &Cancel,
    ) -> Result<Run, RunError> {
        validate_run_id(run_id).map_err(RunError::InvalidRunId)?;
        settings
            .validate(&self.limits)
            .map_err(RunError::Settings)?;
        if let Some(report) = self.store.load(run_id) {
            return Ok(replay(report));
        }
        let lock = self.store.lock()?.ok_or(RunError::Busy)?;
        if let Some(report) = self.store.load(run_id) {
            return Ok(replay(report));
        }
        self.store.sweep(&lock);
        let report = self.execute(run_id, settings, cancel)?;
        self.store.save(&report)?;
        Ok(Run {
            report,
            replayed: false,
        })
    }

    fn execute(
        &self,
        run_id: &str,
        settings: Settings,
        cancel: &Cancel,
    ) -> Result<Report, RunError> {
        let started_at = now();
        let scratch = Scratch::create(&self.store.scratch_root(), run_id)?;
        let environment = Environment {
            scratch: &scratch,
            space: self.space,
            limits: &self.limits,
        };
        let control = Control::new(cancel, self.limits.max_duration);
        let cases = run_cases(&settings, &environment, &control);
        drop(scratch);
        Ok(Report {
            version: REPORT_VERSION,
            run_id: run_id.to_owned(),
            test_version: TEST_VERSION.to_owned(),
            status: run_status(&cases),
            started_at,
            finished_at: now(),
            host: host(),
            settings,
            cases,
        })
    }
}

fn replay(report: Report) -> Run {
    Run {
        report,
        replayed: true,
    }
}

fn run_cases(settings: &Settings, environment: &Environment, control: &Control) -> Vec<CaseResult> {
    let mut results = Vec::with_capacity(settings.cases.len());
    let mut stopped = false;
    for &case in &settings.cases {
        if stopped {
            results.push(CaseResult::without_metrics(
                case,
                CaseStatus::Skipped,
                NOT_STARTED,
            ));
            continue;
        }
        let result = match case {
            CaseKind::Cpu => cpu::run(settings, control),
            CaseKind::Memory => memory::run(settings, control),
            CaseKind::Disk => disk::run(settings, environment, control),
        };
        stopped = result.status == CaseStatus::Cancelled;
        results.push(result);
    }
    results
}

pub(super) fn run_status(cases: &[CaseResult]) -> RunStatus {
    let has = |status| cases.iter().any(|case| case.status == status);
    if has(CaseStatus::Cancelled) {
        RunStatus::Cancelled
    } else if has(CaseStatus::Failed) {
        RunStatus::Failed
    } else {
        RunStatus::Completed
    }
}

fn host() -> Host {
    Host {
        os: std::env::consts::OS.to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        logical_cores: logical_cores(),
    }
}

/// The current time in UTC, to the second, so timestamps order as text.
fn now() -> String {
    let time = OffsetDateTime::now_utc();
    time.replace_nanosecond(0)
        .unwrap_or(time)
        .format(&Rfc3339)
        .unwrap_or_default()
}
