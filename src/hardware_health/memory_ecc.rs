//! The memory error check.
//!
//! Linux publishes the counters of the EDAC memory controllers under
//! `/sys/devices/system/edac/mc/mc*`. A server with ECC memory shows corrected and uncorrected
//! error counts there. macOS and Windows expose no such counters to a normal account, so the check
//! is `unsupported` there: it says so instead of passing, and it is not a check that is missing.

#[cfg(any(target_os = "linux", test))]
mod edac;

use super::model::Check;
#[cfg(not(target_os = "linux"))]
use super::model::CheckId;
#[cfg(target_os = "linux")]
use super::{counters::CounterHistory, thresholds::ECC_WINDOW_HOURS};
#[cfg(target_os = "linux")]
use std::time::Duration;
use std::time::Instant;

#[cfg(target_os = "linux")]
const EDAC_ROOT: &str = "/sys/devices/system/edac/mc";
#[cfg(target_os = "macos")]
const UNAVAILABLE: &str = "macOS exposes no memory error counters.";
#[cfg(windows)]
const UNAVAILABLE: &str =
    "Windows exposes no memory error counters. Hardware errors appear under machine checks.";
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
const UNAVAILABLE: &str = "This platform exposes no memory error counters.";

/// Remembers the corrected error count so a rise within the window can be told from history.
#[derive(Debug)]
pub(crate) struct EccMonitor {
    #[cfg(target_os = "linux")]
    corrected: CounterHistory,
}

impl EccMonitor {
    /// A monitor that watches corrected errors over the ECC window of the threshold table.
    pub(crate) fn new() -> Self {
        Self {
            #[cfg(target_os = "linux")]
            corrected: CounterHistory::new(Duration::from_secs(ECC_WINDOW_HOURS * 3600)),
        }
    }

    /// Reads the counters of this machine and judges them.
    #[cfg(target_os = "linux")]
    pub(crate) fn check(&mut self, now: Instant) -> Check {
        edac::check(std::path::Path::new(EDAC_ROOT), &mut self.corrected, now)
    }

    /// Reads the counters of this machine and judges them.
    #[cfg(not(target_os = "linux"))]
    pub(crate) fn check(&mut self, _now: Instant) -> Check {
        Check::unsupported(CheckId::MemoryEcc, UNAVAILABLE)
    }
}
