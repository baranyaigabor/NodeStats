use super::*;
use super::{
    battery, fans_check,
    feed::Snapshot,
    log_checks,
    log_scan::{Findings, Scan},
    model::{Check, CheckId, Report, Verdict},
    stability::{self, Outcome},
    storage, thermal,
};
use crate::{
    hardware::{
        SourceState,
        fans::{Fan, Fans, metrics as fan_metrics},
        power_devices::model::{BatteryReading, DeviceKind, DeviceSource, PowerDevice},
    },
    metrics::Metric,
    sections::{SectionProvider, Sections},
};
use serde_json::{Value, json};
use std::{env, fs, path::PathBuf, time::Duration};

const UPDATE_VARIABLE: &str = "NODESTATS_UPDATE_GOLDEN";
const OBSERVED_AT: &str = "2026-12-21T10:00:00Z";

fn golden_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("src/hardware_health/golden")
        .join(format!("{name}.json"))
}

fn assert_golden(name: &str, embedded: &str, actual: &Value) {
    if env::var_os(UPDATE_VARIABLE).is_some() {
        let text = serde_json::to_string_pretty(actual).expect("a value serializes");
        fs::write(golden_path(name), format!("{text}\n")).expect("the golden file is writable");
        return;
    }
    let expected: Value = serde_json::from_str(embedded).expect("a golden file is valid JSON");
    assert_eq!(actual, &expected, "golden file {name}");
}

macro_rules! golden {
    ($name:literal, $actual:expr) => {
        assert_golden(
            $name,
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/src/hardware_health/golden/",
                $name,
                ".json"
            )),
            &$actual,
        )
    };
}

fn row(key: &str, label: &str, unit: &'static str, value: f64) -> Metric {
    Metric::new(key, label, "storage", unit, value, "physical drive")
}

fn drive_rows(id: &str, passed: bool, used: f64, media_errors: f64) -> Vec<Metric> {
    let label = |field: &str| format!("APPLE SSD AP0512 · {field}");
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
        row("storage.smart.enabled", "SMART collection", "bool", 1.0),
    ]
}

fn snapshot(drives: Vec<Metric>, fans: &Fans, hottest_celsius: Option<f64>) -> Snapshot {
    Snapshot {
        smart: drives,
        fans: fan_metrics(fans),
        hottest_celsius,
        smart_pending: false,
    }
}

fn battery_reading(health: f64, cycles: u32) -> BatteryReading {
    let mut device = PowerDevice::new(
        "iokit:AppleSmartBattery",
        DeviceKind::Battery,
        DeviceSource::Iokit,
    );
    device.name = Some("Internal battery".into());
    device.health_percent = Some(health);
    device.cycle_count = Some(cycles);
    BatteryReading {
        devices: vec![device],
        mains_online: Some(true),
        state: SourceState::ok(),
    }
}

fn scan(disk: u32, corrected: u32, fatal: u32) -> Scan {
    Ok(Findings {
        disk_io_errors: disk,
        disk_soft_errors: 0,
        external_drives: Vec::new(),
        machine_checks_corrected: corrected,
        machine_checks_fatal: fatal,
    })
}

fn warning_report() -> Report {
    let fans = Fans::Present(vec![
        Fan {
            min: Some(1350.0),
            max: Some(5349.0),
            ..Fan::new(0, 1352.0)
        },
        Fan::new(1, 1462.0),
    ]);
    let snapshot = snapshot(drive_rows("a1b2c3", true, 12.0, 0.0), &fans, Some(61.0));
    let scan = scan(3, 0, 0);
    Report::assemble(
        vec![
            storage::smart_check(Some(&snapshot)),
            storage::wear_check(Some(&snapshot)),
            battery::check_reading(&battery_reading(79.0, 412)),
            Check::unavailable(
                CheckId::MemoryEcc,
                "No EDAC memory controller is registered. The machine has no ECC memory or the driver is not loaded.",
            ),
            log_checks::machine_check(&scan, Some(0)),
            log_checks::disk_io_check(&scan),
            thermal::level_check(2),
            fans_check::check(Some(&snapshot)),
            stability::check(Some(&Outcome::new(0, ""))),
        ],
        OBSERVED_AT.into(),
    )
}

