//! The authorized entry of a benchmark run, called by the control channel.

use super::{
    control::Cancel,
    model::{RunMode, Settings},
    runner::{Run, RunError, Runner},
};
use crate::policy::{Authority, Capability, Denial};
use std::fmt;
use time::OffsetDateTime;

/// Why a dispatched run did not start.
#[derive(Debug)]
pub(crate) enum Refusal {
    /// The policy or the command expiry refused it.
    Denied(Denial),
    /// The request is malformed, another run is in progress, or the storage failed.
    Run(RunError),
}

impl fmt::Display for Refusal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Denied(denial) => denial.fmt(formatter),
            Self::Run(error) => error.fmt(formatter),
        }
    }
}

/// Authorizes the benchmark capability at this moment and runs `run_id`.
///
/// Nothing is measured when the capability is not granted. A repeated dispatch of an id returns
/// its stored result.
pub(crate) fn execute(
    authority: &Authority<'_>,
    runner: &Runner<'_>,
    run_id: &str,
    settings: Settings,
    expires_at: Option<OffsetDateTime>,
    cancel: &Cancel,
) -> Result<Run, Refusal> {
    authority
        .authorize(capability_of(settings.mode), None, expires_at)
        .map_err(Refusal::Denied)?;
    runner.run(run_id, settings, cancel).map_err(Refusal::Run)
}

/// The capability a run of `mode` needs: the load modes need the stress grant. The standard and the network
/// speed test need the benchmark grant.
const fn capability_of(mode: RunMode) -> Capability {
    match mode {
        RunMode::Standard | RunMode::Network => Capability::Benchmark,
        RunMode::Stress | RunMode::Stability => Capability::Stress,
    }
}
