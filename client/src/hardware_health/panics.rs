//! The machine check row on macOS: kernel panics.
//!
//! macOS keeps no machine check log a normal account can read. A hardware fault that the system
//! cannot recover from ends in a kernel panic, and the system writes a panic report to
//! `/Library/Logs/DiagnosticReports` (older reports move to its `Retired` folder). Admin accounts
//! can list that folder, so the check counts the panic reports of the panic window. A panic can also
//! come from a faulty driver, so a few panics are a warning and a series of them is critical.

use super::{
    model::{Check, CheckId},
    thresholds::{self, KERNEL_PANIC_WINDOW_DAYS},
};
use std::{
    collections::HashSet,
    fs, io,
    path::Path,
    time::{Duration, SystemTime},
};

/// The folder the system writes its diagnostic reports to.
#[cfg(target_os = "macos")]
const REPORTS_DIR: &str = "/Library/Logs/DiagnosticReports";
/// The folder below it that older reports are moved to.
const RETIRED_DIR: &str = "Retired";
/// The most directory entries one scan looks at.
const MAX_ENTRIES: usize = 5000;
const UNREADABLE: &str =
    "The panic reports in /Library/Logs/DiagnosticReports cannot be read by this account.";

/// The event a report file belongs to, or `None` when the file is not a kernel panic report.
///
/// macOS can write a full and a base report for one panic (`panic-full-<time>.panic`,
/// `panic-base-<time>.panic`), so both map to the same event. Older systems wrote
/// `Kernel_<time>.panic`, newer ones may use the `.ips` extension.
fn panic_event(file_name: &str) -> Option<String> {
    let name = file_name.to_ascii_lowercase();
    let (stem, extension) = name.rsplit_once('.')?;
    let named_panic = stem.starts_with("panic") || stem.starts_with("kernel");
    let is_report = extension == "panic" || (extension == "ips" && named_panic);
    if !is_report {
        return None;
    }
    let event = stem
        .strip_prefix("panic-full-")
        .or_else(|| stem.strip_prefix("panic-base-"))
        .unwrap_or(stem);
    Some(event.to_owned())
}

fn collect(directory: &Path, since: SystemTime, events: &mut HashSet<String>) -> io::Result<()> {
    for entry in fs::read_dir(directory)?.take(MAX_ENTRIES).flatten() {
        let Some(event) = entry.file_name().to_str().and_then(panic_event) else {
            continue;
        };
        let recent = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .is_ok_and(|modified| modified >= since);
        if recent {
            events.insert(event);
        }
    }
    Ok(())
}

/// Counts the kernel panics of the window in `directory` and its `Retired` folder. A folder that
/// cannot be read is an error, a missing `Retired` folder is not.
pub(crate) fn count_in(directory: &Path, now: SystemTime) -> io::Result<u32> {
    let window = Duration::from_secs(KERNEL_PANIC_WINDOW_DAYS * 24 * 3600);
    let since = now.checked_sub(window).unwrap_or(SystemTime::UNIX_EPOCH);
    let mut events = HashSet::new();
    collect(directory, since, &mut events)?;
    let _ = collect(&directory.join(RETIRED_DIR), since, &mut events);
    Ok(u32::try_from(events.len()).unwrap_or(u32::MAX))
}

/// Judges the counted panics, or says why the reports could not be read.
pub(crate) fn check(counted: io::Result<u32>) -> Check {
    let Ok(count) = counted else {
        return Check::unavailable(CheckId::MachineChecks, UNREADABLE);
    };
    let verdict = thresholds::kernel_panics(count);
    let reason = if count == 0 {
        format!(
            "No kernel panic in the last {KERNEL_PANIC_WINDOW_DAYS} days. macOS reports hardware faults as panics, not as machine checks."
        )
    } else {
        format!(
            "{count} kernel panic(s) in the last {KERNEL_PANIC_WINDOW_DAYS} days. A panic comes from failing hardware or a faulty driver."
        )
    };
    Check::new(CheckId::MachineChecks, verdict, reason).measured(f64::from(count), "panics")
}

/// Reads the panic reports of this machine.
#[cfg(target_os = "macos")]
pub(crate) fn scan() -> Check {
    check(count_in(Path::new(REPORTS_DIR), SystemTime::now()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hardware_health::model::Verdict;
    use std::fs::File;

    #[test]
    fn panic_reports_are_told_apart_from_other_diagnostic_reports() {
        assert_eq!(
            panic_event("panic-full-2026-12-01-101010.0002.panic").as_deref(),
            Some("2026-12-01-101010.0002")
        );
        assert_eq!(
            panic_event("panic-base-2026-12-01-101010.0002.panic").as_deref(),
            Some("2026-12-01-101010.0002")
        );
        assert!(panic_event("Kernel_2019-05-01-101010_Mac.panic").is_some());
        assert!(panic_event("panic-full-2026-12-01-101010.ips").is_some());
        assert!(panic_event("Discord_2026-12-18-215406_Mac.diag").is_none());
        assert!(panic_event("Safari-2026-12-18-215406.ips").is_none());
        assert!(panic_event("shutdown_stall_2026-12-14-205843_Mac.shutdownStall").is_none());
        assert!(panic_event("panic").is_none());
    }

    #[test]
    fn panics_of_the_window_are_counted_once_per_event_including_retired_reports() {
        let directory = tempfile::tempdir().unwrap();
        let retired = directory.path().join(RETIRED_DIR);
        fs::create_dir(&retired).unwrap();
        for name in [
            "panic-full-2026-12-01-101010.0002.panic",
            "panic-base-2026-12-01-101010.0002.panic",
            "Discord_2026-12-18-215406_Mac.diag",
        ] {
            File::create(directory.path().join(name)).unwrap();
        }
        File::create(retired.join("Kernel_2026-11-30-090000_Mac.panic")).unwrap();
        let now = SystemTime::now();
        assert_eq!(count_in(directory.path(), now).unwrap(), 2);

        let much_later = now + Duration::from_secs((KERNEL_PANIC_WINDOW_DAYS + 1) * 24 * 3600);
        assert_eq!(count_in(directory.path(), much_later).unwrap(), 0);
    }

    #[test]
    fn a_folder_that_cannot_be_read_is_unavailable_and_never_a_pass() {
        let missing = Path::new("/nonexistent/nodestats/diagnostic-reports");
        let check = check(count_in(missing, SystemTime::now()));
        assert_eq!(check.verdict(), Verdict::Unavailable);
        assert_eq!(check.reason(), Some(UNREADABLE));
    }

    #[test]
    fn the_count_decides_the_verdict_and_is_reported() {
        assert_eq!(check(Ok(0)).verdict(), Verdict::Ok);
        let warning = check(Ok(1));
        assert_eq!(warning.verdict(), Verdict::Warning);
        assert!(warning.reason().unwrap().starts_with("1 kernel panic(s)"));
        assert_eq!(check(Ok(3)).verdict(), Verdict::Critical);
        for count in [0, 1, 3] {
            assert!(check(Ok(count)).reason().unwrap().chars().count() <= 160);
        }
    }
}
