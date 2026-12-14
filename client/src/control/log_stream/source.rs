//! The two seams of a log stream: where lines come from and how a source is opened.
//!
//! The stream machinery only knows [`LogSource`] and [`LogOpener`]. The real implementation reads
//! `docker logs --follow` ([`super::DockerLogs`]), tests plug in scripted sources.

use super::super::wire::{LogChannel, StreamEnd};
use time::OffsetDateTime;

/// One line a source produced, before it is shaped into a protocol record.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RawLine {
    /// The container, pod or process the line belongs to.
    pub(crate) source: String,
    /// The pipe the line was read from.
    pub(crate) channel: LogChannel,
    /// The time the runtime logged the line.
    pub(crate) timestamp: OffsetDateTime,
    /// The line without its newline.
    pub(crate) text: String,
}

/// Lines a source had to skip itself because nobody read them fast enough.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Skipped {
    /// The source that lost the lines.
    pub(crate) source: String,
    /// How many lines were lost.
    pub(crate) count: u64,
}

/// Whether a source can still produce lines.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SourceState {
    /// More lines may follow.
    Running,
    /// The source ended normally after all its lines were handed out.
    Finished,
    /// Reading failed. The text is safe to send to the server.
    Failed(String),
}

/// What one call of [`LogSource::pull`] returned.
#[derive(Debug)]
pub(crate) struct Pulled {
    /// The lines in the order they were read.
    pub(crate) lines: Vec<RawLine>,
    /// The lines lost since the previous call.
    pub(crate) skipped: Vec<Skipped>,
    /// Whether the source goes on after these lines.
    pub(crate) state: SourceState,
}

/// A running read of one workload. Dropping it stops the read.
pub(crate) trait LogSource: Send {
    /// Hands out at most `limit` buffered lines without blocking.
    fn pull(&mut self, limit: usize) -> Pulled;
}

/// What a stream asks a [`LogOpener`] for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct OpenRequest {
    /// The id of the stream, also the id used for the local authorization.
    pub(crate) stream_id: String,
    /// The inventory target of the workload.
    pub(crate) target: String,
    /// How many history lines to start with.
    pub(crate) tail: u32,
}

/// Why a source could not be opened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum OpenFailure {
    /// The local policy denies reading the logs.
    Denied(String),
    /// The target is not part of the inventory or vanished.
    SourceGone(String),
    /// This engine or this kind of target cannot be streamed.
    Unsupported(String),
    /// Opening failed for another reason.
    Failed(String),
}

impl OpenFailure {
    /// The reason and the message of the `logEnd` that reports the failure.
    pub(crate) fn into_end(self) -> (StreamEnd, String) {
        match self {
            Self::Denied(message) => (StreamEnd::Denied, message),
            Self::SourceGone(message) => (StreamEnd::SourceGone, message),
            Self::Unsupported(message) => (StreamEnd::Unsupported, message),
            Self::Failed(message) => (StreamEnd::Error, message),
        }
    }
}

/// Opens log sources after authorizing them, and checks the authorization again later.
pub(crate) trait LogOpener: Send + Sync {
    /// Authorizes the request against the local policy and the inventory, then starts reading.
    /// This may block for the time a few engine commands take, so it never runs on the session
    /// thread.
    fn open(&self, request: &OpenRequest) -> Result<Box<dyn LogSource>, OpenFailure>;

    /// Whether the local policy still allows reading the logs of `target`.
    fn permitted(&self, target: &str) -> bool;
}
