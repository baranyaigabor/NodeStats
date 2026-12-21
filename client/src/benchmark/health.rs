//! Hands what a verifying run found to the stability check of the hardware health report.

use super::{
    model::{Report, RunStatus},
    store::Store,
    verify::Mismatch,
};
use crate::hardware_health::stability::{self, Outcome};

/// Publishes the verification outcome of a finished run.
///
/// A run that found wrong results always counts. A run that found none counts only when it was
/// not cut short, because a stability check that stopped after a second proves nothing. A run that
/// verified nothing publishes nothing.
pub(super) fn publish(report: &Report) {
    if let Some(outcome) = outcome_of(report) {
        stability::publish(outcome);
    }
}

/// Hands the newest stored verification outcome to the health report, so a restart of the agent
/// does not turn a machine that passed its stability check into one that never ran it.
pub(crate) fn restore(store: &Store) {
    if let Some(outcome) = store.reports().iter().find_map(outcome_of) {
        stability::restore(outcome);
    }
}

fn outcome_of(report: &Report) -> Option<Outcome> {
    let verification = report.verification()?;
    if verification.passed {
        return (report.status == RunStatus::Completed).then(|| Outcome::new(0, ""));
    }
    let detail = verification
        .recorded
        .first()
        .map_or_else(String::new, location_of);
    Some(Outcome::new(verification.total_mismatches, detail))
}

fn location_of(mismatch: &Mismatch) -> String {
    let mut location = match mismatch.worker {
        Some(worker) => format!("worker {worker} of the {} test", mismatch.case.name()),
        None => format!("the {} test", mismatch.case.name()),
    };
    if let Some(pattern) = &mismatch.pattern {
        location.push_str(&format!(", pattern {pattern}"));
    }
    if let Some(offset) = mismatch.offset {
        location.push_str(&format!(", offset {offset}"));
    }
    location
}

#[cfg(test)]
mod tests;
