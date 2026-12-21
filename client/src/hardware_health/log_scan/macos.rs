//! The macOS log scan: the storage drivers of the unified log for the last day.
//!
//! A free text search over the whole log is far too slow (about a minute of CPU for a day), so the
//! predicate selects the storage drivers by sender and the lines are classified afterwards. A scan
//! of the storage senders takes a few seconds.

use super::Findings;
#[cfg(target_os = "macos")]
use super::{SCAN_TIMEOUT, Scan, WINDOW_HOURS};
#[cfg(target_os = "macos")]
use crate::platform::{ProbeFailure, probe_detailed};

#[cfg(target_os = "macos")]
const LOG_TOOL: &str = "/usr/bin/log";
#[cfg(target_os = "macos")]
const STORAGE_PREDICATE: &str = r#"senderImagePath ENDSWITH "IONVMeFamily" OR senderImagePath ENDSWITH "IOStorageFamily" OR senderImagePath ENDSWITH "IOAHCIBlockStorage" OR subsystem == "com.apple.iokit.IOStorageFamily""#;
const HARD_MARKERS: [&str; 4] = ["i/o error", "media error", "unrecovered", "disk error"];
const SOFT_MARKER: &str = "handlecompletionerrors";

/// Counts the storage errors in unified log text in the compact style.
///
/// The NVMe driver logs one `HandleCompletionErrors` line per failed command. Most of them are
/// aborted commands and not data loss, so they are counted apart from the hard errors.
pub(crate) fn classify(log: &str) -> Findings {
    let mut findings = Findings::default();
    for line in log.lines() {
        let lowered = line.to_ascii_lowercase();
        if HARD_MARKERS.iter().any(|marker| lowered.contains(marker)) {
            findings.disk_io_errors = findings.disk_io_errors.saturating_add(1);
        } else if lowered.contains(SOFT_MARKER) {
            findings.disk_soft_errors = findings.disk_soft_errors.saturating_add(1);
        }
    }
    findings
}

/// Reads the storage driver log of the last day and counts what it contains.
#[cfg(target_os = "macos")]
pub(crate) fn scan() -> Scan {
    let window = format!("{WINDOW_HOURS}h");
    let probed = probe_detailed(
        LOG_TOOL,
        &[
            "show",
            "--last",
            &window,
            "--style",
            "compact",
            "--predicate",
            STORAGE_PREDICATE,
        ],
        SCAN_TIMEOUT,
        false,
        |status| status == 0,
    );
    match probed {
        Ok(probed) => Ok(classify(&String::from_utf8_lossy(&probed.output))),
        Err(ProbeFailure::Failed) => Err("Reading the unified log timed out.".to_owned()),
        Err(ProbeFailure::Denied) => {
            Err("The unified log is not readable by this account.".to_owned())
        }
        Err(ProbeFailure::Missing | ProbeFailure::Rejected(_)) => {
            Err("The log tool could not read the unified log.".to_owned())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOG: &str = "\
Timestamp               Ty Process[PID:TID]
2026-12-21 08:36:03.528 Df kernel[0:4a1] (IONVMeFamily) void IONVMeController::HandleCompletionErrors(AppleNVMeRequest *, uint32_t)::5101:DWORD0=0x0 DWORD1=0x0 NVMeStatus=0x9
2026-12-21 08:36:03.528 Df kernel[0:4a1] (IONVMeFamily) void IONVMeController::PrintCompletionErrorDetail(AppleNVMeRequest *, uint32_t)::6423:Status Code: 0x9
2026-12-21 09:00:00.001 E  kernel[0:77] (IOStorageFamily) disk1s1: I/O error on read at block 1234
2026-12-21 09:10:00.001 Df kernel[0:77] (IOStorageFamily) media error reported by the device
2026-12-21 09:15:00.001 Df kernel[0:4a1] (IONVMeFamily) AppleANS3NVMeController::systemPowerChange(...)
";

    #[test]
    fn hard_errors_and_command_completion_errors_are_counted_apart() {
        let findings = classify(LOG);
        assert_eq!(findings.disk_io_errors, 2);
        assert_eq!(findings.disk_soft_errors, 1);
        assert_eq!(findings.machine_checks_corrected, 0);
        assert_eq!(findings.machine_checks_fatal, 0);
    }

    #[test]
    fn a_log_without_storage_errors_has_no_findings() {
        assert_eq!(
            classify("Timestamp Ty Process[PID:TID]\n"),
            Findings::default()
        );
    }
}
