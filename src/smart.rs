use crate::{
    metrics::Metric,
    platform::{ProbeFailure, probe_detailed},
    scheduler::{Availability, Context, Provider, Reading, Status},
    system_inventory::external::{UsbDevice, usb_identity},
};
use serde_json::Value;
use std::{collections::HashMap, env, fs, path::PathBuf, time::Duration};
use time::OffsetDateTime;

mod bridge;
pub(crate) use bridge::bridge_type;
pub(crate) mod links;
mod parse;
use links::{Attached, Board, Collector, Outcome};
use parse::metrics;

const SCOPE: &str = "physical drive";
/// The reason of the status row while the first scan has not finished.
pub(crate) const WAITING_REASON: &str = "Waiting for the first SMART collection.";

const DENIED_MARKERS: [&str; 4] = [
    "permission denied",
    "operation not permitted",
    "access is denied",
    "access denied",
];

/// The most devices of one scan that are read.
const MAX_DEVICES: usize = 16;

/// The slow tier provider that scans the physical drives with the bundled `smartctl`.
///
/// A host without the tool or without a drive that supports SMART reports `unsupported`. A host
/// where every listed drive refuses access reports `denied`. Each listed device is also published
/// on the [`links`] board, so the inventory can say why each external drive has no SMART card.
#[derive(Default)]
pub(crate) struct Smart {
    availability: Availability,
    bridges: Bridges,
}

impl Smart {
    /// The collector of this agent. The inventory reports its drives as waiting until the first scan.
    pub(crate) fn new() -> Self {
        links::publish(Board {
            collector: Collector::Waiting,
            devices: Vec::new(),
        });
        Self::default()
    }
}

impl Provider for Smart {
    type Output = Vec<Metric>;

