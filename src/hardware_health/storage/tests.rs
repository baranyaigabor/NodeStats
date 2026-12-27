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

fn field(id: &str, name: &str, value: f64) -> Metric {
    row(
        &format!("storage.smart.{id}.{name}"),
        &format!("APPLE SSD · {name}"),
        "count",
        value,
    )
}

#[test]
fn a_critical_warning_is_critical_and_names_the_bits_that_are_set() {
    let mut rows = nvme("a1", true, 3.0, 0.0);
    rows.push(field("a1", "critical_warning", 5.0));
    let check = smart_check(Some(&snapshot(with_enabled(rows))));
    assert_eq!(check.verdict(), Verdict::Critical);
    let reason = check.reason().unwrap();
    assert_eq!(
        reason,
        "APPLE SSD reports a critical warning: available spare is below its threshold; NVM subsystem reliability is degraded."
    );
    let json = serde_json::to_value(&check).unwrap();
    assert_eq!(json["items"][0]["verdict"], "critical");
    assert!(
        json["items"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("available spare is below its threshold")
    );
}

#[test]
fn a_temperature_warning_bit_is_named_and_an_unknown_bit_is_numbered() {
    assert_eq!(
        critical_warning_causes(2.0),
        "temperature is outside its threshold"
    );
    assert_eq!(critical_warning_causes(128.0), "bit 7 is set");
    assert_eq!(critical_warning_causes(0.0), "");
}

#[test]
fn pending_sectors_on_a_passing_drive_are_a_warning_with_the_count() {
    let mut rows = nvme("a1", true, 3.0, 0.0);
    rows.push(field("a1", "pending_sectors", 2.0));
    rows.push(field("a1", "reallocated_sectors", 0.0));
    let check = smart_check(Some(&snapshot(with_enabled(rows))));
    assert_eq!(check.verdict(), Verdict::Warning);
    assert_eq!(check.reason(), Some("APPLE SSD has 2 pending sector(s)."));
}

#[test]
fn zero_sectors_are_ok() {
    let mut rows = nvme("a1", true, 3.0, 0.0);
    rows.push(field("a1", "reallocated_sectors", 0.0));
    rows.push(field("a1", "uncorrectable_sectors", 0.0));
    assert_eq!(
        smart_check(Some(&snapshot(with_enabled(rows)))).verdict(),
        Verdict::Ok
    );
}

#[test]
fn a_failed_last_self_test_is_a_warning_and_a_passed_one_is_not() {
    let mut failed = nvme("a1", true, 3.0, 0.0);
    failed.push(field("a1", "self_test", 0.0));
    let check = smart_check(Some(&snapshot(with_enabled(failed))));
    assert_eq!(check.verdict(), Verdict::Warning);
    assert_eq!(check.reason(), Some("APPLE SSD's last self-test failed."));

    let mut passed = nvme("a1", true, 3.0, 0.0);
    passed.push(field("a1", "self_test", 1.0));
    assert_eq!(
        smart_check(Some(&snapshot(with_enabled(passed)))).verdict(),
        Verdict::Ok
    );
}

#[test]
fn crc_errors_are_shown_but_give_no_verdict() {
    let mut rows = nvme("a1", true, 3.0, 0.0);
    rows.push(field("a1", "crc_errors", 900.0));
    let check = smart_check(Some(&snapshot(with_enabled(rows))));
    assert_eq!(check.verdict(), Verdict::Ok);
    assert_eq!(check.items().len(), 1);
}

#[test]
fn a_failed_drive_keeps_the_existing_reason_even_with_a_critical_warning_on_it() {
    let mut rows = nvme("a1", false, 3.0, 4.0);
    rows.push(field("a1", "critical_warning", 1.0));
    let check = smart_check(Some(&snapshot(with_enabled(rows))));
    assert_eq!(
        check.reason(),
        Some("A drive failed its SMART self-assessment.")
    );
    assert_eq!(check.items()[0].verdict(), Verdict::Critical);
}
