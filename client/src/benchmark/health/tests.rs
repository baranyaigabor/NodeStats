use super::{location_of, outcome_of};
use crate::benchmark::{
    model::{CaseKind, Report, RunStatus},
    stability::StabilityReport,
    tests::report as empty_report,
    verify::{CaseVerification, Mismatch, Verification},
    workers::Pinning,
};
use crate::hardware_health::stability::Outcome;

fn mismatch(worker: Option<u32>, pattern: Option<&str>, offset: Option<u64>) -> Mismatch {
    Mismatch {
        case: CaseKind::Memory,
        worker,
        offset,
        pattern: pattern.map(str::to_owned),
        expected: "0x1".to_owned(),
        actual: "0x2".to_owned(),
    }
}

fn verification(recorded: Vec<Mismatch>, total: u64) -> Verification {
    Verification {
        passed: total == 0,
        total_mismatches: total,
        cases: vec![CaseVerification {
            case: CaseKind::Memory,
            mismatches: total,
        }],
        recorded,
    }
}

fn report(status: RunStatus, verification: Verification) -> Report {
    let mut report = empty_report("run", "2026-01-01T00:00:00Z", Vec::new());
    report.status = status;
    report.stability = Some(StabilityReport {
        stop_reason: None,
        duration_seconds: 10,
        verification,
        pinning: Pinning::Unsupported,
        cpu_workers: 1,
        memory_bytes: 0,
        disk_bytes: 0,
        patterns: Vec::new(),
        peak_celsius: None,
        verdict: String::new(),
    });
    report
}

#[test]
fn wrong_results_publish_their_count_and_the_first_location() {
    let found = verification(vec![mismatch(Some(3), Some("walking ones"), Some(4096))], 2);
    let outcome = outcome_of(&report(RunStatus::Failed, found)).expect("an outcome");
    assert_eq!(
        outcome,
        Outcome::new(
            2,
            "worker 3 of the memory test, pattern walking ones, offset 4096"
        )
    );
}

#[test]
fn a_finished_run_without_errors_publishes_a_clean_outcome() {
    let clean = verification(Vec::new(), 0);
    let outcome = outcome_of(&report(RunStatus::Completed, clean)).expect("an outcome");
    assert_eq!(outcome, Outcome::new(0, ""));
}

#[test]
fn a_run_cut_short_without_errors_publishes_nothing() {
    let clean = verification(Vec::new(), 0);
    assert_eq!(outcome_of(&report(RunStatus::Cancelled, clean)), None);
}

#[test]
fn a_run_without_verification_publishes_nothing() {
    let plain = empty_report("run", "2026-01-01T00:00:00Z", Vec::new());
    assert_eq!(outcome_of(&plain), None);
}

#[test]
fn a_location_names_only_what_is_known() {
    assert_eq!(
        location_of(&mismatch(None, None, None)),
        "the memory test".to_owned()
    );
    assert_eq!(
        location_of(&mismatch(None, None, Some(8))),
        "the memory test, offset 8".to_owned()
    );
}
