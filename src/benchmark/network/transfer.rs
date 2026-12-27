//! The transfer phases of a speed test: streams that move bytes, a connection that measures the loaded ping, and the
//! sampler that decides when a phase ends.
//!
//! Streams are threads with small stacks inside one scope, so all of them are joined before a phase returns. Every
//! socket call of a stream has a timeout, so a stop is seen within 100 ms. The sampler takes a sample every
//! `sample_every`, stops the phase when the speed is stable, the time or the data limit is reached, and reports the
//! figures to the caller. A download stream reads its object until the phase ends; when the object ends first, the
//! stream asks for it again on the same connection.

use super::{
    engine::Timing,
    http::{self, Connection, Payload},
    server::{Plan, refused},
    stats::{self, Selection},
    wire::{EndedBy, Sample, Transfer, TransferPhase},
};
use std::{
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    },
    thread::{self, Scope},
    time::{Duration, Instant},
};

/// The stack of a stream or ping thread. The work needs little stack, so the small size keeps the agent light.
const STACK_BYTES: usize = 512 * 1024;
/// The buffer one download stream reads into, overwritten by every read.
const READ_BUFFER_BYTES: usize = 64 * 1024;
/// The first upload request and the bounds of the adaptive request size. A small request still completes on a slow
/// line, and a large one keeps the wait for the answer a small part of the time on a fast line. The size costs no
/// memory, because a request repeats one block.
const UPLOAD_FIRST_BYTES: u64 = 128 * 1024;
const UPLOAD_MIN_BYTES: u64 = 64 * 1024;
const UPLOAD_MAX_BYTES: u64 = 16 * 1024 * 1024;
/// The time one upload request should take. The request size adapts towards it.
const UPLOAD_TARGET: Duration = Duration::from_millis(250);
/// The most bytes of an answer that are read and dropped.
const MAX_REPLY_BYTES: usize = 64 * 1024;
/// Streams at the start of a transfer phase, and the most a phase runs when the line is fast.
pub(crate) const FIRST_STREAMS: u32 = 4;
pub(crate) const MAX_STREAMS: u32 = 8;
/// The speed of the phase at the scaling point above which the streams are scaled up to [`MAX_STREAMS`].
const SCALE_MBPS_ABOVE: f64 = 50.0;

/// The state that a phase shares between its streams, its loaded ping and its sampler.
pub(crate) struct Shared<'a> {
    pub plan: &'a Plan,
    pub direction: TransferPhase,
    /// The most bytes this phase moves.
    pub limit: u64,
    pub timing: Timing,
    /// The block the upload sends, the same for every stream.
    pub block: &'a [u8],
    /// The run's own stop: a cancel, the time budget or a lost control channel.
    pub abort: http::Abort<'a>,
    /// The phase's stop, set by the sampler when the phase ends.
    stop: AtomicBool,
    /// Download: the bytes that arrived, never above the limit.
    counted: AtomicU64,
    /// The bytes that upload requests were sent for. All requests together never ask for more than the limit.
    reserved: AtomicU64,
    /// Upload: the completed requests and the ones on their way.
    uploads: Mutex<Uploads>,
    /// Round trips of the loaded ping.
    round_trips: Mutex<Vec<f64>>,
    active: AtomicU32,
    spawned: AtomicU32,
    error: Mutex<Option<String>>,
    started: Instant,
}

/// One completed upload request, relative to the start of the phase.
#[derive(Clone, Copy, Debug)]
struct Segment {
    start: Duration,
    end: Duration,
    bytes: u64,
}

impl Segment {
    /// The bytes of this request that count at `now`, spread evenly over the time it took.
    fn credited(&self, now: Duration) -> f64 {
        if now >= self.end {
            return self.bytes as f64;
        }
        if now <= self.start || self.end <= self.start {
            return 0.0;
        }
        let share = (now - self.start).as_secs_f64() / (self.end - self.start).as_secs_f64();
        self.bytes as f64 * share
    }
}

