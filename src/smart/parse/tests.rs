use super::*;
use serde_json::json;

const NVME_APPLE: &str = include_str!("../testdata/nvme-apple.json");
const NVME_FAILING: &str = include_str!("../testdata/nvme-failing.json");
const SATA_SSD: &str = include_str!("../testdata/sata-ssd.json");
const HDD_PACKED: &str = include_str!("../testdata/hdd-packed.json");

fn report(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn rows_of(text: &str) -> Vec<Metric> {
    metrics(&report(text)).expect("the fixture has rows")
}

/// The value of the row whose key ends with `field`, or `None` when the report does not carry it.
fn value(rows: &[Metric], field: &str) -> Option<f64> {
    rows.iter()
        .find(|row| row.key.ends_with(&format!(".{field}")))
        .and_then(|row| row.value)
}

fn fields(rows: &[Metric]) -> Vec<&str> {
    rows.iter()
        .map(|row| row.key.rsplit('.').next().unwrap())
        .collect()
}

#[test]
fn an_nvme_drive_reports_its_power_and_error_counters() {
    let rows = rows_of(NVME_APPLE);
    assert_eq!(value(&rows, "power_on_hours"), Some(1_000.));
    assert_eq!(value(&rows, "power_cycles"), Some(200.));
    assert_eq!(value(&rows, "unsafe_shutdowns"), Some(10.));
    assert_eq!(value(&rows, "critical_warning"), Some(0.));
    assert_eq!(value(&rows, "error_log_entries"), Some(0.));
    assert_eq!(value(&rows, "temperature"), Some(37.));
    assert_eq!(value(&rows, "endurance"), Some(3.));
    assert_eq!(value(&rows, "media_errors"), Some(0.));
}

#[test]
fn a_missing_field_is_absent_and_never_zero() {
    // This Apple drive has no self-test log, so it gets no self-test row. Its SATA attributes do not
    // exist either.
    let apple = rows_of(NVME_APPLE);
    assert!(!fields(&apple).contains(&"self_test"));
    assert!(!fields(&apple).contains(&"reallocated_sectors"));
    // The HDD reports no NVMe health log, so its NVMe-only counters are absent too.
    let hdd = rows_of(HDD_PACKED);
    for field in [
        "critical_warning",
        "error_log_entries",
        "unsafe_shutdowns",
        "spare",
    ] {
        assert!(!fields(&hdd).contains(&field), "{field} must be absent");
    }
}

#[test]
fn an_nvme_drive_with_a_failed_newest_self_test_reports_it() {
    let rows = rows_of(NVME_FAILING);
    assert_eq!(value(&rows, "self_test"), Some(0.));
    assert_eq!(value(&rows, "critical_warning"), Some(13.));
    assert_eq!(value(&rows, "error_log_entries"), Some(37.));
    assert_eq!(value(&rows, "health"), Some(0.));
    assert_eq!(value(&rows, "endurance"), Some(100.));
    assert_eq!(value(&rows, "power_on_hours"), Some(15_000.));
}

#[test]
fn a_sata_ssd_reports_endurance_from_device_statistics_and_no_vendor_attribute() {
    let rows = rows_of(SATA_SSD);
    assert_eq!(value(&rows, "endurance"), Some(7.));
    assert_eq!(value(&rows, "reallocated_sectors"), Some(0.));
    assert_eq!(value(&rows, "crc_errors"), Some(0.));
    assert_eq!(value(&rows, "power_on_hours"), Some(4210.));
    assert_eq!(value(&rows, "power_cycles"), Some(96.));
    assert_eq!(value(&rows, "self_test"), Some(1.));
    // Attribute 177 is a vendor counter, and no pending attribute is listed: neither is invented.
    assert!(!fields(&rows).contains(&"pending_sectors"));
    assert!(!fields(&rows).contains(&"uncorrectable_sectors"));
}

#[test]
fn endurance_is_absent_without_a_defined_source_even_when_a_vendor_attribute_is_present() {
    let mut json = report(SATA_SSD);
    json.as_object_mut()
        .unwrap()
        .remove("ata_device_statistics");
    let rows = metrics(&json).unwrap();
    assert!(!fields(&rows).contains(&"endurance"));
}

#[test]
fn smartctl_endurance_used_is_preferred_for_a_sata_drive() {
    let mut json = report(SATA_SSD);
    json["endurance_used"] = json!({"current_percent": 12});
    let rows = metrics(&json).unwrap();
    assert_eq!(value(&rows, "endurance"), Some(12.));
}

#[test]
fn a_packed_raw_value_is_read_through_its_leading_count() {
    // The raw value is 2^40 + 4 with the count 4 in its string. The string wins.
    let rows = rows_of(HDD_PACKED);
    assert_eq!(value(&rows, "reallocated_sectors"), Some(4.));
    assert_eq!(value(&rows, "pending_sectors"), Some(2.));
    assert_eq!(value(&rows, "crc_errors"), Some(3.));
    assert_eq!(value(&rows, "self_test"), Some(0.));
    assert_eq!(value(&rows, "power_on_hours"), Some(31_000.));
    assert_eq!(value(&rows, "power_cycles"), Some(210.));
}

#[test]
fn a_hdd_has_no_endurance_and_a_missing_attribute_is_absent() {
    let rows = rows_of(HDD_PACKED);
    assert!(!fields(&rows).contains(&"endurance"));
    assert!(!fields(&rows).contains(&"spare"));
    assert!(!fields(&rows).contains(&"uncorrectable_sectors"));
}

#[test]
fn no_serial_leaves_the_machine_in_a_key_or_a_label() {
    for text in [NVME_APPLE, NVME_FAILING, SATA_SSD, HDD_PACKED] {
        let serial = report(text)["serial_number"].as_str().unwrap().to_owned();
        for row in rows_of(text) {
            assert!(!row.key.contains(&serial), "{}", row.key);
            assert!(!row.label.contains(&serial), "{}", row.label);
        }
    }
}

#[test]
fn a_report_without_a_serial_or_telemetry_has_no_rows() {
    assert!(metrics(&json!({"smart_status": {"passed": true}})).is_none());
    assert!(metrics(&json!({"serial_number": "  ", "smart_status": {"passed": true}})).is_none());
    assert!(metrics(&json!({"serial_number": "S"})).is_none());
}

#[test]
fn a_leading_count_needs_a_clean_end_after_the_digits() {
    assert_eq!(leading_count(Some("4")), Some(4.));
    assert_eq!(leading_count(Some(" 12 (0 0 0 0)")), Some(12.));
    assert_eq!(leading_count(Some("0")), Some(0.));
    assert_eq!(leading_count(Some("1234h+5m")), None);
    assert_eq!(leading_count(Some("0x0010")), None);
    assert_eq!(leading_count(Some("")), None);
    assert_eq!(leading_count(None), None);
}

#[test]
fn a_raw_value_without_a_string_is_used_only_when_it_fits_in_32_bits() {
    let table = json!([
        {"id": 5, "raw": {"value": 7}},
        {"id": 197, "raw": {"value": 1099511627780_u64}}
    ]);
    let table = table.as_array().map(Vec::as_slice);
    assert_eq!(attribute(table, REALLOCATED), Some(7.));
    assert_eq!(attribute(table, PENDING), None);
    assert_eq!(attribute(table, UNCORRECTABLE), None);
}

#[test]
fn the_newest_finished_ata_self_test_skips_running_and_aborted_ones() {
    let log = |statuses: &[u64]| {
        let table: Vec<Value> = statuses
            .iter()
            .map(|status| json!({"type": {"value": 2}, "status": {"value": status}}))
            .collect();
        last_self_test(&json!({"ata_smart_self_test_log": {"standard": {"table": table}}}))
    };
    // 0xF9 is running with 90% remaining, 0x19 was aborted by the host, 0x20 was interrupted.
    assert_eq!(log(&[0xF9, 0x19, 0x20, 0x00]), Some(true));
    assert_eq!(log(&[0xF9, 0x79, 0x00]), Some(false));
    assert_eq!(log(&[0xF9, 0x19]), None);
    assert_eq!(log(&[]), None);
}

#[test]
fn an_aborted_nvme_self_test_is_not_a_failure() {
    let log = |results: &[u64]| {
        let table: Vec<Value> = results
            .iter()
            .map(|result| json!({"power_on_hours": 5, "self_test_result": {"value": result}}))
            .collect();
        last_self_test(&json!({"nvme_self_test_log": {"table": table}}))
    };
    assert_eq!(log(&[1, 2, 8, 9, 15]), None);
    assert_eq!(log(&[1, 0]), Some(true));
    assert_eq!(log(&[1, 7]), Some(false));
}

#[test]
fn the_newest_nvme_self_test_is_the_one_with_the_most_power_on_hours() {
    let entry = |hours: u64, result: u64| json!({"power_on_hours": hours, "self_test_result": {"value": result}});
    let newer_first = json!({"nvme_self_test_log": {"table": [entry(900, 5), entry(800, 0)]}});
    assert_eq!(last_self_test(&newer_first), Some(false));
    let unused_first = json!({"nvme_self_test_log": {"table": [entry(0, 15), entry(800, 0)]}});
    assert_eq!(last_self_test(&unused_first), Some(true));
    let tie = json!({"nvme_self_test_log": {"table": [entry(800, 5), entry(800, 0)]}});
    assert_eq!(last_self_test(&tie), Some(false));
    let none = json!({"nvme_self_test_log": {"table": [entry(0, 15)]}});
    assert_eq!(last_self_test(&none), None);
}

#[test]
fn a_drive_past_its_rated_endurance_keeps_its_value() {
    let json = json!({
        "ata_device_statistics": {"pages": [{"table": [
            {"name": "Percentage Used Endurance Indicator", "value": 140}
        ]}]}
    });
    assert_eq!(endurance_used(&json), Some(140.));
}
