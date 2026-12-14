//! The Windows source: automatic services that are stopped after an abnormal exit.

#[cfg(target_os = "windows")]
use super::Unreadable;
use super::{Manager, Report, Unit, UnitState, report};
#[cfg(target_os = "windows")]
use crate::platform::probe_detailed;
use serde::Deserialize;
#[cfg(target_os = "windows")]
use std::time::Duration;

#[cfg(target_os = "windows")]
const SCRIPT: &str = "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); \
$rows = @(Get-CimInstance Win32_Service -Filter \"StartMode='Auto' AND State='Stopped'\" | \
Where-Object { $_.ExitCode -ne 0 } | \
ForEach-Object { @{name=$_.Name; displayName=$_.DisplayName; exitCode=[int64]$_.ExitCode; specificExitCode=[int64]$_.ServiceSpecificExitCode} }); \
ConvertTo-Json -InputObject $rows -Compress";
const NEVER_STARTED: i64 = 1077;
const SERVICE_SPECIFIC_ERROR: i64 = 1066;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    name: String,
    #[serde(default)]
    display_name: Option<String>,
    exit_code: i64,
    #[serde(default)]
    specific_exit_code: i64,
}

/// Parses the JSON array the script prints. An empty output means no service matched.
///
/// Exit code 1077 means the service never ran since the start, which is how delayed and trigger
/// started services look until their moment, so it is not a failure. Code 1066 stands for the
/// code the service chose itself, which is reported instead.
pub(super) fn parse(text: &str) -> Result<Vec<Unit>, serde_json::Error> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(Vec::new());
    }
    let rows: Vec<Row> = serde_json::from_str(text)?;
    Ok(rows
        .into_iter()
        .filter(|row| row.exit_code != 0 && row.exit_code != NEVER_STARTED && !row.name.is_empty())
        .map(|row| Unit {
            exit_code: Some(if row.exit_code == SERVICE_SPECIFIC_ERROR {
                row.specific_exit_code
            } else {
                row.exit_code
            }),
            name: row.name,
            display_name: row.display_name.filter(|name| !name.is_empty()),
            state: UnitState::Failed,
            result: Some("exit-code".to_owned()),
            signal: None,
            since: None,
        })
        .collect())
}

/// Builds the report from the script output, or `None` when the output is not the expected JSON.
pub(super) fn assemble(text: &str) -> Option<Report> {
    parse(text)
        .ok()
        .map(|units| report(Manager::WindowsServices, units))
}

/// Reads the stopped automatic services with PowerShell.
#[cfg(target_os = "windows")]
pub(super) fn read(timeout: Duration) -> Result<Report, Unreadable> {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
    let exe = format!("{root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    let probed = probe_detailed(
        &exe,
        &["-NoProfile", "-NonInteractive", "-Command", SCRIPT],
        timeout,
        false,
        |status| status == 0,
    )
    .map_err(Unreadable::from)?;
    assemble(&String::from_utf8_lossy(&probed.output)).ok_or(Unreadable::Failed)
}
