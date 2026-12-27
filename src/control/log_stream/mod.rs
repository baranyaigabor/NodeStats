//! Read-only log streams of workloads over the control channel (`logStream.v1`).
//!
//! The server sends `logSubscribe` for one inventory target, the agent answers with `logChunk`
//! batches and ends with `logEnd`, see "Log streams" in `docs/spec/control-protocol.md`. A stream
//! belongs to one connection: it is dropped, and its processes are killed, when the connection
//! ends.
//!
//! # Layout
//!
//! - [`StreamSet`] holds the streams of one connection and is driven by the session.
//! - [`LogOpener`] authorizes and opens a [`LogSource`], [`DockerLogs`] is the one of the channel.
//! - [`LocalLogs`] serves the same streams to the desktop app of this computer, with pods too.
//! - Pacing, batching and the `dropped` accounting live in the stream, so a flood never grows
//!   memory and never silently disappears.

mod docker;
mod follow;
mod guard;
mod kube;
mod local;
mod pacing;
mod record;
mod set;
mod source;
mod stream;

#[cfg(test)]
pub(crate) mod fakes;

#[cfg(test)]
pub(crate) use self::source::{OpenFailure, SourceState};
pub(crate) use self::{
    docker::DockerLogs,
    local::{LOCAL_LOG_FEATURE, LocalLogCommand, LocalLogs},
    set::StreamSet,
    source::LogOpener,
};
