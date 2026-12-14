use crate::{
    metrics::Metric,
    platform::{probe, probe_with_status},
    scheduler::{Context, Provider, Reading, Status},
};
use serde_json::Value;
use std::{env, path::PathBuf, time::Duration};
use time::OffsetDateTime;

const SCOPE: &str = "physical drive";

/// The slow tier provider that scans the physical drives with the bundled `smartctl`.
pub(crate) struct Smart;

impl Provider for Smart {
    type Output = Vec<Metric>;

    fn collect(&mut self, _context: &Context) -> Vec<Metric> {
        let mut readings = collect();
        readings.push(Metric::new(
            "storage.smart.observed_at",
            "SMART scan time",
            "storage",
            "s",
            OffsetDateTime::now_utc().unix_timestamp() as f64,
            SCOPE,
        ));
        readings
    }
}

/// The rows of one sample for a reading of the [`Smart`] provider.
///
/// A stale scan keeps its values, which carry their own `storage.smart.observed_at`, and gains an
/// unavailable marker. A scan that never ran or aged out is only the marker.
pub(crate) fn rows(reading: &Reading<Vec<Metric>>) -> Vec<Metric> {
    let mut rows = vec![Metric::new(
        "storage.smart.enabled",
        "SMART collection",
        "storage",
        "bool",
        1.,
        SCOPE,
    )];
    if let Some(values) = &reading.value {
        rows.extend(values.iter().cloned());
    }
    match reading.report.status {
        Status::Ok => {}
        Status::Stale => rows.push(unavailable("The last SMART collection is stale.")),
        Status::Unknown => rows.push(unavailable("Waiting for the first SMART collection.")),
    }
    rows
}

fn unavailable(reason: &'static str) -> Metric {
    Metric::missing(
        "storage.smart.status",
        "Drive health",
        "storage",
        "bool",
        SCOPE,
        reason,
    )
}

fn executable() -> Option<PathBuf> {
    let collector = env::current_exe().ok()?;
    let filename = if cfg!(windows) {
        "smartctl.exe"
    } else {
        "smartctl"
    };
    let path = collector.parent()?.join("smartmontools").join(filename);
    path.is_file().then_some(path)
}

fn usable_exit_status(status: i32) -> bool {
    // Device-open and usage errors invalidate the report. An optional command can
    // fail after valid health data has been read, particularly on Apple NVMe.
    (0..=255).contains(&status) && status & 0b11 == 0
}

