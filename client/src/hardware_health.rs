//! The `hardwareHealth` section: a read-only health report of the machine, with no load.
//!
//! Each check ends in `ok`, `warning`, `critical` or `unavailable` with a reason. A check that
//! could not run is `unavailable` and never counts as a pass. The checks reuse what the agent
//! already reads (SMART rows, batteries, fans and temperatures) and add the memory error counters,
//! the machine checks, bounded log scans and the thermal state. The section is collected on the
//! slow tier and delivered when it changes. The wire shape is documented in
//! `docs/spec/hardware-health.md` and validated by `shared/src/monitor-health.ts`.

mod battery;
#[cfg(any(target_os = "linux", test))]
mod counters;
mod fans_check;
mod feed;
mod log_checks;
mod log_scan;
mod memory_ecc;
mod model;
#[cfg(any(target_os = "macos", test))]
mod panics;
pub(crate) mod stability;
mod storage;
mod thermal;
pub(crate) mod thresholds;

use crate::{
    hardware::fans,
    metrics::Metric,
    scheduler::Grant,
    scheduler::{Context, Scheduler, Tier},
    sections::{Delivery, SectionProvider, Sections, log_registration},
};
use feed::Snapshot;
use log_scan::CachedScanner;
use memory_ecc::EccMonitor;
use model::{Check, Report};
use serde_json::Value;
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use thermal::ThermalMonitor;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

#[cfg(test)]
mod tests;

/// The name of the section in a sample.
pub(crate) const SECTION: &str = "hardwareHealth";
/// An unchanged report is sent again after this long.
const REFRESH: Duration = Duration::from_secs(3600);
/// The longest the first report waits for the first sample and SMART scan after the agent started.
/// A report collected before them would call the drives unchecked until the next slow tick.
const STARTUP_GRACE: Duration = Duration::from_secs(120);
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
const NO_MACHINE_CHECKS: &str = "This platform exposes no machine check log.";

/// Publishes the metrics of one sample, so the next collection of the report can read the SMART,
/// fan and temperature rows without reading them a second time.
pub(crate) fn publish(metrics: &[Metric]) {
    feed::publish(metrics);
}

/// Registers the section.
pub(crate) fn register(sections: &mut Sections, scheduler: &Scheduler) {
    log_registration(sections.register(scheduler, HardwareHealthSection::new()));
}

/// The provider of the `hardwareHealth` section.
pub(crate) struct HardwareHealthSection {
    ecc: EccMonitor,
    thermal: ThermalMonitor,
    logs: CachedScanner,
    started: Instant,
    ready: AtomicBool,
}

impl HardwareHealthSection {
    /// A provider that reads the log of this machine.
    pub(crate) fn new() -> Self {
        Self::with_scanner(CachedScanner::platform())
    }

    fn with_scanner(logs: CachedScanner) -> Self {
        Self {
            ecc: EccMonitor::new(),
            thermal: ThermalMonitor::new(),
            logs,
            started: Instant::now(),
            ready: AtomicBool::new(false),
        }
    }

    /// Whether the first report may be collected: once the sampler published a sample with a
    /// finished SMART scan, or once the startup grace ran out. It stays given after that, so a
    /// sampler that stops later never turns the section into `denied`.
    fn started_up(&self, feed_ready: bool, now: Instant) -> bool {
        if self.ready.load(Ordering::Relaxed) {
            return true;
        }
        let ready = feed_ready || now.duration_since(self.started) >= STARTUP_GRACE;
        if ready {
            self.ready.store(true, Ordering::Relaxed);
        }
        ready
    }

    /// Runs every check and assembles the report.
    fn report(&mut self, now: Instant, observed_at: OffsetDateTime) -> Report {
        let snapshot = feed::latest();
        let fans_snapshot = snapshot
            .clone()
            .unwrap_or_else(|| Snapshot::fans_only(&fans::read()));
        let scan = self.logs.scan(now);
        let checks: Vec<Check> = vec![
            storage::smart_check(snapshot.as_ref()),
            storage::wear_check(snapshot.as_ref()),
            battery::check(),
            self.ecc.check(now),
            machine_checks(&scan),
            log_checks::disk_io_check(&scan),
            self.thermal.check(now),
            fans_check::check(Some(&fans_snapshot)),
            stability::check(stability::latest().as_ref()),
        ];
        Report::assemble(checks, observed_at.format(&Rfc3339).unwrap_or_default())
    }
}

#[cfg(target_os = "linux")]
fn machine_checks(scan: &log_scan::Scan) -> Check {
    let exceptions = std::fs::read_to_string("/proc/interrupts")
        .ok()
        .and_then(|table| log_checks::mce_exceptions(&table));
    log_checks::machine_check(scan, exceptions)
}

#[cfg(windows)]
fn machine_checks(scan: &log_scan::Scan) -> Check {
    log_checks::machine_check(scan, None)
}

#[cfg(target_os = "macos")]
fn machine_checks(_scan: &log_scan::Scan) -> Check {
    panics::scan()
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn machine_checks(_scan: &log_scan::Scan) -> Check {
    Check::unsupported(model::CheckId::MachineChecks, NO_MACHINE_CHECKS)
}

impl SectionProvider for HardwareHealthSection {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Slow
    }

    fn delivery(&self) -> Delivery {
        Delivery::OnChange {
            ignore: &["observedAt"],
            refresh: REFRESH,
        }
    }

    fn grant(&self) -> Grant {
        Grant::of(self.started_up(feed::ready(), Instant::now()))
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        let report = self.report(Instant::now(), OffsetDateTime::now_utc());
        serde_json::to_value(report).ok()
    }
}
