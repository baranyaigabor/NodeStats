//! The threshold table of the health report and the verdict rules built on it.
//!
//! The numbers mirror `HEALTH_THRESHOLDS` in `shared/src/monitor-health.ts`, which is the single
//! table the frontend and the alert rules read. `shared/test/monitor-health.test.mjs` recomputes
//! the verdicts of the golden payloads with the shared table, so a number changed on only one side
//! fails a test.

use super::model::Verdict;

/// A battery below this share of its design capacity is a warning.
pub(crate) const BATTERY_WARN_BELOW_PERCENT: f64 = 80.0;
/// A battery below this share of its design capacity is critical.
pub(crate) const BATTERY_CRITICAL_BELOW_PERCENT: f64 = 60.0;
/// An SSD that used more than this share of its rated endurance is a warning.
pub(crate) const SSD_WEAR_WARN_ABOVE_PERCENT: f64 = 80.0;
/// An SSD that used more than this share of its rated endurance is critical.
pub(crate) const SSD_WEAR_CRITICAL_ABOVE_PERCENT: f64 = 95.0;
/// This many disk I/O error events in the log window are a warning.
pub(crate) const DISK_IO_WARN_AT_COUNT: u32 = 1;
/// This many disk I/O error events in the log window are critical.
pub(crate) const DISK_IO_CRITICAL_AT_COUNT: u32 = 25;
/// A thermal pressure level of at least this value is a warning (2 is serious).
#[cfg(any(target_os = "macos", test))]
pub(crate) const THERMAL_WARN_AT_LEVEL: u8 = 2;
/// A thermal pressure level of at least this value is critical (3 is critical).
#[cfg(any(target_os = "macos", test))]
pub(crate) const THERMAL_CRITICAL_AT_LEVEL: u8 = 3;
/// A stopped fan on a machine this hot is a warning.
pub(crate) const FAN_STOPPED_WARN_AT_CELSIUS: f64 = 80.0;
/// A stopped fan on a machine this hot is critical.
pub(crate) const FAN_STOPPED_CRITICAL_AT_CELSIUS: f64 = 90.0;
/// This many kernel panics in the panic window are a warning.
#[cfg(any(target_os = "macos", test))]
pub(crate) const KERNEL_PANIC_WARN_AT_COUNT: u32 = 1;
/// This many kernel panics in the panic window are critical.
#[cfg(any(target_os = "macos", test))]
pub(crate) const KERNEL_PANIC_CRITICAL_AT_COUNT: u32 = 3;
/// The window in which kernel panics count, in days.
#[cfg(any(target_os = "macos", test))]
pub(crate) const KERNEL_PANIC_WINDOW_DAYS: u64 = 30;
/// The window in which rising corrected memory errors count, in hours.
#[cfg(target_os = "linux")]
pub(crate) const ECC_WINDOW_HOURS: u64 = 24;
/// The window in which a rising throttle counter counts, in hours.
#[cfg(target_os = "linux")]
pub(crate) const THROTTLE_WINDOW_HOURS: u64 = 24;

/// The verdict of a battery from its capacity as a percentage of the design capacity.
pub(crate) fn battery(health_percent: f64) -> Verdict {
    if health_percent < BATTERY_CRITICAL_BELOW_PERCENT {
        Verdict::Critical
    } else if health_percent < BATTERY_WARN_BELOW_PERCENT {
        Verdict::Warning
    } else {
        Verdict::Ok
    }
}

/// The verdict of an SSD from the percentage of its rated endurance that is used up.
pub(crate) fn ssd_wear(used_percent: f64) -> Verdict {
    if used_percent > SSD_WEAR_CRITICAL_ABOVE_PERCENT {
        Verdict::Critical
    } else if used_percent > SSD_WEAR_WARN_ABOVE_PERCENT {
        Verdict::Warning
    } else {
        Verdict::Ok
    }
}

