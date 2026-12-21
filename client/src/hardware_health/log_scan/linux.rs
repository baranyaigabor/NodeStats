//! The Linux log scan: the kernel log of the last day from `journalctl -k`, with `dmesg` as the
//! fallback on a machine without a journal.

use super::Findings;
#[cfg(target_os = "linux")]
use super::{SCAN_TIMEOUT, Scan, WINDOW_HOURS};
#[cfg(target_os = "linux")]
use crate::platform::{ProbeFailure, probe_detailed};

/// The most log lines one scan reads.
#[cfg(target_os = "linux")]
const MAX_LINES: &str = "20000";
#[cfg(target_os = "linux")]
const UNREADABLE: &str = "The kernel log is not readable by this account.";
#[cfg(target_os = "linux")]
const NO_READER: &str = "Neither journalctl nor dmesg could read the kernel log.";
#[cfg(any(target_os = "linux", test))]
const JOURNAL_DENIED_MARKERS: [&str; 2] = ["insufficient permissions", "not seeing messages from"];

const DISK_MARKERS: [&str; 9] = [
    "i/o error",
    "medium error",
    "unrecovered read error",
    "failed command: read",
    "failed command: write",
    "exception emask",
    "ext4-fs error",
    "metadata i/o error",
    "nvme controller is down",
];
const FATAL_MARKERS: [&str; 4] = [
    "uncorrected",
    "processor context corrupt",
    "unrecoverable",
    "fatal",
];

/// Counts the disk I/O errors and machine check events in kernel log text.
pub(crate) fn classify(log: &str) -> Findings {
    let mut findings = Findings::default();
    for line in log.lines() {
        let lowered = line.to_ascii_lowercase();
        if DISK_MARKERS.iter().any(|marker| lowered.contains(marker)) {
            findings.disk_io_errors = findings.disk_io_errors.saturating_add(1);
        }
        let machine_check = lowered.contains("machine check")
            || (lowered.contains("mce:") && lowered.contains("hardware error"));
        if machine_check && !lowered.contains("machine check poll") {
            if FATAL_MARKERS.iter().any(|marker| lowered.contains(marker)) {
                findings.machine_checks_fatal = findings.machine_checks_fatal.saturating_add(1);
            } else {
                findings.machine_checks_corrected =
                    findings.machine_checks_corrected.saturating_add(1);
            }
        }
    }
    findings
}

/// Whether journalctl printed a notice that it could not read the journal.
#[cfg(any(target_os = "linux", test))]
fn journal_denied(output: &str) -> bool {
    let lowered = output.to_ascii_lowercase();
    JOURNAL_DENIED_MARKERS
        .iter()
        .any(|marker| lowered.contains(marker))
}

/// Reads the kernel log of the last day and counts what it contains.
#[cfg(target_os = "linux")]
pub(crate) fn scan() -> Scan {
    let since = format!("-{WINDOW_HOURS}h");
    let journal = probe_detailed(
        "journalctl",
        &[
            "-k",
            "--no-pager",
            "-q",
            "-o",
            "cat",
            "--since",
            &since,
            "-n",
            MAX_LINES,
        ],
        SCAN_TIMEOUT,
        true,
        |status| status == 0,
    );
    match journal {
        Ok(probed) => {
            let text = String::from_utf8_lossy(&probed.output);
            if journal_denied(&text) {
                return Err(UNREADABLE.to_owned());
            }
            Ok(classify(&text))
        }
        Err(ProbeFailure::Failed) => Err("Reading the kernel log timed out.".to_owned()),
        Err(ProbeFailure::Missing | ProbeFailure::Denied | ProbeFailure::Rejected(_)) => dmesg(),
    }
}

#[cfg(target_os = "linux")]
fn dmesg() -> Scan {
    match probe_detailed("dmesg", &[], SCAN_TIMEOUT, true, |status| status == 0) {
        Ok(probed) => {
            let text = String::from_utf8_lossy(&probed.output);
            if text
                .to_ascii_lowercase()
                .contains("operation not permitted")
            {
                return Err(UNREADABLE.to_owned());
            }
            Ok(classify(&text))
        }
        Err(ProbeFailure::Failed) => Err("Reading the kernel log timed out.".to_owned()),
        Err(ProbeFailure::Missing | ProbeFailure::Denied | ProbeFailure::Rejected(_)) => {
            Err(NO_READER.to_owned())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOG: &str = "\
nvme nvme0: I/O 12 QID 3 timeout, aborting
blk_update_request: I/O error, dev nvme0n1, sector 83886080 op 0x0:(READ) flags 0x0 phys_seg 1 prio class 0
Buffer I/O error on dev nvme0n1p2, logical block 10485760, async page read
ata1.00: exception Emask 0x0 SAct 0x0 SErr 0x0 action 0x0
ata1.00: failed command: READ FPDMA QUEUED
mce: [Hardware Error]: Machine check events logged
[Hardware Error]: Corrected error, no action required.
mce: [Hardware Error]: CPU 3: Machine Check: 0 Bank 5: be00000000800400 uncorrected
EXT4-fs error (device sda1): ext4_find_entry:1455: inode #2: comm ls: reading directory lblock 0
usb 1-1: new high-speed USB device number 4 using xhci_hcd
";

    #[test]
    fn disk_errors_and_machine_checks_are_counted_from_a_kernel_log() {
        let findings = classify(LOG);
        assert_eq!(findings.disk_io_errors, 5);
        assert_eq!(findings.machine_checks_corrected, 1);
        assert_eq!(findings.machine_checks_fatal, 1);
        assert_eq!(findings.disk_soft_errors, 0);
    }

    #[test]
    fn a_quiet_log_has_no_findings() {
        assert_eq!(
            classify("usb 1-1: new device\nEXT4-fs (sda1): mounted filesystem\n"),
            Findings::default()
        );
        assert_eq!(classify(""), Findings::default());
    }

    #[test]
    fn a_journal_that_cannot_be_read_is_recognised() {
        assert!(journal_denied(
            "Hint: You are currently not seeing messages from other users and the system."
        ));
        assert!(journal_denied(
            "No journal files were opened due to insufficient permissions."
        ));
        assert!(!journal_denied("blk_update_request: I/O error"));
    }
}
