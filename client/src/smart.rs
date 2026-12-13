use crate::{
    metrics::Metric,
    platform::{probe, probe_with_status},
};
use serde_json::Value;
use std::{
    env,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        mpsc::{self, Sender},
    },
    thread,
    time::{Duration, Instant},
};
use time::OffsetDateTime;

const POLL_INTERVAL: Duration = Duration::from_secs(300);
const MAX_AGE: Duration = Duration::from_secs(660);
const SCOPE: &str = "physical drive";

type Cache = Arc<Mutex<Option<(Instant, Vec<Metric>)>>>;

pub(crate) struct Smart {
    cache: Cache,
    _stop: Sender<()>,
}

impl Smart {
    pub(crate) fn new() -> Self {
        let cache: Cache = Default::default();
        let writer = Arc::clone(&cache);
        let (stop, closed) = mpsc::channel();
        thread::spawn(move || {
            loop {
                let started = Instant::now();
                let mut readings = collect();
                readings.push(Metric::new(
                    "storage.smart.observed_at",
                    "SMART scan time",
                    "storage",
                    "s",
                    OffsetDateTime::now_utc().unix_timestamp() as f64,
                    SCOPE,
                ));
                *writer.lock().unwrap() = Some((Instant::now(), readings));
                if !matches!(
                    closed.recv_timeout(POLL_INTERVAL.saturating_sub(started.elapsed())),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    break;
                }
            }
        });
        Self { cache, _stop: stop }
    }

    pub(crate) fn readings(&self) -> Vec<Metric> {
        let mut rows = vec![Metric::new(
            "storage.smart.enabled",
            "SMART collection",
            "storage",
            "bool",
            1.,
            SCOPE,
        )];
        let cache = self.cache.lock().unwrap();
        match cache.as_ref() {
            Some((at, values)) if at.elapsed() <= MAX_AGE => rows.extend(values.iter().cloned()),
            Some(_) => rows.push(unavailable("The last SMART collection is stale.")),
            None => rows.push(unavailable("Waiting for the first SMART collection.")),
        }
        rows
    }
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
    use serde_json::json;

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