/// The upload requests of a phase.
#[derive(Debug, Default)]
struct Uploads {
    /// The completed requests, each spread over the time it took.
    segments: Vec<Segment>,
    /// The start of every request that has no answer yet. A request that was stopped stays here.
    open: Vec<Duration>,
}

impl Uploads {
    /// Moves a request from the open ones to the completed ones.
    fn complete(&mut self, segment: Segment) {
        if let Some(index) = self.open.iter().position(|start| *start == segment.start) {
            self.open.swap_remove(index);
        }
        self.segments.push(segment);
    }

    /// The bytes that count at `at`.
    fn credited(&self, at: Duration) -> f64 {
        self.segments
            .iter()
            .map(|segment| segment.credited(at))
            .sum()
    }

    /// The moment up to which the delivered bytes are known: the start of the oldest request without an answer.
    fn settled_until(&self) -> Duration {
        self.open.iter().min().copied().unwrap_or(Duration::MAX)
    }
}

/// Counts a stream while it lives. Dropping the last one of a phase that was not stopped records a lost connection,
/// and dropping any counts the stream out, also when it unwinds.
struct Presence<'s, 'a>(&'s Shared<'a>);

impl<'s, 'a> Presence<'s, 'a> {
    fn new(shared: &'s Shared<'a>) -> Self {
        shared.active.fetch_add(1, Ordering::SeqCst);
        Self(shared)
    }
}

impl Drop for Presence<'_, '_> {
    fn drop(&mut self) {
        let remaining = self.0.active.fetch_sub(1, Ordering::SeqCst) - 1;
        if remaining == 0 && !self.0.stop.load(Ordering::SeqCst) {
            self.0.fail("The connection was lost");
        }
    }
}

impl<'a> Shared<'a> {
    pub(crate) fn new(
        plan: &'a Plan,
        direction: TransferPhase,
        limit: u64,
        timing: Timing,
        block: &'a [u8],
        abort: http::Abort<'a>,
    ) -> Self {
        Self {
            plan,
            direction,
            limit,
            timing,
            block,
            abort,
            stop: AtomicBool::new(false),
            counted: AtomicU64::new(0),
            reserved: AtomicU64::new(0),
            uploads: Mutex::new(Uploads::default()),
            round_trips: Mutex::new(Vec::new()),
            active: AtomicU32::new(0),
            spawned: AtomicU32::new(0),
            error: Mutex::new(None),
            started: Instant::now(),
        }
    }

    /// Whether a stream must stop: the phase ended, or the run was asked to stop.
    fn halted(&self) -> bool {
        self.stop.load(Ordering::SeqCst) || (self.abort)()
    }

    /// Records the first failure of the phase and stops it. A connection that breaks after the phase ended is no failure.
    fn fail(&self, message: &str) {
        if self.stop.load(Ordering::SeqCst) {
            return;
        }
        if let Ok(mut error) = self.error.lock() {
            error.get_or_insert_with(|| message.to_owned());
        }
        self.stop.store(true, Ordering::SeqCst);
    }

    /// The failure recorded by the phase, if any.
    pub(crate) fn failure(&self) -> Option<String> {
        self.error.lock().ok().and_then(|error| error.clone())
    }