fn collect() -> Vec<Metric> {
    let Some(executable) = executable() else {
        return vec![unavailable(
            "The bundled SMART tool is missing. Reinstall the NodeStats desktop app.",
        )];
    };
    let Some(program) = executable.to_str() else {
        return vec![unavailable(
            "The smartctl installation path is unavailable.",
        )];
    };
    let database = executable.with_file_name("drivedb.h");
    let Some(database) = database.to_str() else {
        return vec![unavailable(
            "The bundled SMART drive database path is unavailable.",
        )];
    };
    let Some(scan) = probe(program, &["--scan", "--json"])
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    else {
        return vec![unavailable("smartctl could not list drives.")];
    };
    let devices = scan["devices"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    let mut rows = Vec::new();
    let mut readable = 0;
    let mut partial_fields = false;
    for device in devices.iter().take(16) {
        let Some(name) = device["name"]
            .as_str()
            .filter(|name| !name.starts_with('-'))
        else {
            continue;
        };
        let Some(kind) = device["type"]
            .as_str()
            .filter(|kind| !kind.starts_with('-'))
        else {
            continue;
        };
        let report = probe_with_status(
            program,
            &[
                "--all",
                "--json",
                "--drivedb",
                database,
                "--device",
                kind,
                "--",
                name,
            ],
            Duration::from_secs(4),
            false,
            usable_exit_status,
        )
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
        if let Some((report, drive)) = report
            .as_ref()
            .and_then(|report| Some((report, metrics(report)?)))
        {
            partial_fields |= report["smartctl"]["exit_status"]
                .as_u64()
                .is_some_and(|status| status & 4 != 0);
            readable += 1;
            rows.extend(
                drive
                    .into_iter()
                    .filter(|metric| seen.insert(metric.key.clone())),
            );
        }
    }
    if rows.is_empty() {
        rows.push(unavailable("No readable physical drive health was returned. Check device support and collector permissions."));
    } else if readable < devices.len() {
        rows.push(unavailable(
            "Partial drive coverage. Some detected devices could not be read.",
        ));
    } else if partial_fields {
        rows.push(unavailable("Some SMART fields could not be read."));
    }
    rows
}

fn metrics(report: &Value) -> Option<Vec<Metric>> {
    let serial = report["serial_number"].as_str()?.trim();
    if serial.is_empty() {
        return None;
    }
    let model = report["model_name"]
        .as_str()
        .or_else(|| report["product"].as_str())
        .filter(|model| !model.trim().is_empty())
        .unwrap_or("Physical drive");
    let identity = ring::digest::digest(
        &ring::digest::SHA256,
        format!("{model}\0{serial}").as_bytes(),
    );
    let id: String = identity.as_ref()[..12]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let nvme = &report["nvme_smart_health_information_log"];
    let readings = [
        (
            "health",
            "SMART passed",
            "bool",
            report["smart_status"]["passed"].as_bool().map(f64::from),
        ),
        (
            "temperature",
            "Temperature",
            "°C",
            report["temperature"]["current"]
                .as_f64()
                .or_else(|| nvme["temperature"].as_f64()),
        ),
        (
            "endurance",
            "Endurance used",
            "%",
            nvme["percentage_used"].as_f64(),
        ),
        (
            "spare",
            "Available spare",
            "%",
            nvme["available_spare"].as_f64(),
        ),
        (
            "media_errors",
            "Media errors",
            "count",
            nvme["media_errors"].as_f64(),
        ),
        (
            "lifetime_read",
            "Lifetime reads",
            "B",
            nvme["data_units_read"]
                .as_f64()
                .map(|units| units * 512_000.),
        ),
        (
            "lifetime_written",
            "Lifetime writes",
            "B",
            nvme["data_units_written"]
                .as_f64()
                .map(|units| units * 512_000.),
        ),
    ];
    let rows = readings
        .into_iter()
        .filter_map(|(key, label, unit, value)| {
            let value = value
                .filter(|value| value.is_finite() && (key == "temperature" || *value >= 0.))?;
            Some(Metric::new(
                format!("storage.smart.{id}.{key}"),
                format!("{model} · {label}"),
                "storage",
                unit,
                value,
                SCOPE,
            ))
        })
        .collect::<Vec<_>>();
    (!rows.is_empty()).then_some(rows)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::{SectionReport, Tier};
    use serde_json::json;
    use std::sync::Arc;

    fn reading(status: Status, value: Option<Vec<Metric>>) -> Reading<Vec<Metric>> {
        Reading {
            value: value.map(Arc::new),
            report: SectionReport {
                tier: Tier::Slow,
                status,
                collected_at: None,
                partial: false,
                interval_ms: 300_000,
            },
        }
    }

    fn drive_metric() -> Metric {
        Metric::new(
            "storage.smart.abc.health",
            "Drive health",
            "storage",
            "bool",
            1.,
            SCOPE,
        )
    }

    fn keys(rows: &[Metric]) -> Vec<&str> {
        rows.iter().map(|row| row.key.as_str()).collect()
    }

    #[test]
    fn a_fresh_scan_is_reported_with_the_enabled_marker_only() {
        let rows = rows(&reading(Status::Ok, Some(vec![drive_metric()])));
        assert_eq!(
            keys(&rows),
            ["storage.smart.enabled", "storage.smart.abc.health"]
        );
    }

    #[test]
    fn a_stale_scan_keeps_its_values_and_says_it_is_stale() {
        let rows = rows(&reading(Status::Stale, Some(vec![drive_metric()])));
        assert_eq!(
            keys(&rows),
            [
                "storage.smart.enabled",
                "storage.smart.abc.health",
                "storage.smart.status"
            ]
        );
        assert_eq!(rows[2].reason, Some("The last SMART collection is stale."));
    }

    #[test]
    fn an_aged_out_or_missing_scan_is_only_an_unavailable_marker() {
        for reading in [reading(Status::Stale, None), reading(Status::Unknown, None)] {
            let rows = rows(&reading);
            assert_eq!(
                keys(&rows),
                ["storage.smart.enabled", "storage.smart.status"]
            );
            assert_eq!(rows[1].value, None);
        }
    }

    #[test]
    fn optional_command_failures_preserve_usable_health_data() {
        assert!(usable_exit_status(4));
        assert!(usable_exit_status(8));
        assert!(!usable_exit_status(1));
        assert!(!usable_exit_status(6));
    }

    #[test]
    fn nvme_units_and_reported_failure_are_preserved() {
        let report = json!({
            "serial_number": "example-private-serial",
            "model_name": "Example drive",
            "smart_status": {"passed": false},
            "nvme_smart_health_information_log": {
                "data_units_read": 2,
                "data_units_written": 3,
                "percentage_used": 4,
                "available_spare": 99,
                "media_errors": 0
            }
        });
        let rows = metrics(&report).unwrap();
        let value = |key: &str| {
            rows.iter()
                .find(|row| row.key.ends_with(key))
                .unwrap()
                .value
        };
        assert_eq!(value(".health"), Some(0.));
        assert_eq!(value(".lifetime_read"), Some(1_024_000.));
        assert_eq!(value(".lifetime_written"), Some(1_536_000.));
        assert_eq!(value(".media_errors"), Some(0.));
        assert!(
            rows.iter()
                .all(|row| !row.key.contains("example-private-serial"))
        );
        assert!(rows.iter().all(|row| !row.key.ends_with(".temperature")));
    }

    #[test]
    fn missing_identity_and_empty_telemetry_are_not_reported_as_healthy() {
        assert!(metrics(&json!({"smart_status": {"passed": true}})).is_none());
        assert!(metrics(&json!({"serial_number": "serial"})).is_none());
    }
}
