//! The `failedServices` section: services that failed or exit abnormally, per platform manager.
//!
//! A unit that was stopped on purpose is not a failure and never listed: systemd reports it as
//! inactive with the result `success`, launchd with an orderly exit status and Windows with exit
//! code 0. The list is bounded, newest failure first, and `total` counts the failures that did not
//! fit. A time the platform does not state is absent and never guessed.

use crate::{
    platform::ProbeFailure,
    scheduler::{Availability, Context, Tier},
    sections::{Delivery, SectionProvider},
};
use serde::Serialize;
use serde_json::Value;
use std::{cmp::Reverse, time::Duration};
#[cfg(any(target_os = "linux", test))]
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

#[cfg(any(target_os = "macos", test))]
mod launchd;
#[cfg(any(target_os = "linux", test))]
mod systemd;
#[cfg(test)]
mod tests;
#[cfg(any(target_os = "windows", test))]
mod windows_services;

/// The name of the section in a sample.
pub(crate) const SECTION: &str = "failedServices";
/// The most units a report lists.
pub(crate) const MAX_UNITS: usize = 100;
const REFRESH: Duration = Duration::from_secs(3600);
/// How long the service manager may take to answer before the answer counts as unknown. Starting
/// PowerShell takes seconds on a cold machine and over ten seconds where it runs under emulation.
const COMMAND_TIMEOUT: Duration = if cfg!(windows) {
    Duration::from_secs(30)
} else {
    Duration::from_secs(8)
};

/// The service manager a report came from.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Manager {
    Systemd,
    Launchd,
    WindowsServices,
}

/// What is wrong with a unit. Only systemd reports restarting units.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum UnitState {
    /// The unit ended in a failure.
    Failed,
    /// The unit failed and its manager is about to start it again.
    Restarting,
}

/// One unit of the report.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Unit {
    pub(crate) name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) display_name: Option<String>,
    pub(crate) state: UnitState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) exit_code: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) signal: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) since: Option<String>,
}

/// Formats a Unix time as the RFC 3339 time of a `since` field.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn since(seconds: i64) -> Option<String> {
    OffsetDateTime::from_unix_timestamp(seconds)
        .ok()?
        .format(&Rfc3339)
        .ok()
}

/// How many candidates the report left out on purpose, so a consumer sees what was not counted.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Excluded {
    /// Services that the manager starts on demand, so a stopped one is not a failure.
    #[serde(skip_serializing_if = "is_zero")]
    pub(crate) trigger_start: usize,
    /// Services that stopped with an exit code that is documented as a success.
    #[serde(skip_serializing_if = "is_zero")]
    pub(crate) benign_exit_code: usize,
}

impl Excluded {
    fn is_empty(&self) -> bool {
        self.trigger_start == 0 && self.benign_exit_code == 0
    }
}

fn is_zero(count: &usize) -> bool {
    *count == 0
}

/// The payload of the section.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    manager: Manager,
    total: usize,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    truncated: bool,
    #[serde(skip_serializing_if = "Excluded::is_empty")]
    excluded: Excluded,
    units: Vec<Unit>,
}

impl Report {
    /// Adds the count of the candidates that were left out.
    #[cfg(any(target_os = "windows", test))]
    pub(crate) fn excluding(mut self, excluded: Excluded) -> Self {
        self.excluded = excluded;
        self
    }
}

/// Orders the units, newest failure first and then by name, and keeps the first [`MAX_UNITS`].
pub(crate) fn report(manager: Manager, mut units: Vec<Unit>) -> Report {
    units.sort_by(|left, right| {
        Reverse(&left.since)
            .cmp(&Reverse(&right.since))
            .then_with(|| left.name.cmp(&right.name))
    });
    let total = units.len();
    units.truncate(MAX_UNITS);
    Report {
        manager,
        total,
        truncated: total > MAX_UNITS,
        excluded: Excluded::default(),
        units,
    }
}

/// Why no report exists.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Unreadable {
    /// The platform has no readable service manager.
    Unsupported,
    /// The operating system refused the read.
    Denied,
    /// The read failed or timed out, so the answer is unknown.
    Failed,
}

impl From<ProbeFailure> for Unreadable {
    fn from(failure: ProbeFailure) -> Self {
        match failure {
            ProbeFailure::Missing => Self::Unsupported,
            ProbeFailure::Denied => Self::Denied,
            ProbeFailure::Failed | ProbeFailure::Rejected(_) => Self::Failed,
        }
    }
}

#[cfg(target_os = "linux")]
fn read() -> Result<Report, Unreadable> {
    systemd::read(COMMAND_TIMEOUT)
}

#[cfg(target_os = "macos")]
fn read() -> Result<Report, Unreadable> {
    launchd::read(COMMAND_TIMEOUT)
}

#[cfg(target_os = "windows")]
fn read() -> Result<Report, Unreadable> {
    windows_services::read(COMMAND_TIMEOUT)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn read() -> Result<Report, Unreadable> {
    Err(Unreadable::Unsupported)
}

/// The slow tier provider of the section. A change of the list is reported at the next
/// collection and an unchanged list is repeated every hour.
pub(crate) struct FailedServices {
    availability: Availability,
}

impl FailedServices {
    pub(crate) fn new() -> Self {
        Self {
            availability: Availability::Available,
        }
    }

    fn apply(&mut self, result: Result<Report, Unreadable>) -> Option<Value> {
        match result {
            Ok(report) => {
                self.availability = Availability::Available;
                serde_json::to_value(report).ok()
            }
            Err(Unreadable::Unsupported) => {
                self.availability = Availability::Unsupported;
                None
            }
            Err(Unreadable::Denied) => {
                self.availability = Availability::Denied;
                None
            }
            Err(Unreadable::Failed) => {
                self.availability = Availability::Available;
                None
            }
        }
    }
}

impl SectionProvider for FailedServices {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Slow
    }

    fn delivery(&self) -> Delivery {
        Delivery::OnChange {
            ignore: &[],
            refresh: REFRESH,
        }
    }

    fn availability(&self) -> Availability {
        self.availability
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        let result = read();
        self.apply(result)
    }
}
