//! The checks that come from the system log: disk I/O errors and machine checks.

#[cfg(any(target_os = "linux", windows, test))]
use super::{log_scan::Findings, model::Verdict};
use super::{
    log_scan::{Scan, WINDOW_HOURS},
    model::{Check, CheckId},
    thresholds,
};

#[cfg(any(target_os = "linux", test))]
const MCE_ROW: &str = "MCE:";

/// Judges the disk I/O errors of a log scan.
pub(crate) fn disk_io_check(scan: &Scan) -> Check {
    let findings = match scan {
        Ok(findings) => findings,
        Err(reason) => return Check::unavailable(CheckId::DiskIoErrors, reason),
    };
    let count = findings.disk_io_errors;
    let verdict = thresholds::disk_io_errors(count);
    let reason = if count > 0 {
        let events =
            format!("{count} disk I/O error event(s) in the last {WINDOW_HOURS} h of the log");
        if findings.external_drives.is_empty() {
            format!("{events}.")
        } else {
            let drives = findings.external_drives.join(", ");
            format!(
                "{events}, on the external drive(s) {drives}. Back up the drive and check its cable, port and enclosure."
            )
        }
    } else if findings.disk_soft_errors > 0 {
        format!(
            "No disk I/O errors in the last {WINDOW_HOURS} h of the log. The NVMe driver logged {} command completion error(s), which are usually aborted commands and not data loss.",
            findings.disk_soft_errors
        )
    } else {
        format!("No disk I/O errors in the last {WINDOW_HOURS} h of the log.")
    };
    Check::new(CheckId::DiskIoErrors, verdict, reason).measured(f64::from(count), "events")
}

#[cfg(any(target_os = "linux", windows, test))]
/// Judges the machine checks from the exception counter since boot (Linux) and a log scan.
pub(crate) fn machine_check(scan: &Scan, exceptions: Option<u64>) -> Check {
    if let Some(count) = exceptions.filter(|count| *count > 0) {
        return Check::new(
            CheckId::MachineChecks,
            Verdict::Critical,
            format!("{count} machine check exception(s) since boot."),
        )
        .measured(count as f64, "events");
    }
    match scan {
        Ok(findings) => judge_log(findings),
        Err(reason) if exceptions.is_some() => Check::new(
            CheckId::MachineChecks,
            Verdict::Ok,
            format!("No machine check exceptions since boot. Corrected events could not be checked: {reason}"),
        )
        .measured(0.0, "events"),
        Err(reason) => Check::unavailable(CheckId::MachineChecks, reason),
    }
}

#[cfg(any(target_os = "linux", windows, test))]
fn judge_log(findings: &Findings) -> Check {
    if findings.machine_checks_fatal > 0 {
        return Check::new(
            CheckId::MachineChecks,
            Verdict::Critical,
            format!(
                "{} fatal machine check event(s) in the last {WINDOW_HOURS} h of the log.",
                findings.machine_checks_fatal
            ),
        )
        .measured(f64::from(findings.machine_checks_fatal), "events");
    }
    if findings.machine_checks_corrected > 0 {
        return Check::new(
            CheckId::MachineChecks,
            Verdict::Warning,
            format!(
                "{} corrected hardware error event(s) in the last {WINDOW_HOURS} h of the log.",
                findings.machine_checks_corrected
            ),
        )
        .measured(f64::from(findings.machine_checks_corrected), "events");
    }
    Check::new(
        CheckId::MachineChecks,
        Verdict::Ok,
        format!("No machine check events in the last {WINDOW_HOURS} h of the log."),
    )
    .measured(0.0, "events")
}

/// Sums the machine check exceptions of every CPU from the text of `/proc/interrupts`.
///
/// `None` means the table has no machine check row, as on architectures without one.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn mce_exceptions(interrupts: &str) -> Option<u64> {
    let row = interrupts
        .lines()
        .map(str::trim_start)
        .find(|line| line.starts_with(MCE_ROW))?;
    Some(
        row[MCE_ROW.len()..]
            .split_whitespace()
            .map_while(|token| token.parse::<u64>().ok())
            .fold(0, u64::saturating_add),
    )
}

#[cfg(test)]
mod tests;
