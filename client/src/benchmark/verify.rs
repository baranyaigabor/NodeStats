//! The record of results that were computed or stored wrongly during a run.
//!
//! A stress run with `verifyResults` and every stability run compare what the machine produced
//! with what it must produce: the checksum of a processor worker, a memory pattern read back, a
//! disk block read back. A wrong value is a [`Mismatch`]. The [`Ledger`] is shared by all workers,
//! counts every mismatch and keeps the first few with their location, so a single bad core or
//! memory address is visible without an unbounded report.

use super::model::CaseKind;
use serde::{Deserialize, Serialize};
use std::sync::{
    Mutex, PoisonError,
    atomic::{AtomicU64, Ordering},
};

/// The most mismatches kept with their detail. Further ones are only counted.
pub(crate) const MAX_RECORDED_MISMATCHES: usize = 32;

/// One wrong value and where it was found.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Mismatch {
    pub case: CaseKind,
    /// The index of the processor worker, for a processor mismatch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker: Option<u32>,
    /// The byte offset in the memory buffer or the disk file, for a memory or disk mismatch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u64>,
    /// The memory pattern that was read back wrongly.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    pub expected: String,
    pub actual: String,
}

/// The mismatches of one test.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaseVerification {
    pub case: CaseKind,
    pub mismatches: u64,
}

/// The outcome of the verification of a run. It passed when nothing was wrong.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Verification {
    pub passed: bool,
    pub total_mismatches: u64,
    pub cases: Vec<CaseVerification>,
    /// The first mismatches with their location.
    pub recorded: Vec<Mismatch>,
}

/// Collects mismatches from many threads.
#[derive(Debug, Default)]
pub(crate) struct Ledger {
    counts: [AtomicU64; CaseKind::ALL.len()],
    recorded: Mutex<Vec<Mismatch>>,
}

impl Ledger {
    /// Counts `mismatch` and keeps it when there is room.
    pub(crate) fn record(&self, mismatch: Mismatch) {
        self.counts[slot(mismatch.case)].fetch_add(1, Ordering::Relaxed);
        let mut recorded = self.recorded.lock().unwrap_or_else(PoisonError::into_inner);
        if recorded.len() < MAX_RECORDED_MISMATCHES {
            recorded.push(mismatch);
        }
    }

    /// Counts `extra` further mismatches of `case` without a location.
    pub(crate) fn add_uncounted(&self, case: CaseKind, extra: u64) {
        self.counts[slot(case)].fetch_add(extra, Ordering::Relaxed);
    }

    /// The number of mismatches of `case` so far.
    pub(crate) fn count(&self, case: CaseKind) -> u64 {
        self.counts[slot(case)].load(Ordering::Relaxed)
    }

    /// The verification of the tests in `cases`.
    pub(crate) fn finish(&self, cases: &[CaseKind]) -> Verification {
        let per_case: Vec<CaseVerification> = cases
            .iter()
            .map(|&case| CaseVerification {
                case,
                mismatches: self.count(case),
            })
            .collect();
        let total = per_case.iter().map(|case| case.mismatches).sum();
        Verification {
            passed: total == 0,
            total_mismatches: total,
            cases: per_case,
            recorded: self
                .recorded
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone(),
        }
    }
}

fn slot(case: CaseKind) -> usize {
    match case {
        CaseKind::Cpu => 0,
        CaseKind::Memory => 1,
        CaseKind::Disk => 2,
    }
}

/// A value as the hexadecimal text a report carries.
pub(crate) fn hex(value: u64) -> String {
    format!("{value:016x}")
}
