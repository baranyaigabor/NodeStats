//! The stability check: the outcome of the last stability run of the benchmark.
//!
//! The benchmark owns the stability run (compute, memory and disk checks that compare results
//! against known answers). It hands the finished outcome to [`publish`], and the health report
//! shows it as the check `stabilityFailure`. Any detected error is `critical`, a run without errors
//! is `ok`, and a machine that never ran the check is `unavailable`: the absence of a run is not
//! a pass. `docs/spec/hardware-health.md` describes how a benchmark result maps to this check.

use super::model::{Check, CheckId, Verdict};
use std::sync::{Mutex, PoisonError};

/// The longest detail text kept of an outcome, in characters.
const MAX_DETAIL_CHARS: usize = 100;
const NEVER_RUN: &str = "No stability check has run on this machine yet.";

static LAST: Mutex<Option<Outcome>> = Mutex::new(None);

/// What a finished stability run found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Outcome {
    errors: u64,
    detail: String,
}

impl Outcome {
    /// An outcome with the number of detected errors and a short statement of where they were found,
    /// for example `worker 3 of the CPU test`. The detail is cut to a bounded length.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn new(errors: u64, detail: impl AsRef<str>) -> Self {
        Self {
            errors,
            detail: detail.as_ref().chars().take(MAX_DETAIL_CHARS).collect(),
        }
    }
}

/// Remembers the outcome of the latest stability run until the next one replaces it.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn publish(outcome: Outcome) {
    *LAST.lock().unwrap_or_else(PoisonError::into_inner) = Some(outcome);
}

/// Remembers an outcome read back from the stored results after a restart, unless a run of this
/// process already published a newer one.
pub(crate) fn restore(outcome: Outcome) {
    LAST.lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get_or_insert(outcome);
}

/// The outcome of the latest stability run: of this process, or restored from the stored results.
pub(crate) fn latest() -> Option<Outcome> {
    LAST.lock().unwrap_or_else(PoisonError::into_inner).clone()
}

/// Judges an outcome. A run that found errors is critical whatever else it measured.
pub(crate) fn check(outcome: Option<&Outcome>) -> Check {
    let Some(outcome) = outcome else {
        return Check::unavailable(CheckId::StabilityFailure, NEVER_RUN);
    };
    if outcome.errors == 0 {
        return Check::new(
            CheckId::StabilityFailure,
            Verdict::Ok,
            "The last stability check found no errors.",
        )
        .measured(0.0, "errors");
    }
    let detail = if outcome.detail.is_empty() {
        String::new()
    } else {
        format!(" {}.", outcome.detail.trim_end_matches('.'))
    };
    Check::new(
        CheckId::StabilityFailure,
        Verdict::Critical,
        format!(
            "The last stability check found {} error(s).{detail}",
            outcome.errors
        ),
    )
    .measured(outcome.errors as f64, "errors")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_machine_that_never_ran_the_check_is_unavailable_and_not_a_pass() {
        let check = check(None);
        assert_eq!(check.verdict(), Verdict::Unavailable);
        assert_eq!(check.reason(), Some(NEVER_RUN));
    }

    #[test]
    fn a_run_without_errors_is_ok() {
        let check = check(Some(&Outcome::new(0, "")));
        assert_eq!(check.verdict(), Verdict::Ok);
    }

    #[test]
    fn any_detected_error_is_critical_and_names_where() {
        let check = check(Some(&Outcome::new(3, "worker 2 of the CPU test.")));
        assert_eq!(check.verdict(), Verdict::Critical);
        let reason = check.reason().expect("a critical check has a reason");
        assert!(reason.contains("3 error(s)"), "{reason}");
        assert!(reason.contains("worker 2 of the CPU test."), "{reason}");
    }

    #[test]
    fn a_long_detail_is_cut() {
        let outcome = Outcome::new(1, "x".repeat(500));
        assert_eq!(outcome.detail.chars().count(), MAX_DETAIL_CHARS);
    }

    #[test]
    fn a_published_outcome_is_the_latest_until_replaced_and_a_restore_never_overrides_it() {
        publish(Outcome::new(0, ""));
        assert_eq!(latest(), Some(Outcome::new(0, "")));
        publish(Outcome::new(2, "memory"));
        assert_eq!(latest(), Some(Outcome::new(2, "memory")));
        restore(Outcome::new(0, "stored"));
        assert_eq!(latest(), Some(Outcome::new(2, "memory")));
    }
}
