//! The authorized entry of a cleanup job, called by the control channel.

use super::{
    engine::{self, Outcome, Request, RequestError},
    executor::DockerExecutor,
};
use crate::{
    engine_access::Access,
    engines::EngineKind,
    policy::{Authority, Capability, Denial},
};
use std::{fmt, sync::atomic::AtomicBool};
use time::OffsetDateTime;

/// Why a job did not start.
#[derive(Debug)]
pub(crate) enum Refusal {
    /// The request is malformed.
    Invalid(RequestError),
    /// The policy, the expiry or the freshness of the selection refused it.
    Denied(Denial),
    /// The engine behind the selection cannot be reached.
    Engine(Access),
}

impl fmt::Display for Refusal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(error) => error.fmt(formatter),
            Self::Denied(denial) => denial.fmt(formatter),
            Self::Engine(access) => write!(formatter, "the Docker engine is {access:?}"),
        }
    }
}

fn prepare(
    authority: &Authority<'_>,
    request: &Request,
    expires_at: Option<OffsetDateTime>,
) -> Result<DockerExecutor, Refusal> {
    authority
        .authorize(Capability::Cleanup, None, expires_at)
        .map_err(Refusal::Denied)?;
    if request.items.iter().any(|item| item.kind.executable()) {
        authority
            .authorize(
                Capability::DockerControl,
                Some(EngineKind::Docker),
                expires_at,
            )
            .map_err(Refusal::Denied)?;
    }
    DockerExecutor::connect().map_err(Refusal::Engine)
}

/// Authorizes and runs a cleanup job against the local Docker daemon.
///
/// The cleanup capability and, for Docker objects, the Docker control capability must both be
/// granted at this moment. Nothing is removed when either is missing.
pub(crate) fn execute(
    authority: &Authority<'_>,
    request: &Request,
    expires_at: Option<OffsetDateTime>,
    cancel: &AtomicBool,
) -> Result<Outcome, Refusal> {
    let mut executor = prepare(authority, request, expires_at)?;
    engine::run(&mut executor, request, cancel).map_err(Refusal::Invalid)
}

/// Authorizes again and retries the failed items of an earlier job, item by item.
#[cfg_attr(
    not(test),
    expect(
        dead_code,
        reason = "a retry is a new command with the failed items, the agent keeps no earlier outcome"
    )
)]
pub(crate) fn retry(
    authority: &Authority<'_>,
    request: &Request,
    previous: &Outcome,
    expires_at: Option<OffsetDateTime>,
    cancel: &AtomicBool,
) -> Result<Outcome, Refusal> {
    let mut executor = prepare(authority, request, expires_at)?;
    engine::retry(&mut executor, request, previous, cancel).map_err(Refusal::Invalid)
}

#[cfg(test)]
mod tests;