    fn collect(&mut self, _context: &Context) -> Vec<Metric> {
        let Collected {
            mut rows,
            availability,
            board,
        } = collect_with(executable(), &Environment::real(), &mut self.bridges);
        self.availability = availability;
        links::publish(board);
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

/// What the collector may assume about the machine it runs on.
pub(crate) struct Environment {
    /// Whether a USB drive whose plain read fails may be read once with the bridge type of smartctl's drive database.
    bridges: bool,
    /// The USB device of a device name, when the platform states it.
    usb: fn(&str) -> Option<UsbDevice>,
}

impl Environment {
    /// Bridge types are tried on Linux only. On macOS the bridges never pass SMART, and Windows states no USB ids
    /// here, so there is nothing to match a bridge to.
    fn real() -> Self {
        Self {
            bridges: cfg!(target_os = "linux"),
            usb: usb_identity,
        }
    }
}

/// The bridge type that worked, or that failed, for each USB device of earlier scans, keyed by device name. An entry is
/// used only while the device keeps the same USB address, so a replug is read again.
#[derive(Default)]
pub(crate) struct Bridges {
    known: HashMap<String, Known>,
}

struct Known {
    usb: UsbDevice,
    /// The bridge type that read the drive, or `None` when the bridge type was tried and gave nothing.
    kind: Option<String>,
}

struct Collected {
    rows: Vec<Metric>,
    availability: Availability,
    board: Board,
}

impl Collected {
    fn readable(rows: Vec<Metric>, board: Board) -> Self {
        Self {
            rows,
            availability: Availability::Available,
            board,
        }
    }

    fn blocked(availability: Availability, collector: Collector) -> Self {
        Self {
            rows: Vec::new(),
            availability,
            board: Board {
                collector,
                devices: Vec::new(),
            },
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

pub(crate) fn permission_denied(report: &Value) -> bool {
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

pub(crate) fn executable() -> Option<PathBuf> {
    let collector = env::current_exe().ok()?;
    let filename = if cfg!(windows) {
        "smartctl.exe"
    } else {
        "smartctl"
    };
    let path = collector.parent()?.join("smartmontools").join(filename);
    path.is_file().then_some(path)
}

pub(crate) fn usable_exit_status(status: i32) -> bool {
    // Device-open and usage errors invalidate the report. An optional command can
    // fail after valid health data has been read, particularly on Apple NVMe.
    (0..=255).contains(&status) && status & 0b11 == 0
}

fn collect_with(
    executable: Option<PathBuf>,
    environment: &Environment,
    bridges: &mut Bridges,
) -> Collected {
    let Some(executable) = executable else {
        return Collected::blocked(Availability::Unsupported, Collector::Missing);
    };
    let Some(program) = executable.to_str() else {
        return Collected::readable(
            vec![unavailable(
                "The smartctl installation path is unavailable.",
            )],
            Board::listing_failed(),
        );
    };
    let database = executable.with_file_name("drivedb.h");
    let Some(database) = database.to_str() else {
        return Collected::readable(
            vec![unavailable(
                "The bundled SMART drive database path is unavailable.",
            )],
            Board::listing_failed(),
        );
    };
    let scan = match probe_detailed(
        program,
        &["--scan", "--json"],
        Duration::from_secs(4),
        false,
        |status| status == 0,
    ) {
        Ok(probed) => serde_json::from_slice::<Value>(&probed.output).ok(),
        Err(ProbeFailure::Denied) => {
            return Collected::blocked(Availability::Denied, Collector::Refused);
        }
        Err(ProbeFailure::Missing) => {
            return Collected::blocked(Availability::Unsupported, Collector::Missing);
        }
        Err(ProbeFailure::Failed | ProbeFailure::Rejected(_)) => None,
    };
    let Some(scan) = scan else {
        return Collected::readable(
            vec![unavailable("smartctl could not list drives.")],
            Board::listing_failed(),
        );
    };
    let devices = scan["devices"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    let mut rows = Vec::new();
    let mut attached = Vec::new();
    let mut listed = Vec::new();
    let mut readable = 0;
    let mut denied = 0;
    let mut partial_fields = false;
    for (index, device) in devices.iter().enumerate() {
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
        if index >= MAX_DEVICES {
            // Not read, so its outcome is unknown: it stays unmatched and no drive is called unlisted because of it.
            attached.push(Attached {
                drive: None,
                outcome: Outcome::Failed,
            });
            continue;
        }
        listed.push(name.to_owned());
        let drive = read_listed(program, database, environment, bridges, name, kind);
        attached.push(Attached {
            drive: links::drive_of_device(name),
            outcome: match &drive {
                Drive::Readable { .. } => Outcome::Readable,
                Drive::Denied => Outcome::Denied,
                Drive::Unsupported => Outcome::Unsupported,
                Drive::Failed | Drive::Stalled => Outcome::Failed,
            },
        });
        match drive {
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
            Drive::Unsupported | Drive::Failed | Drive::Stalled => {}
        }
    }
    bridges.known.retain(|name, _| listed.contains(name));
    let survey = Survey {
        listed: devices.len(),
        readable,
        denied,
    };
    let board = Board {
        collector: Collector::Listed,
        devices: attached,
    };
    match survey.availability() {
        availability @ (Availability::Denied | Availability::Unsupported) => {
            return Collected {
                rows: Vec::new(),
                availability,
                board,
            };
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
    Collected::readable(rows, board)
}

/// What one listed device gave.
enum Drive {
    Readable {
        metrics: Vec<Metric>,
        partial: bool,
    },
    /// The operating system or smartctl refused access.
    Denied,
    /// smartctl answered, but the device gave no SMART health data.
    Unsupported,
    /// The output of smartctl could not be read.
    Failed,
    /// smartctl stalled, was killed or printed too much, and was stopped. A stalled bridge is never tried, so it never stalls twice.
    Stalled,
}

/// Reads one listed device. A USB drive whose read with the listed type gives no SMART data is read once more with the
/// bridge type that smartctl's drive database names for its USB ids, and that type is remembered for the device until
/// it is replugged. The extra read happens at most once per device and scan, and never for an access refusal, a
/// timeout is not retried with a bridge in the same scan, and never on a platform where bridges are off.
fn read_listed(
    program: &str,
    database: &str,
    environment: &Environment,
    bridges: &mut Bridges,
    name: &str,
    kind: &str,
) -> Drive {
    let usb = (environment.bridges && matches!(kind, "scsi" | "sat"))
        .then(|| (environment.usb)(name))
        .flatten();
    let known = usb.as_ref().and_then(|usb| {
        bridges
            .known
            .get(name)
            .filter(|known| &known.usb == usb)
            .map(|known| known.kind.clone())
    });
    if let Some(Some(bridge)) = known {
        // This bridge type read the drive before. It is used directly, and forgotten if it no longer does.
        let read = read_with_type(program, database, &bridge, name);
        if !matches!(read, Drive::Readable { .. }) {
            bridges.known.remove(name);
        }
        return read;
    }
    let plain = read_with_type(program, database, kind, name);
    if matches!(plain, Drive::Readable { .. }) {
        bridges.known.remove(name);
        return plain;
    }
    let (Some(usb), true) = (usb, matches!(plain, Drive::Unsupported | Drive::Failed)) else {
        return plain;
    };
    if matches!(known, Some(None)) {
        // The bridge type was tried for this USB address and gave nothing. It waits for a replug.
        return plain;
    }
    let Some(bridge) = fs::read_to_string(database)
        .ok()
        .and_then(|text| bridge_type(&text, usb.vendor, usb.product))
        .filter(|bridge| bridge != kind)
    else {
        return plain;
    };
    let via_bridge = read_with_type(program, database, &bridge, name);
    let worked = matches!(via_bridge, Drive::Readable { .. });
    bridges.known.insert(
        name.to_owned(),
        Known {
            usb,
            kind: worked.then_some(bridge),
        },
    );
    if worked { via_bridge } else { plain }
}

fn read_with_type(program: &str, database: &str, kind: &str, name: &str) -> Drive {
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
        Err(ProbeFailure::Failed) => return Drive::Stalled,
        Err(ProbeFailure::Missing | ProbeFailure::Rejected(_)) => return Drive::Failed,
    };
    let Ok(report) = serde_json::from_slice::<Value>(&probed.output) else {
        return Drive::Failed;
    };
    if !usable_exit_status(probed.status) {
        return if permission_denied(&report) {
            Drive::Denied
        } else {
            Drive::Unsupported
        };
    }
    match metrics(&report) {
        Some(metrics) => Drive::Readable {
            metrics,
            partial: report["smartctl"]["exit_status"]
                .as_u64()
                .is_some_and(|status| status & 4 != 0),
        },
        None => Drive::Unsupported,
    }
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

    #[test]
    fn the_real_environment_tries_bridges_on_linux_only() {
        assert_eq!(Environment::real().bridges, cfg!(target_os = "linux"));
        assert!(!(cfg!(target_os = "macos") && Environment::real().bridges));
    }

    #[cfg(unix)]
    mod with_a_fake_smartctl {
        use super::*;
        use std::{fs, os::unix::fs::PermissionsExt, path::Path};
        use tempfile::TempDir;

        const READABLE: &str = r#"{"serial_number":"S1","model_name":"Example","smart_status":{"passed":true},"smartctl":{"exit_status":0}}"#;
        const REFUSED: &str = r#"{"smartctl":{"exit_status":2,"messages":[{"string":"Smartctl open device: failed: Permission denied"}]}}"#;
        const UNSUPPORTED: &str = r#"{"smartctl":{"exit_status":2,"messages":[{"string":"Operation not supported by device"}]}}"#;
        const RTL9210: &str = r#"
  { "USB: ; Realtek RTL9210",
    "0x0bda:0x9210",
    "",
    "",
    "-d sntrealtek"
  },
"#;

        /// Writes an executable script and waits until the system runs it. A process another test starts at the same
        /// moment can still hold the file open for writing, and Linux refuses to run such a file.
        fn write_tool(path: &Path, script: &str) {
            fs::write(path, script).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
            for _ in 0..200 {
                let started = std::process::Command::new(path)
                    .arg("--scan")
                    .stdout(std::process::Stdio::null())
                    .status();
                match started {
                    Err(error) if error.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                        std::thread::sleep(std::time::Duration::from_millis(5));
                    }
                    _ => return,
                }
            }
        }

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
            write_tool(&path, &script);
            path
        }

        /// A fake that answers by type and device, and logs every read as `type device` in `calls.log`.
        fn install_by_type(
            directory: &Path,
            scan: &str,
            answers: &[(&str, &str, &str, u8)],
        ) -> PathBuf {
            let log = directory.join("calls.log");
            let branches: String = answers
                .iter()
                .map(|(kind, name, output, status)| {
                    format!("'{kind} {name}') printf '%s' '{output}'; exit {status};;\n")
                })
                .collect();
            let script = format!(
                "#!/bin/sh\ncase \"$1\" in --scan) printf '%s' '{scan}'; exit 0;; esac\n\
                 for last; do :; done\nkind=\"\"; prev=\"\"\n\
                 for arg in \"$@\"; do if [ \"$prev\" = \"--device\" ]; then kind=\"$arg\"; fi; prev=\"$arg\"; done\n\
                 echo \"$kind $last\" >> '{}'\n\
                 case \"$kind $last\" in\n{branches}esac\nexit 1\n",
                log.display()
            );
            let path = directory.join("smartctl");
            write_tool(&path, &script);
            path
        }

        fn scan(devices: &[(&str, &str)]) -> String {
            let devices = devices
                .iter()
                .map(|(name, kind)| format!(r#"{{"name":"{name}","type":"{kind}"}}"#))
                .collect::<Vec<_>>()
                .join(",");
            format!(r#"{{"devices":[{devices}]}}"#)
        }

        fn plain() -> Environment {
            Environment {
                bridges: false,
                usb: |_| None,
            }
        }

        fn with_bridges(usb: fn(&str) -> Option<UsbDevice>) -> Environment {
            Environment { bridges: true, usb }
        }

        fn realtek_at_1_4(_name: &str) -> Option<UsbDevice> {
            Some(UsbDevice {
                vendor: 0x0bda,
                product: 0x9210,
                address: "1:4".to_owned(),
            })
        }

        fn realtek_replugged(_name: &str) -> Option<UsbDevice> {
            Some(UsbDevice {
                vendor: 0x0bda,
                product: 0x9210,
                address: "1:9".to_owned(),
            })
        }

        fn run(
            scan: &str,
            devices: &[(&str, &str, u8)],
            environment: &Environment,
            bridges: &mut Bridges,
        ) -> Collected {
            let directory = TempDir::new().unwrap();
            collect_with(
                Some(install(directory.path(), scan, devices)),
                environment,
                bridges,
            )
        }

        /// Runs the by-type fake and returns what it answered and the reads it was asked for, in order.
        fn run_by_type(
            directory: &TempDir,
            scan: &str,
            answers: &[(&str, &str, &str, u8)],
            environment: &Environment,
            bridges: &mut Bridges,
        ) -> (Collected, Vec<String>) {
            let _ = fs::remove_file(directory.path().join("calls.log"));
            let path = install_by_type(directory.path(), scan, answers);
            let collected = collect_with(Some(path), environment, bridges);
            let log = fs::read_to_string(directory.path().join("calls.log")).unwrap_or_default();
            (collected, log.lines().map(str::to_owned).collect())
        }

        fn write_database(directory: &Path) {
            fs::write(
                directory.join("drivedb.h"),
                format!("const drive_settings builtin_knowndrives[] = {{\n{RTL9210}}};\n"),
            )
            .unwrap();
        }

        #[test]
        fn a_host_without_the_tool_is_unsupported() {
            let collected = collect_with(None, &plain(), &mut Bridges::default());
            assert_eq!(collected.availability, Availability::Unsupported);
            assert_eq!(collected.board.collector, Collector::Missing);
            assert!(collected.rows.is_empty());
        }

        #[test]
        fn a_host_without_drives_is_unsupported() {
            let collected = run(&scan(&[]), &[], &plain(), &mut Bridges::default());
            assert_eq!(collected.availability, Availability::Unsupported);
            assert!(collected.rows.is_empty());
            assert_eq!(collected.board.collector, Collector::Listed);
            assert!(collected.board.devices.is_empty());
        }

        #[test]
        fn drives_that_all_refuse_access_are_denied() {
            let collected = run(
                &scan(&[("/dev/a", "sat"), ("/dev/b", "sat")]),
                &[("/dev/a", REFUSED, 2), ("/dev/b", REFUSED, 2)],
                &plain(),
                &mut Bridges::default(),
            );
            assert_eq!(collected.availability, Availability::Denied);
            assert!(collected.rows.is_empty());
            assert!(
                collected
                    .board
                    .devices
                    .iter()
                    .all(|device| device.outcome == Outcome::Denied)
            );
        }

        #[test]
        fn a_tool_the_system_refuses_to_run_is_denied() {
            let directory = TempDir::new().unwrap();
            let path = install(directory.path(), &scan(&[]), &[]);
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
            let collected = collect_with(Some(path), &plain(), &mut Bridges::default());
            assert_eq!(collected.availability, Availability::Denied);
            assert_eq!(collected.board.collector, Collector::Refused);
        }

        #[test]
        fn a_readable_drive_stays_available_even_when_another_one_refuses_access() {
            let collected = run(
                &scan(&[("/dev/a", "sat"), ("/dev/b", "sat")]),
                &[("/dev/a", READABLE, 0), ("/dev/b", REFUSED, 2)],
                &plain(),
                &mut Bridges::default(),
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
                &scan(&[("/dev/a", "sat")]),
                &[("/dev/a", r#"{"smartctl":{"exit_status":2}}"#, 2)],
                &plain(),
                &mut Bridges::default(),
            );
            assert_eq!(collected.availability, Availability::Available);
            assert_eq!(collected.rows.len(), 1);
            assert_eq!(collected.rows[0].key, "storage.smart.status");
            assert_eq!(collected.board.devices[0].outcome, Outcome::Unsupported);
        }

        #[test]
        fn a_usb_drive_that_fails_as_listed_is_read_once_through_its_bridge_and_the_type_is_remembered()
         {
            let directory = TempDir::new().unwrap();
            write_database(directory.path());
            let answers = [
                ("sat", "/dev/sdb", UNSUPPORTED, 2),
                ("sntrealtek", "/dev/sdb", READABLE, 0),
            ];
            let mut bridges = Bridges::default();
            let environment = with_bridges(realtek_at_1_4);
            let (first, calls) = run_by_type(
                &directory,
                &scan(&[("/dev/sdb", "sat")]),
                &answers,
                &environment,
                &mut bridges,
            );
            assert_eq!(first.availability, Availability::Available);
            assert_eq!(calls, ["sat /dev/sdb", "sntrealtek /dev/sdb"]);
            assert_eq!(first.board.devices[0].outcome, Outcome::Readable);
            assert_eq!(
                first.board.devices[0].drive,
                links::drive_of_device("/dev/sdb")
            );

            let (second, calls) = run_by_type(
                &directory,
                &scan(&[("/dev/sdb", "sat")]),
                &answers,
                &environment,
                &mut bridges,
            );
            assert_eq!(second.board.devices[0].outcome, Outcome::Readable);
            assert_eq!(
                calls,
                ["sntrealtek /dev/sdb"],
                "the remembered bridge is used alone"
            );
        }

        #[test]
        fn a_replugged_usb_drive_is_read_again_with_the_listed_type_first() {
            let directory = TempDir::new().unwrap();
            write_database(directory.path());
            let answers = [
                ("sat", "/dev/sdb", UNSUPPORTED, 2),
                ("sntrealtek", "/dev/sdb", READABLE, 0),
            ];
            let mut bridges = Bridges::default();
            run_by_type(
                &directory,
                &scan(&[("/dev/sdb", "sat")]),
                &answers,
                &with_bridges(realtek_at_1_4),
                &mut bridges,
            );
            let (_, calls) = run_by_type(
                &directory,
                &scan(&[("/dev/sdb", "sat")]),
                &answers,
                &with_bridges(realtek_replugged),
                &mut bridges,
            );
            assert_eq!(calls, ["sat /dev/sdb", "sntrealtek /dev/sdb"]);
        }

        #[test]
        fn a_bridge_that_gives_nothing_is_tried_once_and_not_again_until_a_replug() {
            let directory = TempDir::new().unwrap();
            write_database(directory.path());
            let answers = [("sat", "/dev/sdb", UNSUPPORTED, 2)];
            let mut bridges = Bridges::default();
            let environment = with_bridges(realtek_at_1_4);
            let (first, calls) = run_by_type(
                &directory,
                &scan(&[("/dev/sdb", "sat")]),
                &answers,
                &environment,
                &mut bridges,
            );
            assert_eq!(calls, ["sat /dev/sdb", "sntrealtek /dev/sdb"]);
            assert_eq!(first.board.devices[0].outcome, Outcome::Unsupported);
            let (_, calls) = run_by_type(
                &directory,
                &scan(&[("/dev/sdb", "sat")]),
                &answers,
                &environment,
                &mut bridges,
            );
            assert_eq!(calls, ["sat /dev/sdb"]);
        }

        #[test]
        fn a_drive_that_refuses_access_is_never_retried_with_a_bridge() {
            let directory = TempDir::new().unwrap();
            write_database(directory.path());
            let answers = [("sat", "/dev/sdb", REFUSED, 2)];
            let (collected, calls) = run_by_type(
                &directory,
                &scan(&[("/dev/sdb", "sat")]),
                &answers,
                &with_bridges(realtek_at_1_4),
                &mut Bridges::default(),
            );
            assert_eq!(calls, ["sat /dev/sdb"]);
            assert_eq!(collected.board.devices[0].outcome, Outcome::Denied);
            assert_eq!(collected.availability, Availability::Denied);
        }

        #[test]
        fn bridges_are_never_tried_where_they_are_off_even_for_a_usb_drive() {
            let directory = TempDir::new().unwrap();
            write_database(directory.path());
            let answers = [
                ("sat", "/dev/sdb", UNSUPPORTED, 2),
                ("sntrealtek", "/dev/sdb", READABLE, 0),
            ];
            let (collected, calls) = run_by_type(
                &directory,
                &scan(&[("/dev/sdb", "sat")]),
                &answers,
                &plain(),
                &mut Bridges::default(),
            );
            assert_eq!(calls, ["sat /dev/sdb"]);
            assert_eq!(collected.board.devices[0].outcome, Outcome::Unsupported);
        }

        #[test]
        fn a_bridge_is_tried_for_a_scsi_listed_drive_only_when_its_database_names_one() {
            let directory = TempDir::new().unwrap();
            // No drivedb.h next to the tool: nothing to match, so no bridge.
            let answers = [("scsi", "/dev/sdb", UNSUPPORTED, 2)];
            let (_, calls) = run_by_type(
                &directory,
                &scan(&[("/dev/sdb", "scsi")]),
                &answers,
                &with_bridges(realtek_at_1_4),
                &mut Bridges::default(),
            );
            assert_eq!(calls, ["scsi /dev/sdb"]);
        }

        #[test]
        fn a_read_with_no_output_is_failed_and_not_called_unsupported() {
            let collected = run(
                &scan(&[("/dev/a", "sat")]),
                &[("/dev/a", "", 0)],
                &plain(),
                &mut Bridges::default(),
            );
            assert_eq!(collected.board.devices[0].outcome, Outcome::Failed);
        }

        #[test]
        fn a_read_that_stalls_past_its_timeout_is_failed_and_gets_no_bridge() {
            let directory = TempDir::new().unwrap();
            write_database(directory.path());
            let path = directory.path().join("smartctl");
            let script = format!(
                "#!/bin/sh\ncase \"$1\" in --scan) printf '%s' '{}'; exit 0;; esac\nsleep 10\n",
                scan(&[("/dev/sdb", "sat")])
            );
            write_tool(&path, &script);
            let started = std::time::Instant::now();
            let collected = collect_with(
                Some(path),
                &with_bridges(realtek_at_1_4),
                &mut Bridges::default(),
            );
            assert_eq!(collected.board.devices[0].outcome, Outcome::Failed);
            assert!(
                started.elapsed() < Duration::from_secs(9),
                "the stalled read is stopped at its timeout"
            );
        }

        #[test]
        fn two_identical_drives_each_keep_their_own_outcome() {
            let collected = run(
                &scan(&[("/dev/sdb", "sat"), ("/dev/sdc", "sat")]),
                &[("/dev/sdb", READABLE, 0), ("/dev/sdc", UNSUPPORTED, 2)],
                &plain(),
                &mut Bridges::default(),
            );
            assert_eq!(collected.board.devices[0].outcome, Outcome::Readable);
            assert_eq!(collected.board.devices[1].outcome, Outcome::Unsupported);
            assert_eq!(
                collected.board.devices[0].drive,
                links::drive_of_device("/dev/sdb")
            );
            assert_eq!(
                collected.board.devices[1].drive,
                links::drive_of_device("/dev/sdc")
            );
        }
    }
}
