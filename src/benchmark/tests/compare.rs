use super::{direct_mode, ok_case, report};
use crate::benchmark::{
    compare::{Incomparable, compare},
    model::{CaseKind, CaseResult, CaseStatus, Report},
};

fn run(run_id: &str, cpu: f64, disk: f64, direct_io: bool) -> Report {
    report(
        run_id,
        "2026-12-14T10:00:00Z",
        vec![
            ok_case(CaseKind::Cpu, &[("singleThread", cpu)], None),
            ok_case(
                CaseKind::Disk,
                &[("sequentialWrite", disk)],
                Some(direct_mode(direct_io)),
            ),
        ],
    )
}

#[test]
fn results_of_the_same_test_version_compare_as_ratios() {
    let comparison = compare(
        &run("base", 100.0, 200.0, true),
        &run("next", 150.0, 100.0, true),
    )
    .unwrap();
    assert_eq!(comparison.test_version, "1");
    assert_eq!(comparison.base_run_id, "base");
    assert_eq!(comparison.candidate_run_id, "next");
    assert_eq!(comparison.changes.len(), 2);
    assert_eq!(comparison.changes[0].metric, "singleThread");
    assert!((comparison.changes[0].ratio - 1.5).abs() < f64::EPSILON);
    assert!((comparison.changes[1].ratio - 0.5).abs() < f64::EPSILON);
    assert!(comparison.excluded.is_empty());
}

#[test]
fn results_of_different_test_versions_are_never_compared() {
    let base = run("base", 100.0, 200.0, true);
    let mut candidate = run("next", 100.0, 200.0, true);
    candidate.test_version = "2".to_owned();
    assert_eq!(
        compare(&base, &candidate),
        Err(Incomparable::TestVersion {
            base: "1".to_owned(),
            candidate: "2".to_owned()
        })
    );
}

#[test]
fn results_measured_with_different_settings_are_not_compared() {
    let base = run("base", 100.0, 200.0, true);
    let mut candidate = run("next", 100.0, 200.0, true);
    candidate.settings.memory_bytes *= 2;
    assert_eq!(compare(&base, &candidate), Err(Incomparable::Settings));
}

#[test]
fn a_disk_test_with_another_io_mode_is_excluded_not_compared() {
    let comparison = compare(
        &run("base", 100.0, 200.0, true),
        &run("next", 110.0, 20.0, false),
    )
    .unwrap();
    assert_eq!(comparison.changes.len(), 1);
    assert_eq!(comparison.changes[0].case, CaseKind::Cpu);
    assert_eq!(comparison.excluded.len(), 1);
    assert_eq!(comparison.excluded[0].case, CaseKind::Disk);
    assert!(comparison.excluded[0].reason.contains("I/O mode"));
}

#[test]
fn a_test_that_was_skipped_in_one_run_is_excluded() {
    let base = run("base", 100.0, 200.0, true);
    let mut candidate = run("next", 100.0, 200.0, true);
    candidate.cases[1] =
        CaseResult::without_metrics(CaseKind::Disk, CaseStatus::Skipped, "not enough free space");
    let comparison = compare(&base, &candidate).unwrap();
    assert_eq!(comparison.changes.len(), 1);
    assert_eq!(comparison.excluded[0].case, CaseKind::Disk);
}

#[test]
fn a_missing_test_in_the_candidate_is_excluded() {
    let base = run("base", 100.0, 200.0, true);
    let mut candidate = run("next", 100.0, 200.0, true);
    candidate.cases.pop();
    let comparison = compare(&base, &candidate).unwrap();
    assert_eq!(comparison.excluded.len(), 1);
}

#[test]
fn results_without_a_shared_metric_are_not_comparable() {
    let base = report(
        "base",
        "2026-12-14T10:00:00Z",
        vec![ok_case(CaseKind::Cpu, &[("singleThread", 1.0)], None)],
    );
    let candidate = report(
        "next",
        "2026-12-14T10:00:00Z",
        vec![ok_case(CaseKind::Cpu, &[("multiThread", 1.0)], None)],
    );
    assert_eq!(
        compare(&base, &candidate),
        Err(Incomparable::NoCommonMetrics)
    );
}

#[test]
fn a_zero_base_value_has_no_ratio() {
    let comparison = compare(
        &run("base", 0.0, 200.0, true),
        &run("next", 100.0, 200.0, true),
    )
    .unwrap();
    assert_eq!(comparison.changes.len(), 1);
    assert_eq!(comparison.changes[0].case, CaseKind::Disk);
}

#[test]
fn an_incomparable_pair_explains_itself() {
    let message = Incomparable::TestVersion {
        base: "1".to_owned(),
        candidate: "2".to_owned(),
    }
    .to_string();
    assert!(message.contains("different test versions"));
}