/// What the SMART rows of one drive show, as the verdict rules read them.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct SmartFindings {
    /// The drive's own health assessment.
    pub(crate) passed: bool,
    /// Media and data integrity errors the drive logged, when it reports them.
    pub(crate) media_errors: Option<f64>,
    /// The NVMe critical warning bit field, when the drive reports it.
    pub(crate) critical_warning: Option<f64>,
    /// Reallocated, pending and uncorrectable sectors added up, when the drive reports them.
    pub(crate) sectors_at_risk: Option<f64>,
    /// Whether the newest finished self-test passed, when one has finished.
    pub(crate) last_self_test_passed: Option<bool>,
}

/// The verdict of the SMART status of one drive. A failed assessment or any critical warning is
/// critical. Logged media errors, sectors at risk on a passing drive and a failed last self-test are
/// a warning. CRC errors are cable related and historic, so they never change the verdict.
pub(crate) fn smart(findings: SmartFindings) -> Verdict {
    if !findings.passed || findings.critical_warning.is_some_and(|bits| bits > 0.0) {
        Verdict::Critical
    } else if findings.media_errors.is_some_and(|errors| errors > 0.0)
        || findings
            .sectors_at_risk
            .is_some_and(|sectors| sectors > 0.0)
        || findings.last_self_test_passed == Some(false)
    {
        Verdict::Warning
    } else {
        Verdict::Ok
    }
}

/// The verdict of the kernel panics the system recorded within the panic window.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn kernel_panics(count: u32) -> Verdict {
    if count >= KERNEL_PANIC_CRITICAL_AT_COUNT {
        Verdict::Critical
    } else if count >= KERNEL_PANIC_WARN_AT_COUNT {
        Verdict::Warning
    } else {
        Verdict::Ok
    }
}

/// The verdict of the memory error counters. Any uncorrected error is critical, corrected errors
/// that rose within the window are a warning.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn ecc(uncorrected: u64, corrected_rising: bool) -> Verdict {
    if uncorrected > 0 {
        Verdict::Critical
    } else if corrected_rising {
        Verdict::Warning
    } else {
        Verdict::Ok
    }
}

/// The verdict of the disk I/O error events found in the log window.
pub(crate) fn disk_io_errors(count: u32) -> Verdict {
    if count >= DISK_IO_CRITICAL_AT_COUNT {
        Verdict::Critical
    } else if count >= DISK_IO_WARN_AT_COUNT {
        Verdict::Warning
    } else {
        Verdict::Ok
    }
}

/// The verdict of the thermal pressure level, where 0 is nominal, 1 fair, 2 serious and 3 critical.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn thermal_state(level: u8) -> Verdict {
    if level >= THERMAL_CRITICAL_AT_LEVEL {
        Verdict::Critical
    } else if level >= THERMAL_WARN_AT_LEVEL {
        Verdict::Warning
    } else {
        Verdict::Ok
    }
}