    /// Counts download bytes, never above the limit, so the figure stays exact however large the last read was.
    fn credit_download(&self, bytes: usize) {
        let limit = self.limit;
        let _ = self
            .counted
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |counted| {
                Some(counted + (bytes as u64).min(limit.saturating_sub(counted)))
            });
    }

    /// Reserves up to `wanted` bytes for one upload request. Zero means the limit is reserved already.
    fn reserve(&self, wanted: u64) -> u64 {
        let limit = self.limit;
        self.reserved
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |reserved| {
                Some(reserved + wanted.min(limit.saturating_sub(reserved)))
            })
            .map_or(0, |reserved| wanted.min(limit.saturating_sub(reserved)))
    }

    /// The bytes that count at `now` after the phase started: the download counter, or the upload segments.
    pub(crate) fn bytes_at(&self, now: Duration) -> u64 {
        match self.direction {
            TransferPhase::Download => self.counted.load(Ordering::Relaxed),
            TransferPhase::Upload => self
                .uploads
                .lock()
                .map_or(0, |uploads| uploads.credited(now).round() as u64),
        }
    }

    /// The samples of an upload at the `ticks` of the sampler. A request counts only when its answer arrives, and then
    /// over all the time it took, so the samples are worked out again at every tick, and those that a request on its
    /// way may still change are left out.
    fn upload_samples(&self, ticks: &[Duration]) -> Vec<Sample> {
        let Ok(uploads) = self.uploads.lock() else {
            return Vec::new();
        };
        let settled = uploads.settled_until();
        let mut previous = (Duration::ZERO, 0.0);
        ticks
            .iter()
            .take_while(|at| **at <= settled)
            .map(|&at| {
                let credited = uploads.credited(at);
                let bytes = (credited - previous.1).max(0.0).round() as u64;
                let sample = self.sample(bytes, previous.0, at);
                previous = (at, credited);
                sample
            })
            .collect()
    }

    /// The speed of `bytes` that moved between two ticks.
    fn sample(&self, bytes: u64, from: Duration, at: Duration) -> Sample {
        Sample {
            phase: self.direction,
            at_ms: at.as_millis() as u64,
            mbps: stats::mbps(bytes, at.saturating_sub(from).as_secs_f64()),
            warmup: at < self.timing.warmup,
        }
    }

    pub(crate) fn streams(&self) -> u32 {
        self.active.load(Ordering::SeqCst)
    }

    pub(crate) fn spawned(&self) -> u32 {
        self.spawned.load(Ordering::SeqCst)
    }

    pub(crate) fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }

    pub(crate) fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    pub(crate) fn round_trips(&self) -> Vec<f64> {
        self.round_trips
            .lock()
            .map(|values| values.clone())
            .unwrap_or_default()
    }

    /// Opens a connection for a stream, or records why it could not.
    fn connect(&self) -> Option<Connection> {
        match self.plan.connect(&|| self.halted()) {
            Ok(connection) => Some(connection),
            Err(http::Error::Aborted) => None,
            Err(error) => {
                self.fail(&format!("The connection was lost: {error}"));
                None
            }
        }
    }

    /// Starts one stream of the phase inside `scope`.
    pub(crate) fn spawn_stream<'scope, 'env>(
        &'scope self,
        scope: &'scope Scope<'scope, 'env>,
    ) -> bool
    where
        'a: 'scope,
    {
        self.spawned.fetch_add(1, Ordering::SeqCst);
        let spawned = thread::Builder::new()
            .stack_size(STACK_BYTES)
            .spawn_scoped(scope, move || self.stream());
        match spawned {
            Ok(_) => true,
            Err(_) => {
                self.fail("A stream of the speed test could not be started");
                false
            }
        }
    }

    fn stream(&self) {
        let _presence = Presence::new(self);
        match self.direction {
            TransferPhase::Download => self.download_stream(),
            TransferPhase::Upload => self.upload_stream(),
        }
    }

    fn download_stream(&self) {
        let Some(mut connection) = self.connect() else {
            return;
        };
        let mut buffer = vec![0_u8; READ_BUFFER_BYTES];
        let path = self.plan.download_path();
        while !self.halted() {
            let head = match connection.request("GET", path, &[], Payload::Empty, &|| self.halted())
            {
                Ok(head) => head,
                Err(http::Error::Aborted) => return,
                Err(error) => return self.fail(&format!("The connection was lost: {error}")),
            };
            if !(200..300).contains(&head.status) {
                return self.fail(&refused(&head));
            }
            loop {
                match connection.read_body(&mut buffer, &|| self.halted()) {
                    Ok(0) => break,
                    Ok(read) => self.credit_download(read),
                    Err(http::Error::Aborted) => return,
                    Err(error) => return self.fail(&format!("The connection was lost: {error}")),
                }
                if self.halted() {
                    return;
                }
                if self.counted.load(Ordering::Relaxed) >= self.limit {
                    // Closing the connection here ends the traffic at the limit, not at the next sample. The stream
                    // stays until the sampler ends the phase, so it does not look like a lost connection.
                    drop(connection);
                    return self.wait_for_the_end();
                }
            }
            // The object ended before the phase did: the same connection asks for it again, or a new one if the
            // server closed it.
            if !connection.reusable() {
                match self.connect() {
                    Some(next) => connection = next,
                    None => return,
                }
            }
        }
    }

    /// Keeps a stream that has nothing left to do until the sampler ends the phase, so it does not look like a lost
    /// connection.
    fn wait_for_the_end(&self) {
        while !self.halted() {
            sleep_while_running(self.timing.sample_every, &|| self.halted());
        }
    }

    fn upload_stream(&self) {
        let Some(mut connection) = self.connect() else {
            return;
        };
        let path = self.plan.upload_path();
        let mut size = UPLOAD_FIRST_BYTES;
        while !self.halted() {
            let bytes = self.reserve(size);
            if bytes == 0 {
                // The limit is reserved, but requests of the other streams may still be in flight. Wait for the
                // sampler to end the phase instead of leaving, so the last stream does not look like a lost connection.
                sleep_while_running(self.timing.sample_every, &|| self.halted());
                continue;
            }
            let started = self.elapsed();
            if let Ok(mut uploads) = self.uploads.lock() {
                uploads.open.push(started);
            }
            let head = match connection.request(
                "POST",
                path,
                &[],
                Payload::Repeat {
                    block: self.block,
                    len: bytes,
                },
                &|| self.halted(),
            ) {
                Ok(head) => head,
                Err(http::Error::Aborted) => return,
                Err(error) => return self.fail(&format!("The connection was lost: {error}")),
            };
            if !(200..300).contains(&head.status) {
                return self.fail(&refused(&head));
            }
            match connection.drain(MAX_REPLY_BYTES, &|| self.halted()) {
                Ok(_) => {}
                Err(_) if self.halted() => return,
                Err(error) => return self.fail(&format!("The connection was lost: {error}")),
            }
            let ended = self.elapsed();
            if let Ok(mut uploads) = self.uploads.lock() {
                uploads.complete(Segment {
                    start: started,
                    end: ended,
                    bytes,
                });
            }
            size = next_upload_size(size, ended.saturating_sub(started));
            if !connection.reusable() {
                match self.connect() {
                    Some(next) => connection = next,
                    None => return,
                }
            }
        }
    }

    /// The loaded ping: one connection that measures a round trip at a fixed interval until the phase stops.
    pub(crate) fn loaded_ping(&self) {
        let Some(mut connection) = self.connect() else {
            return;
        };
        let path = self.plan.ping_path();
        while !self.halted() {
            let started = Instant::now();
            let Ok(head) = connection.request("GET", path, &[], Payload::Empty, &|| self.halted())
            else {
                return;
            };
            if !(200..300).contains(&head.status)
                || connection
                    .drain(MAX_REPLY_BYTES, &|| self.halted())
                    .is_err()
            {
                return;
            }
            let round_trip = started.elapsed().as_secs_f64() * 1000.0;
            if let Ok(mut values) = self.round_trips.lock() {
                values.push(round_trip);
            }
            sleep_while_running(self.timing.loaded_ping_every, &|| self.halted());
            if !connection.reusable() {
                match self.connect() {
                    Some(next) => connection = next,
                    None => return,
                }
            }
        }
    }
}

