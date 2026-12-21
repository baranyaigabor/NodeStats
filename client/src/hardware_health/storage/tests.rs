use super::*;
use crate::metrics::Metric;

fn row(key: &str, label: &str, unit: &'static str, value: f64) -> Metric {
    Metric::new(key, label, "storage", unit, value, "physical drive")
}

fn snapshot(rows: Vec<Metric>) -> Snapshot {
    Snapshot {
        smart: rows,
        ..Snapshot::default()
    }
}

fn nvme(id: &str, passed: bool, used: f64, media_errors: f64) -> Vec<Metric> {
    let label = |field: &str| format!("APPLE SSD · {field}");
    vec![
        row(
            &format!("storage.smart.{id}.health"),
            &label("SMART passed"),
            "bool",
            f64::from(u8::from(passed)),
        ),
        row(
            &format!("storage.smart.{id}.endurance"),
            &label("Endurance used"),
            "%",
            used,
        ),
        row(
            &format!("storage.smart.{id}.media_errors"),
            &label("Media errors"),
            "count",
            media_errors,
        ),
    ]
}

fn with_enabled(mut rows: Vec<Metric>) -> Vec<Metric> {
    rows.push(row(SMART_ENABLED_KEY, "SMART collection", "bool", 1.0));
    rows
}

#[test]
fn a_passing_drive_is_ok_and_named_from_its_label() {
    let check = smart_check(Some(&snapshot(with_enabled(nvme("a1", true, 12.0, 0.0)))));
    assert_eq!(check.verdict(), Verdict::Ok);
    assert_eq!(check.items().len(), 1);
    let json = serde_json::to_value(&check).unwrap();
    assert_eq!(json["items"][0]["name"], "APPLE SSD");
}

#[test]
fn a_failed_assessment_is_critical_even_when_another_drive_passes() {
    let mut rows = nvme("a1", true, 3.0, 0.0);
    rows.extend(nvme("b2", false, 3.0, 0.0));
    let check = smart_check(Some(&snapshot(with_enabled(rows))));
    assert_eq!(check.verdict(), Verdict::Critical);
    assert_eq!(check.items().len(), 2);
}

#[test]
fn media_errors_on_a_passing_drive_are_a_warning() {
    let check = smart_check(Some(&snapshot(with_enabled(nvme("a1", true, 3.0, 4.0)))));
    assert_eq!(check.verdict(), Verdict::Warning);
}

#[test]
fn without_a_sample_the_checks_are_unavailable() {
    assert_eq!(smart_check(None).verdict(), Verdict::Unavailable);
    assert_eq!(wear_check(None).verdict(), Verdict::Unavailable);
}

#[test]
fn an_agent_without_smart_collection_says_so_and_never_passes() {
    let check = smart_check(Some(&snapshot(Vec::new())));
    assert_eq!(check.verdict(), Verdict::Unavailable);
    assert_eq!(check.reason(), Some(SMART_OFF));
    assert_eq!(
        wear_check(Some(&snapshot(Vec::new()))).reason(),
        Some(SMART_OFF)
    );
}

#[test]
fn the_reason_of_a_scan_that_found_nothing_is_passed_on() {
    let rows = with_enabled(vec![Metric::missing(
        SMART_STATUS_KEY,
        "Drive health",
        "storage",
        "bool",
        "physical drive",
        "smartctl could not list drives.",
    )]);
    let check = smart_check(Some(&snapshot(rows)));
    assert_eq!(check.verdict(), Verdict::Unavailable);
    assert_eq!(check.reason(), Some("smartctl could not list drives."));
}

#[test]
fn wear_is_judged_per_drive_and_reports_the_worst_one() {
    let mut rows = nvme("a1", true, 10.0, 0.0);
    rows.extend(nvme("b2", true, 96.0, 0.0));
    let check = wear_check(Some(&snapshot(with_enabled(rows))));
    assert_eq!(check.verdict(), Verdict::Critical);
    let json = serde_json::to_value(&check).unwrap();
    assert_eq!(json["value"], 96.0);
    assert_eq!(json["unit"], "%");
}

#[test]
fn a_drive_that_does_not_report_endurance_makes_wear_unavailable() {
    let rows = with_enabled(vec![row(
        "storage.smart.a1.health",
        "SATA · SMART passed",
        "bool",
        1.0,
    )]);
    let check = wear_check(Some(&snapshot(rows)));
    assert_eq!(check.verdict(), Verdict::Unavailable);
    assert_eq!(check.reason(), Some(NO_WEAR));
}
