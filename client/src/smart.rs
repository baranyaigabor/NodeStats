use crate::{
    metrics::Metric,
    platform::{ProbeFailure, probe_detailed},
    scheduler::{Availability, Context, Provider, Reading, Status},
};
use serde_json::Value;
use std::{env, path::PathBuf, time::Duration};
use time::OffsetDateTime;

const SCOPE: &str = "physical drive";
/// The reason of the status row while the first scan has not finished.
pub(crate) const WAITING_REASON: &str = "Waiting for the first SMART collection.";

const DENIED_MARKERS: [&str; 4] = [
    "permission denied",
    "operation not permitted",
    "access is denied",
    "access denied",
];

/// The slow tier provider that scans the physical drives with the bundled `smartctl`.
///
/// A host without the tool or without a drive that supports SMART reports `unsupported`. A host
/// where every listed drive refuses access reports `denied`.
#[derive(Default)]
pub(crate) struct Smart {
    availability: Availability,
}

impl Provider for Smart {
    type Output = Vec<Metric>;

    fn collect(&mut self, _context: &Context) -> Vec<Metric> {
        let Collected {
            mut rows,
            availability,
        } = collect();
        self.availability = availability;
        rows.push(Metric::new(
            "storage.smart.observed_at",
            "SMART scan time",
            "storage",
            "s",
            OffsetDateTime::now_utc().unix_timestamp() as f64,
            SCOPE,
        ));
        rows
    }

    fn availability(&self) -> Availability {
        self.availability
    }
}

struct Collected {
    rows: Vec<Metric>,
    availability: Availability,
}

impl Collected {
    fn readable(rows: Vec<Metric>) -> Self {
        Self {
            rows,
            availability: Availability::Available,
        }
    }

    fn blocked(availability: Availability) -> Self {
        Self {
            rows: Vec::new(),
            availability,
        }
    }
}

struct Survey {
    listed: usize,
    readable: usize,
    denied: usize,
}

impl Survey {
    fn availability(&self) -> Availability {
        if self.listed == 0 {
            Availability::Unsupported
        } else if self.readable == 0 && self.denied > 0 {
            Availability::Denied
        } else {
            Availability::Available
        }
    }
}

