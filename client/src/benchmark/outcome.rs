//! How a test hands its measurement, or the reason it has none, back to the runner.

use super::{
    control::Stop,
    model::{CaseKind, CaseResult, CaseStatus, IoMode, Metric},
};
use std::time::Instant;

/// What a finished test measured.
#[derive(Debug, Default)]
pub(super) struct Measured {
    pub metrics: Vec<Metric>,
    pub checksum: Option<String>,
    pub io_mode: Option<IoMode>,
}

/// Why a test has no measurement.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Abort {
    Stopped(Stop),
    Skipped(String),
    Failed(String),
}

impl From<Stop> for Abort {
    fn from(stop: Stop) -> Self {
        Self::Stopped(stop)
    }
}

/// Turns the outcome of a test that began at `started` into its report entry.
pub(super) fn conclude(
    case: CaseKind,
    started: Instant,
    outcome: Result<Measured, Abort>,
) -> CaseResult {
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let mut result = match outcome {
        Ok(measured) => CaseResult {
            case,
            status: CaseStatus::Ok,
            reason: None,
            duration_ms,
            metrics: measured.metrics,
            io_mode: measured.io_mode,
            checksum: measured.checksum,
        },
        Err(Abort::Stopped(stop)) => {
            CaseResult::without_metrics(case, CaseStatus::Cancelled, stop.reason())
        }
        Err(Abort::Skipped(reason)) => {
            CaseResult::without_metrics(case, CaseStatus::Skipped, &reason)
        }
        Err(Abort::Failed(reason)) => {
            CaseResult::without_metrics(case, CaseStatus::Failed, &reason)
        }
    };
    result.duration_ms = duration_ms;
    result
}

/// Mebibytes per second for `bytes` moved in `seconds`.
pub(super) fn mib_per_second(bytes: u64, seconds: f64) -> f64 {
    const MIB: f64 = 1_048_576.0;
    bytes as f64 / MIB / seconds.max(f64::EPSILON)
}
