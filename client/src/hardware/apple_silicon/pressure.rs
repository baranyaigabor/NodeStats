//! Memory pressure and swap from the values the kernel publishes through `sysctl`.
//!
//! The pressure level is the one the system itself uses to decide when to compress and purge
//! memory, so it says more about a struggling Mac than a plain used or free figure.

use crate::hardware::{SourceState, SourceStatus};
use serde::Serialize;

const LEVEL_NORMAL: i32 = 1;
const LEVEL_WARNING: i32 = 2;
const LEVEL_CRITICAL: i32 = 4;
const MAX_PERCENT: i32 = 100;

/// Why one kernel value could not be read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Failure {
    /// The kernel does not publish the value.
    Missing,
    /// This account may not read the value.
    Denied,
    /// Any other failure.
    Other,
}

/// The swap usage as the kernel reports it, in bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct RawSwap {
    pub(crate) total_bytes: u64,
    pub(crate) used_bytes: u64,
    pub(crate) encrypted: bool,
}

/// The values read from the kernel, each with its own outcome.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct RawPressure {
    pub(crate) level: Result<i32, Failure>,
    pub(crate) free_percent: Result<i32, Failure>,
    pub(crate) swap: Result<RawSwap, Failure>,
}

/// How hard the system works to keep memory available.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PressureLevel {
    Normal,
    Warning,
    Critical,
}

/// The memory pressure of this Mac.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryPressure {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) level: Option<PressureLevel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) free_percent: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) swap_total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) swap_used_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) swap_encrypted: Option<bool>,
}

/// Converts the raw kernel values into the payload and the state of the source.
///
/// A value the kernel does not publish is simply absent and named in the reason of an `ok`
/// source. Only when no value could be read at all the source is `denied`, `unsupported` or
/// `unknown`, in that order of precedence.
pub(crate) fn interpret(raw: &RawPressure) -> (MemoryPressure, SourceState) {
    let mut pressure = MemoryPressure::default();
    let mut missing: Vec<&str> = Vec::new();
    match raw.level.map(level_of) {
        Ok(Some(level)) => pressure.level = Some(level),
        Ok(None) | Err(_) => missing.push("level"),
    }
    match raw.free_percent.map(percent_of) {
        Ok(Some(percent)) => pressure.free_percent = Some(percent),
        Ok(None) | Err(_) => missing.push("freePercent"),
    }
    match raw.swap {
        Ok(swap) if swap.used_bytes <= swap.total_bytes => {
            pressure.swap_total_bytes = Some(swap.total_bytes);
            pressure.swap_used_bytes = Some(swap.used_bytes);
            pressure.swap_encrypted = Some(swap.encrypted);
        }
        Ok(_) | Err(_) => missing.push("swap"),
    }
    let state = state_of(raw, &missing);
    (pressure, state)
}

fn state_of(raw: &RawPressure, missing: &[&str]) -> SourceState {
    if missing.is_empty() {
        return SourceState::ok();
    }
    if missing.len() < 3 {
        return SourceState::because(
            SourceStatus::Ok,
            format!("no reading for: {}", missing.join(", ")),
        );
    }
    let failures = [raw.level.err(), raw.free_percent.err(), raw.swap.err()];
    if failures.contains(&Some(Failure::Denied)) {
        SourceState::denied("this account may not read the memory pressure values")
    } else if failures
        .iter()
        .all(|failure| *failure == Some(Failure::Missing))
    {
        SourceState::unsupported("this system does not publish memory pressure values")
    } else {
        SourceState::unknown("the memory pressure values could not be read")
    }
}

fn level_of(code: i32) -> Option<PressureLevel> {
    match code {
        LEVEL_NORMAL => Some(PressureLevel::Normal),
        LEVEL_WARNING => Some(PressureLevel::Warning),
        LEVEL_CRITICAL => Some(PressureLevel::Critical),
        _ => None,
    }
}

fn percent_of(value: i32) -> Option<u8> {
    (0..=MAX_PERCENT)
        .contains(&value)
        .then(|| u8::try_from(value).ok())
        .flatten()
}

#[cfg(test)]
mod tests;
