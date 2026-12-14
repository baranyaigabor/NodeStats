//! The Windows source: automatic services that are stopped after an abnormal exit.

#[cfg(target_os = "windows")]
use super::Unreadable;
use super::{Excluded, Manager, Report, Unit, UnitState, report};
#[cfg(target_os = "windows")]
use crate::platform::probe_detailed;
use serde::Deserialize;
#[cfg(target_os = "windows")]
use std::time::Duration;

#[cfg(target_os = "windows")]
const SCRIPT: &str = "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); \
$rows = @(Get-CimInstance Win32_Service -Filter \"StartMode='Auto' AND State='Stopped'\" | \
Where-Object { $_.ExitCode -ne 0 } | \
ForEach-Object { @{name=$_.Name; displayName=$_.DisplayName; exitCode=[int64]$_.ExitCode; specificExitCode=[int64]$_.ServiceSpecificExitCode; triggerStart=[bool](Test-Path -LiteralPath ('HKLM:\\SYSTEM\\CurrentControlSet\\Services\\' + $_.Name + '\\TriggerInfo'))} }); \
ConvertTo-Json -InputObject $rows -Compress";
const SERVICE_SPECIFIC_ERROR: i64 = 1066;
/// Exit codes that are not a failure: `ERROR_SERVICE_NEVER_STARTED` (1077) is how delayed and
/// trigger started services look until their moment, and `ERROR_SUCCESS_REBOOT_REQUIRED` (3010)
/// and `ERROR_SUCCESS_RESTART_REQUIRED` (3011) are named as successful in the Win32 error list.
const BENIGN_EXIT_CODES: [i64; 3] = [1077, 3010, 3011];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    name: String,
    #[serde(default)]
    display_name: Option<String>,
    exit_code: i64,
    #[serde(default)]
    specific_exit_code: i64,
    #[serde(default)]
    trigger_start: bool,
}

impl Row {
    /// The code 1066 only says that the service chose its own code, which is the one that counts.
    fn effective_code(&self) -> i64 {
        if self.exit_code == SERVICE_SPECIFIC_ERROR {
            self.specific_exit_code
        } else {
            self.exit_code
        }
    }

    fn is_benign(&self) -> bool {
        BENIGN_EXIT_CODES.contains(&self.exit_code) || self.effective_code() == 0
    }
}

/// The failed services and the count of the candidates left out.
#[derive(Debug, PartialEq)]
pub(super) struct Parsed {
    pub(super) units: Vec<Unit>,
    pub(super) excluded: Excluded,
}

/// Parses the JSON array the script prints. An empty output means no service matched.
///
/// A service that the manager starts on demand is stopped most of the time and is not a failure.
/// A service that stopped with a documented success code is not one either. Both are counted in
/// [`Excluded`] instead of listed. A service without an exit code to speak of (0) is a normal
/// stop and is not counted at all.
pub(super) fn parse(text: &str) -> Result<Parsed, serde_json::Error> {
    let text = text.trim();
    let mut parsed = Parsed {
        units: Vec::new(),
        excluded: Excluded::default(),
    };
    if text.is_empty() {
        return Ok(parsed);
    }
    let rows: Vec<Row> = serde_json::from_str(text)?;
    for row in rows
        .into_iter()
        .filter(|row| row.exit_code != 0 && !row.name.is_empty())
    {
        if row.trigger_start {
            parsed.excluded.trigger_start += 1;
        } else if row.is_benign() {
            parsed.excluded.benign_exit_code += 1;
        } else {
            parsed.units.push(Unit {
                exit_code: Some(row.effective_code()),
                display_name: row.display_name.filter(|name| !name.is_empty()),
                name: row.name,
                state: UnitState::Failed,
                result: Some("exit-code".to_owned()),
                signal: None,
                since: None,
            });
        }
    }
    Ok(parsed)
}

/// Builds the report from the script output, or `None` when the output is not the expected JSON.
pub(super) fn assemble(text: &str) -> Option<Report> {
    parse(text)
        .ok()
        .map(|parsed| report(Manager::WindowsServices, parsed.units).excluding(parsed.excluded))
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