/// The size of the next upload request: the one that takes about [`UPLOAD_TARGET`], within the bounds.
fn next_upload_size(size: u64, took: Duration) -> u64 {
    let millis = took.as_millis().max(1) as u64;
    let target = UPLOAD_TARGET.as_millis() as u64;
    (size.saturating_mul(target) / millis).clamp(UPLOAD_MIN_BYTES, UPLOAD_MAX_BYTES)
}

/// Sleeps for `duration`, but wakes early when `halted` says so, so a stop waits at most one short slice.
pub(crate) fn sleep_while_running(duration: Duration, halted: &dyn Fn() -> bool) {
    let slice = Duration::from_millis(10);
    let end = Instant::now() + duration;
    while !halted() {
        let now = Instant::now();
        if now >= end {
            return;
        }
        thread::sleep((end - now).min(slice));
    }
}

/// What a finished transfer phase reports.
pub(crate) struct PhaseResult {
    pub transfer: Transfer,
    pub samples: Vec<Sample>,
    pub loaded_ping_ms: Option<f64>,
}

/// The state of a phase at one sample, for the live record.
pub(crate) struct Progress<'a> {
    /// The speed of the last sample. An upload has none until its first request was answered.
    pub mbps: Option<f64>,
    pub bytes: u64,
    pub streams: u32,
    pub warmup: bool,
    pub samples: &'a [Sample],
    pub loaded_ping_ms: Option<f64>,
}

