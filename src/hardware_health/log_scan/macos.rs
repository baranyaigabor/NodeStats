//! The macOS log scan: the storage drivers of the unified log for the last day.
//!
//! A free text search over the whole log is far too slow (about a minute of CPU for a day), so the
//! predicate selects the storage drivers by sender and the lines are classified afterwards. A scan
//! of the storage senders takes a few seconds.
//!
//! USB drives are SCSI devices to macOS, so their errors come from the `IOSCSI` drivers, which put the
//! model of the drive in brackets. The I/O counters of the drive do not show these errors.

use super::Findings;
#[cfg(target_os = "macos")]
use super::{SCAN_TIMEOUT, Scan, WINDOW_HOURS};
#[cfg(target_os = "macos")]
use crate::platform::{ProbeFailure, probe_detailed};

#[cfg(target_os = "macos")]
const LOG_TOOL: &str = "/usr/bin/log";
#[cfg(target_os = "macos")]
const STORAGE_PREDICATE: &str = r#"senderImagePath ENDSWITH "IONVMeFamily" OR senderImagePath ENDSWITH "IOStorageFamily" OR senderImagePath ENDSWITH "IOAHCIBlockStorage" OR subsystem == "com.apple.iokit.IOStorageFamily" OR senderImagePath ENDSWITH "IOSCSIArchitectureModelFamily" OR senderImagePath ENDSWITH "IOSCSIBlockCommandsDevice""#;
const HARD_MARKERS: [&str; 4] = ["i/o error", "media error", "unrecovered", "disk error"];
/// The block driver repeats an error of the SCSI layer when it tries the command again.
const RETRY_MARKER: &str = ", retry ";
const SCSI_SENDER: &str = "(ioscsi";
const MAX_DRIVE_NAMES: usize = 4;
const MAX_DRIVE_NAME_CHARS: usize = 64;
const SOFT_MARKER: &str = "handlecompletionerrors";

/// Counts the storage errors in unified log text in the compact style.
///
/// The NVMe driver logs one `HandleCompletionErrors` line per failed command. Most of them are
/// aborted commands and not data loss, so they are counted apart from the hard errors.
pub(crate) fn classify(log: &str) -> Findings {
    let mut findings = Findings::default();
    for line in log.lines() {
        let lowered = line.to_ascii_lowercase();
        let scsi = lowered.contains(SCSI_SENDER);
        if scsi && lowered.contains(RETRY_MARKER) {
            continue;
        }
        if HARD_MARKERS.iter().any(|marker| lowered.contains(marker)) {
            findings.disk_io_errors = findings.disk_io_errors.saturating_add(1);
            if let Some(name) = scsi.then(|| scsi_drive(line)).flatten()
                && findings.external_drives.len() < MAX_DRIVE_NAMES
                && !findings.external_drives.contains(&name)
            {
                findings.external_drives.push(name);
            }
        } else if lowered.contains(SOFT_MARKER) {
            findings.disk_soft_errors = findings.disk_soft_errors.saturating_add(1);
        }
    }
    findings
}

/// The model a SCSI driver names in brackets after its own name, as in `(IOSCSI…) [MODEL] I/O error!`.
fn scsi_drive(line: &str) -> Option<String> {
    let (_, message) = line.split_once("(IOSCSI")?;
    let (_, rest) = message.split_once(") [")?;
    let (name, _) = rest.split_once(']')?;
    let name: String = name.trim().chars().take(MAX_DRIVE_NAME_CHARS).collect();
    (!name.is_empty()).then_some(name)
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
    fn the_errors_of_a_usb_drive_are_counted_once_and_name_the_drive() {
        let findings = classify(
            "\
2026-12-24 20:24:14.911 Df kernel[0:1] (IOSCSIBlockCommandsDevice) [IOSCSIPeripheralDeviceType00:DetermineMediumWriteProtectState] [EXAMPLE-SSD]: MODE_SENSE_10 failed after 0 retries
2026-12-24 20:24:29.441 Df kernel[0:1] (IOSCSIArchitectureModelFamily) [EXAMPLE-SSD] I/O error! Opcode 0x28, Service response 0x01, Task status 0x04
2026-12-24 20:25:59.185 Df kernel[0:1] (IOSCSIArchitectureModelFamily) [EXAMPLE-SSD] I/O error! Opcode 0x2A, Service response 0x02, Task status 0x05
2026-12-24 20:25:59.185 Df kernel[0:1] (IOSCSIBlockCommandsDevice) [EXAMPLE-SSD]: I/O error [0xe00002ca] dir 0x2 lba 0x10 count 0x800, retry 1 ...
",
        );
        assert_eq!(findings.disk_io_errors, 2);
        assert_eq!(findings.external_drives, ["EXAMPLE-SSD"]);
        assert!(classify(LOG).external_drives.is_empty());
    }

    #[test]
    #[ignore = "reads the system log of the Mac that runs it"]
    #[cfg(target_os = "macos")]
    fn the_real_log_is_readable() {
        eprintln!("{:?}", scan().unwrap());
    }

    #[test]
    fn a_log_without_storage_errors_has_no_findings() {
        assert_eq!(
            classify("Timestamp Ty Process[PID:TID]\n"),
            Findings::default()
        );
    }
}