/// The verdict of a fan. A stopped fan is only a problem while the machine is hot.
pub(crate) fn fan(rpm: f64, hottest_celsius: Option<f64>) -> Verdict {
    match hottest_celsius {
        Some(celsius) if rpm <= 0.0 && celsius >= FAN_STOPPED_CRITICAL_AT_CELSIUS => {
            Verdict::Critical
        }
        Some(celsius) if rpm <= 0.0 && celsius >= FAN_STOPPED_WARN_AT_CELSIUS => Verdict::Warning,
        _ => Verdict::Ok,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_battery_is_judged_at_the_documented_boundaries() {
        assert_eq!(battery(100.0), Verdict::Ok);
        assert_eq!(battery(80.0), Verdict::Ok);
        assert_eq!(battery(79.9), Verdict::Warning);
        assert_eq!(battery(60.0), Verdict::Warning);
        assert_eq!(battery(59.9), Verdict::Critical);
    }

    #[test]
    fn ssd_wear_is_judged_at_the_documented_boundaries() {
        assert_eq!(ssd_wear(0.0), Verdict::Ok);
        assert_eq!(ssd_wear(80.0), Verdict::Ok);
        assert_eq!(ssd_wear(80.1), Verdict::Warning);
        assert_eq!(ssd_wear(95.0), Verdict::Warning);
        assert_eq!(ssd_wear(95.1), Verdict::Critical);
    }

    #[test]
    fn a_smart_failure_is_critical_and_media_errors_are_a_warning() {
        let drive = |passed, media_errors| SmartFindings {
            passed,
            media_errors,
            ..SmartFindings::default()
        };
        assert_eq!(smart(drive(false, None)), Verdict::Critical);
        assert_eq!(smart(drive(false, Some(0.0))), Verdict::Critical);
        assert_eq!(smart(drive(true, Some(3.0))), Verdict::Warning);
        assert_eq!(smart(drive(true, Some(0.0))), Verdict::Ok);
        assert_eq!(smart(drive(true, None)), Verdict::Ok);
    }

    #[test]
    fn any_critical_warning_bit_is_critical_even_on_a_passing_drive() {
        let warning = |bits| SmartFindings {
            passed: true,
            critical_warning: Some(bits),
            ..SmartFindings::default()
        };
        assert_eq!(smart(warning(0.0)), Verdict::Ok);
        assert_eq!(smart(warning(1.0)), Verdict::Critical);
        assert_eq!(smart(warning(4.0)), Verdict::Critical);
    }

    #[test]
    fn sectors_at_risk_and_a_failed_last_self_test_are_warnings_on_a_passing_drive() {
        let findings = |sectors, self_test| SmartFindings {
            passed: true,
            sectors_at_risk: sectors,
            last_self_test_passed: self_test,
            ..SmartFindings::default()
        };
        assert_eq!(smart(findings(Some(1.0), None)), Verdict::Warning);
        assert_eq!(smart(findings(Some(0.0), None)), Verdict::Ok);
        assert_eq!(smart(findings(None, Some(false))), Verdict::Warning);
        assert_eq!(smart(findings(None, Some(true))), Verdict::Ok);
        assert_eq!(smart(findings(None, None)), Verdict::Ok);
    }

    #[test]
    fn an_uncorrected_ecc_error_is_critical_and_rising_corrected_errors_warn() {
        assert_eq!(ecc(1, false), Verdict::Critical);
        assert_eq!(ecc(0, true), Verdict::Warning);
        assert_eq!(ecc(0, false), Verdict::Ok);
    }

    #[test]
    fn disk_io_errors_escalate_with_their_count() {
        assert_eq!(disk_io_errors(0), Verdict::Ok);
        assert_eq!(disk_io_errors(1), Verdict::Warning);
        assert_eq!(disk_io_errors(24), Verdict::Warning);
        assert_eq!(disk_io_errors(25), Verdict::Critical);
    }

    #[test]
    fn kernel_panics_escalate_with_their_count() {
        assert_eq!(kernel_panics(0), Verdict::Ok);
        assert_eq!(kernel_panics(1), Verdict::Warning);
        assert_eq!(kernel_panics(2), Verdict::Warning);
        assert_eq!(kernel_panics(3), Verdict::Critical);
    }

    #[test]
    fn the_thermal_level_maps_to_verdicts() {
        assert_eq!(thermal_state(0), Verdict::Ok);
        assert_eq!(thermal_state(1), Verdict::Ok);
        assert_eq!(thermal_state(2), Verdict::Warning);
        assert_eq!(thermal_state(3), Verdict::Critical);
        assert_eq!(thermal_state(4), Verdict::Critical);
    }

    #[test]
    fn a_stopped_fan_matters_only_on_a_hot_machine() {
        assert_eq!(fan(0.0, Some(85.0)), Verdict::Warning);
        assert_eq!(fan(0.0, Some(90.0)), Verdict::Critical);
        assert_eq!(fan(0.0, Some(60.0)), Verdict::Ok);
        assert_eq!(fan(0.0, None), Verdict::Ok);
        assert_eq!(fan(1200.0, Some(95.0)), Verdict::Ok);
    }
}
