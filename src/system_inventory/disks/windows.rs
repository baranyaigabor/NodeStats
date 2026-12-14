//! Disks from the `Win32_DiskDrive` class on Windows, read through PowerShell.

use super::{DiskRecord, clean};
use serde_json::Value;

#[cfg(windows)]
const BUDGET_SECS: u64 = 20;
#[cfg(windows)]
const MAX_OUTPUT_BYTES: usize = 1024 * 1024;
#[cfg(windows)]
const SCRIPT: &str = "Get-CimInstance Win32_DiskDrive | Where-Object { $_.MediaType -eq 'Fixed hard disk media' } | Select-Object Model,SerialNumber,Size | ConvertTo-Json -Compress";

fn text(value: &Value) -> Option<String> {
    value.as_str().and_then(clean)
}

fn size(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str()?.trim().parse().ok())
}

/// Parses the JSON of the query: one object for one disk, an array for several.
pub(crate) fn parse(output: &str) -> Option<Vec<DiskRecord>> {
    let document: Value = serde_json::from_str(output.trim()).ok()?;
    let items = match document {
        Value::Array(items) => items,
        object @ Value::Object(_) => vec![object],
        _ => return None,
    };
    Some(
        items
            .iter()
            .map(|item| DiskRecord {
                model: text(&item["Model"]),
                serial: text(&item["SerialNumber"])
                    .map(|serial| serial.trim_end_matches('.').to_owned()),
                wwn: None,
                size_bytes: size(&item["Size"]),
            })
            .collect(),
    )
}

#[cfg(windows)]
fn powershell() -> std::path::PathBuf {
    std::env::var_os("SystemRoot")
        .map(|root| {
            std::path::PathBuf::from(root)
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe")
        })
        .unwrap_or_else(|| "powershell.exe".into())
}

/// Reads the fixed disks of this machine.
#[cfg(windows)]
pub(crate) fn read() -> super::Disks {
    let tool = powershell();
    let outcome = crate::section_command::run(
        tool.as_os_str(),
        ["-NoProfile", "-NonInteractive", "-Command", SCRIPT].map(std::ffi::OsStr::new),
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