fn permission_denied(report: &Value) -> bool {
    report["smartctl"]["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|message| message["string"].as_str())
        .any(|text| {
            let text = text.to_ascii_lowercase();
            DENIED_MARKERS.iter().any(|marker| text.contains(marker))
        })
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
        Status::Unknown => rows.push(unavailable(WAITING_REASON)),
        Status::Denied => rows.push(unavailable(
            "Access to the physical drives was denied. Run the collector with disk access.",
        )),
        Status::Unsupported => rows.push(unavailable(
            "SMART is not available here. The bundled smartctl is missing or no drive supports SMART.",
        )),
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

fn collect() -> Collected {
    collect_with(executable())
}

fn collect_with(executable: Option<PathBuf>) -> Collected {
    let Some(executable) = executable else {
        return Collected::blocked(Availability::Unsupported);
    };
    let Some(program) = executable.to_str() else {
        return Collected::readable(vec![unavailable(
            "The smartctl installation path is unavailable.",
        )]);
    };
    let database = executable.with_file_name("drivedb.h");
    let Some(database) = database.to_str() else {
        return Collected::readable(vec![unavailable(
            "The bundled SMART drive database path is unavailable.",
        )]);
    };
    let scan = match probe_detailed(
        program,
        &["--scan", "--json"],
        Duration::from_secs(4),
        false,
        |status| status == 0,
    ) {
        Ok(probed) => serde_json::from_slice::<Value>(&probed.output).ok(),
        Err(ProbeFailure::Denied) => return Collected::blocked(Availability::Denied),
        Err(ProbeFailure::Missing) => return Collected::blocked(Availability::Unsupported),
        Err(ProbeFailure::Failed | ProbeFailure::Rejected(_)) => None,
    };
    let Some(scan) = scan else {
        return Collected::readable(vec![unavailable("smartctl could not list drives.")]);
    };
    let devices = scan["devices"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    let mut rows = Vec::new();
    let mut readable = 0;
    let mut denied = 0;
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
        match read_drive(program, database, kind, name) {
            Drive::Readable { metrics, partial } => {
                partial_fields |= partial;
                readable += 1;
                rows.extend(
                    metrics
                        .into_iter()
                        .filter(|metric| seen.insert(metric.key.clone())),
                );
            }
            Drive::Denied => denied += 1,
            Drive::Unreadable => {}
        }
    }
    let survey = Survey {
        listed: devices.len(),
        readable,
        denied,
    };
    match survey.availability() {
        availability @ (Availability::Denied | Availability::Unsupported) => {
            return Collected::blocked(availability);
        }
        Availability::Available => {}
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
    Collected::readable(rows)
}

enum Drive {
    Readable { metrics: Vec<Metric>, partial: bool },
    Denied,
    Unreadable,
}

fn read_drive(program: &str, database: &str, kind: &str, name: &str) -> Drive {
    let probed = probe_detailed(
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
        |_| true,
    );
    let probed = match probed {
        Ok(probed) => probed,
        Err(ProbeFailure::Denied) => return Drive::Denied,
        Err(_) => return Drive::Unreadable,
    };
    let Ok(report) = serde_json::from_slice::<Value>(&probed.output) else {
        return Drive::Unreadable;
    };
    if !usable_exit_status(probed.status) {
        return if permission_denied(&report) {
            Drive::Denied
        } else {
            Drive::Unreadable
        };
    }
    match metrics(&report) {
        Some(metrics) => Drive::Readable {
            metrics,
            partial: report["smartctl"]["exit_status"]
                .as_u64()
                .is_some_and(|status| status & 4 != 0),
        },
        None => Drive::Unreadable,
    }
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

    #[test]
    fn a_survey_is_unsupported_without_drives_and_denied_only_when_nothing_is_readable() {
        let survey = |listed, readable, denied| {
            Survey {
                listed,
                readable,
                denied,
            }
            .availability()
        };
        assert_eq!(survey(0, 0, 0), Availability::Unsupported);
        assert_eq!(survey(2, 0, 2), Availability::Denied);
        assert_eq!(survey(2, 1, 1), Availability::Available);
        assert_eq!(survey(2, 0, 0), Availability::Available);
    }

    #[test]
    fn a_permission_message_from_smartctl_is_recognised() {
        let report = |text: &str| json!({"smartctl": {"messages": [{"string": text}]}});
        assert!(permission_denied(&report(
            "Smartctl open device: /dev/sda failed: Permission denied"
        )));
        assert!(permission_denied(&report("Operation not permitted")));
        assert!(!permission_denied(&report("Unknown USB bridge")));
        assert!(!permission_denied(&json!({})));
    }

    #[test]
    fn a_denied_or_unsupported_scan_is_a_single_status_marker() {
        for (status, reason) in [
            (
                Status::Denied,
                "Access to the physical drives was denied. Run the collector with disk access.",
            ),
            (
                Status::Unsupported,
                "SMART is not available here. The bundled smartctl is missing or no drive supports SMART.",
            ),
        ] {
            let rows = rows(&reading(status, Some(Vec::new())));
            assert_eq!(
                keys(&rows),
                ["storage.smart.enabled", "storage.smart.status"]
            );
            assert_eq!(rows[1].value, None);
            assert_eq!(rows[1].reason, Some(reason));
        }
    }

    #[cfg(unix)]
    mod with_a_fake_smartctl {
        use super::*;
        use std::{fs, os::unix::fs::PermissionsExt, path::Path};
        use tempfile::TempDir;

        const READABLE: &str = r#"{"serial_number":"S1","model_name":"Example","smart_status":{"passed":true},"smartctl":{"exit_status":0}}"#;
        const REFUSED: &str = r#"{"smartctl":{"exit_status":2,"messages":[{"string":"Smartctl open device: failed: Permission denied"}]}}"#;

        fn install(directory: &Path, scan: &str, devices: &[(&str, &str, u8)]) -> PathBuf {
            let branches: String = devices
                .iter()
                .map(|(name, output, status)| {
                    format!("{name}) printf '%s' '{output}'; exit {status};;\n")
                })
                .collect();
            let script = format!(
                "#!/bin/sh\ncase \"$1\" in --scan) printf '%s' '{scan}'; exit 0;; esac\nfor last; do :; done\ncase \"$last\" in\n{branches}esac\nexit 1\n"
            );
            let path = directory.join("smartctl");
            fs::write(&path, script).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        }

        fn scan(names: &[&str]) -> String {
            let devices = names
                .iter()
                .map(|name| format!(r#"{{"name":"{name}","type":"sat"}}"#))
                .collect::<Vec<_>>()
                .join(",");
            format!(r#"{{"devices":[{devices}]}}"#)
        }

        fn run(scan: &str, devices: &[(&str, &str, u8)]) -> Collected {
            let directory = TempDir::new().unwrap();
            collect_with(Some(install(directory.path(), scan, devices)))
        }

        #[test]
        fn a_host_without_the_tool_is_unsupported() {
            let collected = collect_with(None);
            assert_eq!(collected.availability, Availability::Unsupported);
            assert!(collected.rows.is_empty());
        }

        #[test]
        fn a_host_without_drives_is_unsupported() {
            let collected = run(&scan(&[]), &[]);
            assert_eq!(collected.availability, Availability::Unsupported);
            assert!(collected.rows.is_empty());
        }

        #[test]
        fn drives_that_all_refuse_access_are_denied() {
            let collected = run(
                &scan(&["/dev/a", "/dev/b"]),
                &[("/dev/a", REFUSED, 2), ("/dev/b", REFUSED, 2)],
            );
            assert_eq!(collected.availability, Availability::Denied);
            assert!(collected.rows.is_empty());
        }

        #[test]
        fn a_tool_the_system_refuses_to_run_is_denied() {
            let directory = TempDir::new().unwrap();
            let path = install(directory.path(), &scan(&[]), &[]);
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
            let collected = collect_with(Some(path));
            assert_eq!(collected.availability, Availability::Denied);
        }

        #[test]
        fn a_readable_drive_stays_available_even_when_another_one_refuses_access() {
            let collected = run(
                &scan(&["/dev/a", "/dev/b"]),
                &[("/dev/a", READABLE, 0), ("/dev/b", REFUSED, 2)],
            );
            assert_eq!(collected.availability, Availability::Available);
            assert!(
                collected
                    .rows
                    .iter()
                    .any(|row| row.key.ends_with(".health"))
            );
            assert!(
                collected
                    .rows
                    .iter()
                    .any(|row| row.key == "storage.smart.status")
            );
        }

        #[test]
        fn drives_that_fail_for_another_reason_are_not_called_denied() {
            let collected = run(
                &scan(&["/dev/a"]),
                &[("/dev/a", r#"{"smartctl":{"exit_status":2}}"#, 2)],
            );
            assert_eq!(collected.availability, Availability::Available);
            assert_eq!(collected.rows.len(), 1);
            assert_eq!(collected.rows[0].key, "storage.smart.status");
        }
    }
}
