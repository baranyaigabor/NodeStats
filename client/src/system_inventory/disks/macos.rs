//! Disks from `system_profiler` on macOS.

use super::{DiskRecord, clean};
use serde_json::Value;

#[cfg(target_os = "macos")]
const BUDGET_SECS: u64 = 20;
#[cfg(target_os = "macos")]
const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_DEPTH: usize = 6;

fn collect(value: &Value, depth: usize, records: &mut Vec<DiskRecord>) {
    if depth > MAX_DEPTH {
        return;
    }
    match value {
        Value::Object(object) => {
            if let Some(serial) = object.get("device_serial").and_then(Value::as_str) {
                records.push(DiskRecord {
                    model: object
                        .get("device_model")
                        .or_else(|| object.get("_name"))
                        .and_then(Value::as_str)
                        .and_then(clean),
                    serial: clean(serial),
                    wwn: None,
                    size_bytes: object.get("size_in_bytes").and_then(Value::as_u64),
                });
            }
            object
                .values()
                .for_each(|inner| collect(inner, depth + 1, records));
        }
        Value::Array(items) => items
            .iter()
            .for_each(|inner| collect(inner, depth + 1, records)),
        _ => {}
    }
}

/// Parses the JSON of `system_profiler SPNVMeDataType SPSerialATADataType`.
pub(crate) fn parse(output: &str) -> Option<Vec<DiskRecord>> {
    let document: Value = serde_json::from_str(output).ok()?;
    let mut records = Vec::new();
    collect(&document, 0, &mut records);
    Some(records)
}

/// Reads the disks of this Mac.
#[cfg(target_os = "macos")]
pub(crate) fn read() -> super::Disks {
    let outcome = crate::section_command::run(
        std::ffi::OsStr::new("/usr/sbin/system_profiler"),
        ["-json", "SPNVMeDataType", "SPSerialATADataType"].map(std::ffi::OsStr::new),
        crate::section_command::Limits::new(
            std::time::Duration::from_secs(BUDGET_SECS),
            MAX_OUTPUT_BYTES,
        ),
    );
    let records = outcome
        .ok()
        .filter(|outcome| outcome.succeeded() && !outcome.truncated)
        .and_then(|outcome| parse(&String::from_utf8_lossy(&outcome.stdout)));
    super::Disks {
        readable: records.is_some(),
        disks: super::finish(records.unwrap_or_default()),
    }
}
