//! Hardware detail sections of a sample: Apple Silicon chip power and memory pressure, GPU details
//! and battery and UPS state.
//!
//! Every package is a [`SectionProvider`](crate::sections::SectionProvider) that lives in its own
//! module directory and is registered by [`register`]. The wire shapes are documented in
//! `docs/spec/sections/hardware.md` and validated by `shared/src/sections/hardware.ts`.
//!
//! Each source inside a section reports its own [`SourceStatus`], so a consumer can tell a value
//! from a source that is missing on this machine (`unsupported`), refused to this account
//! (`denied`), never read (`unknown`) or older than its freshness window (`stale`). A real zero is
//! always a number and never one of these states.

#[cfg(any(target_os = "macos", test))]
pub(crate) mod apple_silicon;
#[cfg(any(target_os = "linux", test))]
pub(crate) mod attributes;
pub(crate) mod fans;
pub(crate) mod gpu_details;
pub(crate) mod power_devices;

#[cfg(test)]
pub(crate) mod golden;
#[cfg(test)]
mod live;

#[cfg(windows)]
pub(crate) mod powershell;

use crate::{
    policy::PolicyHandle,
    scheduler::Scheduler,
    sections::{Sections, log_registration},
};
use serde::Serialize;
use std::sync::Arc;

/// The longest reason text a source state carries, in characters.
const MAX_REASON_CHARS: usize = 160;

/// How trustworthy one source of a hardware section is right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SourceStatus {
    /// The value was read and is within its freshness window.
    Ok,
    /// The value is older than its freshness window. Its original `collectedAt` is kept.
    Stale,
    /// Nothing was read yet, or the read failed without a more specific cause.
    Unknown,
    /// The source exists but this account may not read it.
    Denied,
    /// The platform, hardware or vendor library behind the source is not present.
    Unsupported,
}

/// A source status with an optional human readable cause.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct SourceState {
    pub(crate) status: SourceStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
}

impl SourceState {
    /// A source that delivered its values.
    pub(crate) const fn ok() -> Self {
        Self {
            status: SourceStatus::Ok,
            reason: None,
        }
    }

    /// A source in `status` for `reason`. The reason is cut to a bounded length.
    pub(crate) fn because(status: SourceStatus, reason: impl AsRef<str>) -> Self {
        Self {
            status,
            reason: Some(reason.as_ref().chars().take(MAX_REASON_CHARS).collect()),
        }
    }

    /// A source that is not present on this machine.
    pub(crate) fn unsupported(reason: impl AsRef<str>) -> Self {
        Self::because(SourceStatus::Unsupported, reason)
    }

    /// A source this account may not read.
    pub(crate) fn denied(reason: impl AsRef<str>) -> Self {
        Self::because(SourceStatus::Denied, reason)
    }

    /// A source that has not produced a value.
    pub(crate) fn unknown(reason: impl AsRef<str>) -> Self {
        Self::because(SourceStatus::Unknown, reason)
    }
}

/// Rounds `value` to `digits` decimal places.
pub(crate) fn round(value: f64, digits: i32) -> f64 {
    let factor = 10f64.powi(digits);
    (value * factor).round() / factor
}

/// Registers the hardware sections that exist on this platform.
///
/// A registration problem is logged and never stops the agent.
pub(crate) fn register(sections: &mut Sections, scheduler: &Scheduler, policy: &Arc<PolicyHandle>) {
    register_platform_sections(sections, scheduler);
    log_registration(sections.register(scheduler, gpu_details::GpuDetailsSection::new(policy)));
    log_registration(sections.register(
        scheduler,
        power_devices::PowerSection::new(Arc::clone(policy)),
    ));
}

#[cfg(target_os = "macos")]
fn register_platform_sections(sections: &mut Sections, scheduler: &Scheduler) {
    log_registration(sections.register(scheduler, apple_silicon::AppleSiliconSection::new()));
}

#[cfg(not(target_os = "macos"))]
fn register_platform_sections(_sections: &mut Sections, _scheduler: &Scheduler) {}

/// The names of the sections [`register`] adds on this platform, in registration order.
#[cfg(test)]
pub(crate) fn section_names() -> Vec<&'static str> {
    let mut names = platform_section_names();
    names.extend([gpu_details::SECTION, power_devices::SECTION]);
    names
}

#[cfg(all(test, target_os = "macos"))]
fn platform_section_names() -> Vec<&'static str> {
    vec![apple_silicon::SECTION]
}

#[cfg(all(test, not(target_os = "macos")))]
fn platform_section_names() -> Vec<&'static str> {
    Vec::new()
}
