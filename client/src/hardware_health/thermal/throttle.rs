//! The Linux throttle counters: `core_throttle_count` and `package_throttle_count` of every CPU.
//! The reader takes the CPU directory as an argument, so tests run it on a fixture tree.

use crate::hardware_health::{
    counters::CounterHistory,
    model::{Check, CheckId, Verdict},
};
use std::{fs, path::Path, time::Instant};

/// The most CPUs one reading covers.
const MAX_CPUS: usize = 1024;
const NOT_EXPOSED: &str =
    "This CPU does not expose thermal throttle counters. Only Intel CPUs on Linux do.";

/// The throttle events of all CPUs, summed.
pub(super) fn read(root: &Path) -> Option<u64> {
    let mut names: Vec<String> = fs::read_dir(root)
        .ok()?
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.strip_prefix("cpu").is_some_and(is_index))
        .collect();
    names.sort();
    names.truncate(MAX_CPUS);
    let mut total: Option<u64> = None;
    for name in names {
        let directory = root.join(name).join("thermal_throttle");
        for file in ["core_throttle_count", "package_throttle_count"] {
            let Some(count) = fs::read_to_string(directory.join(file))
                .ok()
                .and_then(|text| text.trim().parse::<u64>().ok())
            else {
                continue;
            };
            total = Some(total.unwrap_or(0).saturating_add(count));
        }
    }
    total
}

fn is_index(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// Judges the throttle counters below `root`. `history` remembers the count between calls.
pub(super) fn check(root: &Path, history: &mut CounterHistory, now: Instant) -> Check {
    let Some(total) = read(root) else {
        return Check::unavailable(CheckId::ThermalState, NOT_EXPOSED);
    };
    let rise = history.record(now, total);
    let hours = rise.covered.as_secs().div_ceil(3600).max(1);
    if rise.rising() {
        Check::new(
            CheckId::ThermalState,
            Verdict::Warning,
            format!(
                "The CPU throttled {} time(s) for heat in the last {hours} h.",
                rise.delta
            ),
        )
        .measured(rise.delta as f64, "events")
    } else {
        Check::new(
            CheckId::ThermalState,
            Verdict::Ok,
            format!("No thermal throttling in the last {hours} h. {total} event(s) since boot."),
        )
        .measured(0.0, "events")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tempfile::TempDir;

    fn cpu(root: &Path, index: u32, core: Option<&str>, package: Option<&str>) {
        let directory = root.join(format!("cpu{index}")).join("thermal_throttle");
        fs::create_dir_all(&directory).unwrap();
        if let Some(core) = core {
            fs::write(directory.join("core_throttle_count"), core).unwrap();
        }
        if let Some(package) = package {
            fs::write(directory.join("package_throttle_count"), package).unwrap();
        }
    }

    #[test]
    fn the_counters_of_every_cpu_are_summed() {
        let root = TempDir::new().unwrap();
        cpu(root.path(), 0, Some("2\n"), Some("1\n"));
        cpu(root.path(), 1, Some("0\n"), None);
        fs::create_dir_all(root.path().join("cpufreq")).unwrap();
        assert_eq!(read(root.path()), Some(3));
    }

    #[test]
    fn a_cpu_without_the_counters_is_not_a_pass() {
        let root = TempDir::new().unwrap();
        fs::create_dir_all(root.path().join("cpu0")).unwrap();
        assert_eq!(read(root.path()), None);
        let mut history = CounterHistory::new(Duration::from_secs(86_400));
        let check = check(root.path(), &mut history, Instant::now());
        assert_eq!(check.verdict(), Verdict::Unavailable);
    }

    #[test]
    fn throttling_within_the_window_is_a_warning_and_old_events_are_history() {
        let root = TempDir::new().unwrap();
        cpu(root.path(), 0, Some("40\n"), None);
        let mut history = CounterHistory::new(Duration::from_secs(86_400));
        let start = Instant::now();
        assert_eq!(
            check(root.path(), &mut history, start).verdict(),
            Verdict::Ok
        );
        let hour = Duration::from_secs(3600);
        assert_eq!(
            check(root.path(), &mut history, start + hour).verdict(),
            Verdict::Ok
        );
        cpu(root.path(), 0, Some("44\n"), None);
        let warned = check(root.path(), &mut history, start + 2 * hour);
        assert_eq!(warned.verdict(), Verdict::Warning);
        assert!(warned.reason().unwrap().contains("4 time(s)"));
    }
}