/// Why a phase did not finish.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Interrupted {
    /// The run was asked to stop, or its budget or its channel ended.
    Stopped,
    /// The phase could not produce a result.
    Failed(String),
}

/// Measures one transfer phase: starts its streams and the loaded ping, samples the speed every `sample_every`,
/// and returns the result when the phase ends by stability, time or data.
pub(crate) fn measure(
    shared: &Shared<'_>,
    progress: &mut dyn FnMut(&Progress<'_>),
) -> Result<PhaseResult, Interrupted> {
    let timing = shared.timing;
    let mut samples: Vec<Sample> = Vec::new();
    let mut ticks: Vec<Duration> = Vec::new();
    let mut ended: Option<EndedBy> = None;
    let mut scaled = false;
    let mut next_stable_check = timing.stable_from;
    let mut bytes = 0;
    thread::scope(|scope| {
        for _ in 0..FIRST_STREAMS {
            shared.spawn_stream(scope);
        }
        let _ = thread::Builder::new()
            .stack_size(STACK_BYTES)
            .spawn_scoped(scope, || shared.loaded_ping());
        loop {
            sleep_while_running(timing.sample_every, &|| shared.halted());
            if shared.halted() && ended.is_none() {
                break;
            }
            let at = shared.elapsed();
            let before = bytes;
            bytes = shared.bytes_at(at);
            let previous = ticks.last().copied().unwrap_or_default();
            ticks.push(at);
            match shared.direction {
                TransferPhase::Download => {
                    samples.push(shared.sample(bytes.saturating_sub(before), previous, at));
                }
                TransferPhase::Upload => samples = shared.upload_samples(&ticks),
            }
            if !scaled && at >= timing.scale_at {
                scaled = true;
                let average = stats::mbps(bytes, at.as_secs_f64());
                if average > SCALE_MBPS_ABOVE && shared.spawned() < MAX_STREAMS {
                    for _ in 0..(MAX_STREAMS - FIRST_STREAMS) {
                        shared.spawn_stream(scope);
                    }
                }
            }
            if ended.is_none() && at >= next_stable_check {
                next_stable_check += timing.stable_every;
                if stats::is_stable(&speeds(&samples)) {
                    ended = Some(EndedBy::Stable);
                }
            }
            if ended.is_none() && bytes >= shared.limit {
                ended = Some(EndedBy::Bytes);
            }
            if ended.is_none() && at >= timing.phase {
                ended = Some(EndedBy::Time);
            }
            let loaded = stats::median(&shared.round_trips());
            progress(&Progress {
                mbps: samples.last().map(|sample| sample.mbps),
                bytes,
                streams: shared.streams(),
                warmup: at < timing.warmup,
                samples: &samples,
                loaded_ping_ms: loaded,
            });
            if ended.is_some() {
                break;
            }
        }
        shared.stop();
    });
    // A failure of a stream is reported before a stop, because a failure is also what stops the phase.
    if let Some(message) = shared.failure() {
        return Err(Interrupted::Failed(message));
    }
    let Some(ended) = ended else {
        return Err(Interrupted::Stopped);
    };
    let elapsed = shared.elapsed();
    if shared.direction == TransferPhase::Upload {
        // Requests that were answered while the phase ended make the last samples known.
        samples = shared.upload_samples(&ticks);
        bytes = shared.bytes_at(Duration::MAX);
    }
    finish(shared, samples, ended, bytes, elapsed)
}

/// The speeds of `samples`, in their order.
fn speeds(samples: &[Sample]) -> Vec<f64> {
    samples.iter().map(|sample| sample.mbps).collect()
}

/// The result of a phase from its samples: the trimmed mean after the warm-up, unless too few samples remain.
fn finish(
    shared: &Shared<'_>,
    samples: Vec<Sample>,
    ended: EndedBy,
    bytes: u64,
    elapsed: Duration,
) -> Result<PhaseResult, Interrupted> {
    let warmup = samples.iter().take_while(|sample| sample.warmup).count();
    let Some(Selection {
        mbps,
        low_confidence,
    }) = stats::select(&speeds(&samples), warmup)
    else {
        return Err(Interrupted::Failed(String::from(
            "The connection moved too little data to measure its speed",
        )));
    };
    Ok(PhaseResult {
        transfer: Transfer {
            mbps,
            bytes,
            duration_ms: elapsed.as_millis() as u64,
            streams: shared.spawned(),
            ended_by: ended,
            low_confidence: low_confidence.then_some(true),
        },
        samples,
        loaded_ping_ms: stats::median(&shared.round_trips()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upload_requests_adapt_towards_a_quarter_second_within_bounds() {
        // A fast request grows the next one, a slow request shrinks it, and both stay within 64 KiB to 16 MiB.
        assert_eq!(
            next_upload_size(UPLOAD_FIRST_BYTES, Duration::from_millis(125)),
            2 * UPLOAD_FIRST_BYTES
        );
        assert_eq!(
            next_upload_size(UPLOAD_FIRST_BYTES, Duration::from_secs(5)),
            UPLOAD_MIN_BYTES
        );
        assert_eq!(
            next_upload_size(UPLOAD_MAX_BYTES, Duration::from_millis(1)),
            UPLOAD_MAX_BYTES
        );
        assert_eq!(
            next_upload_size(UPLOAD_FIRST_BYTES, Duration::ZERO),
            UPLOAD_MAX_BYTES
        );
    }

    #[test]
    fn a_request_is_credited_evenly_over_its_duration() {
        let segment = Segment {
            start: Duration::from_millis(100),
            end: Duration::from_millis(300),
            bytes: 200,
        };
        assert_eq!(segment.credited(Duration::from_millis(50)), 0.0);
        assert!((segment.credited(Duration::from_millis(200)) - 100.0).abs() < 1e-9);
        assert_eq!(segment.credited(Duration::from_millis(400)), 200.0);
    }

    #[test]
    fn only_the_time_before_the_oldest_open_request_is_settled() {
        let at = Duration::from_millis;
        let mut uploads = Uploads::default();
        assert_eq!(uploads.settled_until(), Duration::MAX);
        uploads.open.extend([at(0), at(10), at(200)]);
        uploads.complete(Segment {
            start: at(0),
            end: at(200),
            bytes: 200,
        });
        assert_eq!(uploads.settled_until(), at(10));
        uploads.complete(Segment {
            start: at(10),
            end: at(110),
            bytes: 100,
        });
        assert_eq!(uploads.settled_until(), at(200));
        assert!((uploads.credited(at(110)) - 210.0).abs() < 1e-9);
    }

    #[test]
    fn sleeping_stops_as_soon_as_the_run_is_halted() {
        let started = Instant::now();
        sleep_while_running(Duration::from_secs(5), &|| true);
        assert!(started.elapsed() < Duration::from_millis(200));
    }

    #[test]
    fn the_streams_start_at_four_and_scale_to_eight() {
        assert_eq!(FIRST_STREAMS, 4);
        assert_eq!(MAX_STREAMS, 8);
    }
}