fn critical_report() -> Report {
    let snapshot = snapshot(drive_rows("d4e5f6", false, 96.0, 4.0), &Fans::NoFan, None);
    let scan = scan(30, 2, 1);
    Report::assemble(
        vec![
            storage::smart_check(Some(&snapshot)),
            storage::wear_check(Some(&snapshot)),
            battery::check_reading(&battery_reading(55.0, 1210)),
            Check::new(
                CheckId::MemoryEcc,
                Verdict::Critical,
                "2 uncorrected memory error(s) since boot. Data may have been corrupted.",
            )
            .measured(2.0, "errors"),
            log_checks::machine_check(&scan, Some(0)),
            log_checks::disk_io_check(&scan),
            thermal::level_check(3),
            fans_check::check(Some(&snapshot)),
            stability::check(Some(&Outcome::new(2, "worker 3 of the CPU test"))),
        ],
        OBSERVED_AT.into(),
    )
}

fn unavailable_report() -> Report {
    let scan: Scan = Err("The kernel log is not readable by this account.".into());
    Report::assemble(
        vec![
            storage::smart_check(None),
            storage::wear_check(None),
            battery::check_reading(&BatteryReading::none("this Mac has no battery")),
            Check::unavailable(
                CheckId::MemoryEcc,
                "macOS exposes no memory error counters.",
            ),
            log_checks::machine_check(&scan, None),
            log_checks::disk_io_check(&scan),
            Check::unavailable(
                CheckId::ThermalState,
                "The thermal pressure level could not be read.",
            ),
            fans_check::check(None),
            stability::check(None),
        ],
        OBSERVED_AT.into(),
    )
}

#[test]
fn a_report_with_a_warning_matches_its_golden_file() {
    let report = warning_report();
    assert_eq!(report.overall(), Verdict::Warning);
    golden!(
        "hardware-health-warning",
        serde_json::to_value(&report).unwrap()
    );
}

#[test]
fn a_report_with_critical_checks_matches_its_golden_file() {
    let report = critical_report();
    assert_eq!(report.overall(), Verdict::Critical);
    golden!(
        "hardware-health-critical",
        serde_json::to_value(&report).unwrap()
    );
}

#[test]
fn a_report_where_nothing_could_run_is_unavailable_and_matches_its_golden_file() {
    let report = unavailable_report();
    assert_eq!(report.overall(), Verdict::Unavailable);
    golden!(
        "hardware-health-unavailable",
        serde_json::to_value(&report).unwrap()
    );
}

#[test]
fn the_golden_reports_cover_the_checks_in_a_fixed_order() {
    let ids: Vec<Value> = warning_report()
        .checks()
        .iter()
        .map(|check| serde_json::to_value(check.id()).unwrap())
        .collect();
    assert_eq!(
        ids,
        [
            json!("smart"),
            json!("ssdWear"),
            json!("battery"),
            json!("memoryEcc"),
            json!("machineChecks"),
            json!("diskIoErrors"),
            json!("thermalState"),
            json!("fans"),
            json!("stabilityFailure"),
        ]
    );
}

#[test]
fn the_provider_reports_every_check_and_never_a_pass_for_one_that_could_not_run() {
    let scanner = log_scan::CachedScanner::with(
        Box::new(|| Err("the log is not available in this test".to_owned())),
        Duration::from_secs(60),
    );
    let mut provider = HardwareHealthSection::with_scanner(scanner);
    let report = provider.report(Instant::now(), OffsetDateTime::UNIX_EPOCH);
    assert_eq!(report.checks().len(), 9);
    let disk = report
        .checks()
        .iter()
        .find(|check| check.id() == CheckId::DiskIoErrors)
        .expect("the disk check is in the report");
    assert_eq!(disk.verdict(), Verdict::Unavailable);
}

#[test]
fn the_section_is_delivered_on_change_and_ignores_the_observation_time() {
    let provider = HardwareHealthSection::new();
    assert_eq!(provider.name(), "hardwareHealth");
    assert_eq!(provider.tier(), Tier::Slow);
    assert!(matches!(
        provider.delivery(),
        Delivery::OnChange {
            ignore: ["observedAt"],
            ..
        }
    ));
}

#[test]
fn the_section_registers_beside_the_other_providers() {
    let scheduler = Scheduler::new(Duration::from_secs(1), &crate::config::Sampling::default());
    let mut sections = Sections::new();
    register(&mut sections, &scheduler);
    assert_eq!(sections.names(), [SECTION]);
}

#[test]
fn the_first_report_waits_for_a_settled_sample_or_the_startup_grace_and_then_stays_given() {
    let provider = HardwareHealthSection::new();
    let start = provider.started;
    assert!(!provider.started_up(false, start));
    assert!(!provider.started_up(false, start + STARTUP_GRACE / 2));
    assert!(provider.started_up(true, start + Duration::from_secs(1)));
    assert!(provider.started_up(false, start + Duration::from_secs(2)));

    let late = HardwareHealthSection::new();
    assert!(late.started_up(false, late.started + STARTUP_GRACE));
}
