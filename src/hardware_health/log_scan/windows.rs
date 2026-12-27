//! The Windows log scan: disk and WHEA events of the System event log for the last day.
//!
//! One PowerShell run counts the events and prints a small JSON object, so the agent never parses
//! event text. The event ids are the ones that point at a failing drive or a hardware error:
//! `disk` 7, 11 and 52, paging errors (51), NTFS structure corruption (55), and the WHEA logger
//! events for fatal and corrected hardware errors.

use super::Findings;
#[cfg(windows)]
use super::{SCAN_TIMEOUT, Scan, WINDOW_HOURS};
use serde::Deserialize;

#[cfg(windows)]
const SCRIPT_TEMPLATE: &str = r#"
$ErrorActionPreference='SilentlyContinue'
$since=(Get-Date).AddHours(-__HOURS__)
$disk=@(Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='disk','Ntfs';StartTime=$since} -MaxEvents 500 | Where-Object { $_.Id -in 7,11,51,52,55 })
$whea=@(Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Microsoft-Windows-WHEA-Logger';StartTime=$since} -MaxEvents 500)
$fatal=@($whea | Where-Object { $_.Id -in 18,20,21,22 })
$corrected=@($whea | Where-Object { $_.Id -in 1,17,19,46,47 })
ConvertTo-Json -Compress -InputObject @{disk=$disk.Count;wheaFatal=$fatal.Count;wheaCorrected=$corrected.Count}
"#;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Counts {
    disk: u32,
    whea_fatal: u32,
    whea_corrected: u32,
}

/// Reads the JSON the PowerShell script printed.
pub(crate) fn parse(output: &[u8]) -> Option<Findings> {
    let counts: Counts = serde_json::from_slice(output).ok()?;
    Some(Findings {
        disk_io_errors: counts.disk,
        disk_soft_errors: 0,
        external_drives: Vec::new(),
        machine_checks_corrected: counts.whea_corrected,
        machine_checks_fatal: counts.whea_fatal,
    })
}

/// Counts the disk and WHEA events of the last day.
#[cfg(windows)]
pub(crate) fn scan() -> Scan {
    let script = SCRIPT_TEMPLATE.replace("__HOURS__", &WINDOW_HOURS.to_string());
    let output = crate::hardware::powershell::run_json(&script, SCAN_TIMEOUT)
        .ok_or_else(|| "The System event log could not be read in time.".to_owned())?;
    parse(&output).ok_or_else(|| "The System event log returned an unexpected answer.".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_counts_of_the_script_become_findings() {
        let findings = parse(br#"{"disk":3,"wheaFatal":1,"wheaCorrected":7}"#).unwrap();
        assert_eq!(findings.disk_io_errors, 3);
        assert_eq!(findings.machine_checks_fatal, 1);
        assert_eq!(findings.machine_checks_corrected, 7);
    }

    #[test]
    fn an_unexpected_answer_is_not_read_as_a_clean_log() {
        assert_eq!(parse(b""), None);
        assert_eq!(parse(b"not json"), None);
        assert_eq!(parse(br#"{"disk":"many"}"#), None);
    }
}
