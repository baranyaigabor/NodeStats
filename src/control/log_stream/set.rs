//! The log streams of one connection.

use super::{
    super::{
        send_budget::SendBudget,
        server_clock::ServerClock,
        wire::{AgentMessage, LogSubscribe, StreamEnd, StreamLimits, encode, is_uuid},
    },
    source::{LogOpener, OpenFailure, OpenRequest},
    stream::{MAX_END_MESSAGE_CHARS, Opened, Stream},
};
use std::{
    collections::VecDeque,
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

/// The most streams one connection serves. The server allows two per node.
pub(crate) const MAX_STREAMS: usize = 4;
/// The longest a stream may stay open, whatever the server asks for.
pub(crate) const MAX_WINDOW: Duration = Duration::from_secs(900);
/// The most history lines a stream starts with.
pub(crate) const MAX_TAIL: u32 = 200;

/// The most sources that may be opening at once. A cancelled open still counts until its thread ends, so asking and
/// cancelling in a loop cannot pile up threads.
const MAX_OPENING: usize = 2 * MAX_STREAMS;
const MAX_OUTBOX: usize = 16;
/// The most events that wait to be taken.
const MAX_EVENTS: usize = 4 * MAX_STREAMS;
const LONGEST_TARGET: usize = 200;
const OPEN_THREAD: &str = "nodestats-log-open";

/// What happened to a stream with a confirming reader, beside the frames.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum StreamEvent {
    /// Its source opened, so lines may follow.
    Opened,
    /// Its window ran out.
    Expired,
}

/// A stream of a reader on this computer, which has no server clock and confirms what it read.
pub(super) struct LocalSubscribe {
    pub(super) stream_id: String,
    pub(super) target: String,
    pub(super) tail: u32,
    pub(super) window: Duration,
    pub(super) limits: StreamLimits,
    /// How many chunks may be unconfirmed.
    pub(super) chunk_window: u32,
}

/// The streams of a connection and the refusals that still have to be sent.
///
/// The set belongs to the session thread. It never blocks: sources are opened on helper threads and
/// read without waiting, and everything it wants to send is returned by [`StreamSet::collect`].
pub(crate) struct StreamSet {
    opener: Option<Arc<dyn LogOpener>>,
    streams: Vec<Stream>,
    outbox: VecDeque<String>,
    events: Vec<(String, StreamEvent)>,
    opening: Arc<AtomicUsize>,
}

impl StreamSet {
    /// A set that opens sources with `opener`. Without one every request ends as unsupported.
    pub(crate) fn new(opener: Option<Arc<dyn LogOpener>>) -> Self {
        Self {
            opener,
            streams: Vec::new(),
            outbox: VecDeque::new(),
            events: Vec::new(),
            opening: Arc::default(),
        }
    }

    /// Whether there is nothing to advance and nothing to send.
    pub(super) fn is_idle(&self) -> bool {
        self.streams.is_empty() && self.outbox.is_empty()
    }

    /// How many streams are open or opening.
    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.streams.len()
    }

    /// Starts the stream a `logSubscribe` asks for, or queues the `logEnd` that refuses it.
    ///
    /// A malformed or already known stream id is ignored, so a repeated message is harmless.
    pub(crate) fn subscribe(&mut self, request: LogSubscribe, clock: &ServerClock, now: Instant) {
        let Some(opener) = self.admit(&request.stream_id, &request.target) else {
            return;
        };
        if clock.is_expired(request.expires_at, now) {
            return;
        }
        let remaining = (request.expires_at - clock.estimate(now))
            .try_into()
            .unwrap_or(Duration::ZERO)
            .min(MAX_WINDOW);
        let open = OpenRequest {
            stream_id: request.stream_id,
            target: request.target,
            tail: request.tail.min(MAX_TAIL),
        };
        if let Some(stream) = self.start(opener, open, now + remaining, request.limits, now) {
            self.streams.push(stream);
        }
    }

    /// Starts a stream for a reader on this computer. It follows the same rules as
    /// [`StreamSet::subscribe`].
    pub(super) fn subscribe_local(&mut self, request: LocalSubscribe, now: Instant) {
        let Some(opener) = self.admit(&request.stream_id, &request.target) else {
            return;
        };
        let deadline = now + request.window.min(MAX_WINDOW);
        let open = OpenRequest {
            stream_id: request.stream_id,
            target: request.target,
            tail: request.tail.min(MAX_TAIL),
        };
        if let Some(stream) = self.start(opener, open, deadline, request.limits, now) {
            self.streams.push(stream.with_window(request.chunk_window));
        }
    }

    /// The reader of a stream has taken one of its chunks.
    pub(super) fn confirm(&mut self, stream_id: &str) {
        if let Some(stream) = self.streams.iter_mut().find(|s| s.id() == stream_id) {
            stream.confirm();
        }
    }

    /// The events since the last call. Only streams with a confirming reader have any.
    pub(super) fn take_events(&mut self) -> Vec<(String, StreamEvent)> {
        std::mem::take(&mut self.events)
    }

    /// The opener for a new stream, or `None` after the request was ignored or refused.
    fn admit(&mut self, stream_id: &str, target: &str) -> Option<Arc<dyn LogOpener>> {
        if !is_uuid(stream_id) || self.streams.iter().any(|s| s.id() == stream_id) {
            return None;
        }
        let Some(opener) = self.opener.clone() else {
            self.refuse(
                stream_id,
                StreamEnd::Unsupported,
                "This agent cannot stream logs",
            );
            return None;
        };
        if target.len() > LONGEST_TARGET || !target.starts_with("workload.") {
            self.refuse(
                stream_id,
                StreamEnd::Error,
                "The stream target is malformed",
            );
            return None;
        }
        if self.streams.len() >= MAX_STREAMS || self.opening.load(Ordering::Acquire) >= MAX_OPENING
        {
            self.refuse(
                stream_id,
                StreamEnd::Error,
                "Too many log streams are open on this agent",
            );
            return None;
        }
        Some(opener)
    }

    fn start(
        &mut self,
        opener: Arc<dyn LogOpener>,
        open: OpenRequest,
        deadline: Instant,
        limits: StreamLimits,
        now: Instant,
    ) -> Option<Stream> {
        let id = open.stream_id.clone();
        let target = open.target.clone();
        let Some(opened) = spawn_open(opener, open, &self.opening) else {
            self.refuse(&id, StreamEnd::Error, "The log source could not be opened");
            return None;
        };
        Some(Stream::opening(id, target, deadline, limits, opened, now))
    }

    /// Stops the stream the server ended, if it is still open.
    pub(crate) fn cancel(&mut self, stream_id: &str) {
        self.streams.retain(|stream| stream.id() != stream_id);
    }

    /// Advances every stream to `now` and returns the frames that are due, refusals first.
    ///
    /// Chunks are only produced while `budget` has room, so the connection stays below the
    /// inbound rate limit of the server.
    pub(crate) fn collect(&mut self, now: Instant, budget: &mut SendBudget) -> Vec<String> {
        let mut frames: Vec<String> = Vec::new();
        while let Some(frame) = self.outbox.pop_front() {
            budget.take(now);
            frames.push(frame);
        }
        let Some(opener) = self.opener.clone() else {
            return frames;
        };
        let events = &mut self.events;
        self.streams.retain_mut(|stream| {
            let output = stream.step(now, &*opener, budget);
            if stream.is_windowed() && events.len() < MAX_EVENTS {
                if output.opened {
                    events.push((stream.id().to_owned(), StreamEvent::Opened));
                }
                if output.expired {
                    events.push((stream.id().to_owned(), StreamEvent::Expired));
                }
            }
            frames.extend(output.frames);
            !output.finished
        });
        frames
    }

    fn refuse(&mut self, stream_id: &str, reason: StreamEnd, message: &str) {
        if self.outbox.len() >= MAX_OUTBOX {
            return;
        }
        let end = AgentMessage::LogEnd {
            stream_id: stream_id.to_owned(),
            reason,
            message: Some(message.chars().take(MAX_END_MESSAGE_CHARS).collect()),
        };
        if let Ok(frame) = encode(&end) {
            self.outbox.push_back(frame);
        }
    }
}

/// Counts one open for as long as its thread runs.
struct Opening(Arc<AtomicUsize>);

impl Opening {
    fn start(count: &Arc<AtomicUsize>) -> Self {
        count.fetch_add(1, Ordering::AcqRel);
        Self(Arc::clone(count))
    }
}

impl Drop for Opening {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn spawn_open(
    opener: Arc<dyn LogOpener>,
    request: OpenRequest,
    count: &Arc<AtomicUsize>,
) -> Option<mpsc::Receiver<Opened>> {
    let (sender, receiver) = mpsc::channel();
    let opening = Opening::start(count);
    thread::Builder::new()
        .name(String::from(OPEN_THREAD))
        .spawn(move || {
            let _opening = opening;
            let opened =
                catch_unwind(AssertUnwindSafe(|| opener.open(&request))).unwrap_or_else(|_| {
                    Err(OpenFailure::Failed(String::from(
                        "Opening the log source failed",
                    )))
                });
            let _ = sender.send(opened);
        })
        .ok()?;
    Some(receiver)
}

#[cfg(test)]
mod tests {
    use super::{
        super::{fakes::FakeLogs, source::SourceState},
        *,
    };
    use serde_json::Value;
    use time::OffsetDateTime;

    const TARGET: &str = "workload.docker.0123456789ab";

    fn stream_id(number: usize) -> String {
        format!("00000000-0000-4000-8000-{number:012}")
    }

    fn clock() -> ServerClock {
        ServerClock::new(OffsetDateTime::now_utc(), Instant::now())
    }

    fn request(number: usize, target: &str, seconds: i64) -> LogSubscribe {
        LogSubscribe {
            stream_id: stream_id(number),
            target: target.into(),
            tail: 50,
            expires_at: OffsetDateTime::now_utc() + time::Duration::seconds(seconds),
            limits: StreamLimits {
                max_lines_per_second: 300,
                max_bytes_per_second: 131_072,
                max_chunk_records: 200,
                max_line_chars: 4096,
            },
        }
    }

    fn set(logs: &Arc<FakeLogs>) -> StreamSet {
        StreamSet::new(Some(Arc::clone(logs) as Arc<dyn LogOpener>))
    }

    fn budget() -> SendBudget {
        SendBudget::new(1_000, 1_000, Instant::now())
    }

    fn frames(set: &mut StreamSet, budget: &mut SendBudget) -> Vec<Value> {
        set.collect(Instant::now(), budget)
            .iter()
            .map(|frame| serde_json::from_str(frame).unwrap())
            .collect()
    }

    fn collect_until(
        set: &mut StreamSet,
        budget: &mut SendBudget,
        wanted: impl Fn(&[Value]) -> bool,
    ) -> Vec<Value> {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut seen = Vec::new();
        while !wanted(&seen) {
            assert!(Instant::now() < deadline, "no matching frames in {seen:?}");
            seen.extend(frames(set, budget));
            std::thread::sleep(Duration::from_millis(10));
        }
        seen
    }

    fn ends(seen: &[Value]) -> bool {
        seen.iter().any(|frame| frame["type"] == "logEnd")
    }

    #[test]
    fn asking_and_cancelling_in_a_loop_cannot_pile_up_opens() {
        let logs = FakeLogs::new();
        logs.slow_open(Duration::from_millis(300));
        let mut set = set(&logs);
        let mut budget = budget();
        let mut seen = Vec::new();
        for number in 0..100 {
            set.subscribe(request(number, TARGET, 300), &clock(), Instant::now());
            set.cancel(&stream_id(number));
            seen.extend(frames(&mut set, &mut budget));
        }
        assert_eq!(set.opening.load(Ordering::Acquire), MAX_OPENING);
        assert_eq!(seen.len(), 100 - MAX_OPENING);
        assert!(seen.iter().all(|frame| frame["reason"] == "error"));

        // The slots come back once the abandoned opens are through.
        let deadline = Instant::now() + Duration::from_secs(5);
        while set.opening.load(Ordering::Acquire) > 0 {
            assert!(Instant::now() < deadline, "an open never ended");
            std::thread::sleep(Duration::from_millis(10));
        }
        set.subscribe(request(200, TARGET, 300), &clock(), Instant::now());
        assert_eq!(set.len(), 1);
    }

    #[test]
    fn a_subscription_opens_the_target_with_the_capped_history() {
        let logs = FakeLogs::new();
        logs.line(TARGET, "web", "hello");
        let mut set = set(&logs);
        let mut asking = request(1, TARGET, 300);
        asking.tail = 5_000;
        set.subscribe(asking, &clock(), Instant::now());
        let mut budget = budget();
        let seen = collect_until(&mut set, &mut budget, |seen| !seen.is_empty());
        assert_eq!(seen[0]["type"], "logChunk");
        assert_eq!(seen[0]["records"][0]["text"], "hello");
        let opens = logs.opens();
        assert_eq!(opens.len(), 1);
        assert_eq!(opens[0].target, TARGET);
        assert_eq!(opens[0].stream_id, stream_id(1));
        assert_eq!(opens[0].tail, MAX_TAIL);
    }

    #[test]
    fn collecting_never_waits_for_a_slow_open() {
        let logs = FakeLogs::new();
        logs.slow_open(Duration::from_millis(400));
        logs.line(TARGET, "web", "after the wait");
        let mut set = set(&logs);
        set.subscribe(request(1, TARGET, 300), &clock(), Instant::now());
        let started = Instant::now();
        assert!(frames(&mut set, &mut budget()).is_empty());
        assert!(started.elapsed() < Duration::from_millis(200));
        let seen = collect_until(&mut set, &mut budget(), |seen| !seen.is_empty());
        assert_eq!(seen[0]["records"][0]["text"], "after the wait");
    }

    #[test]
    fn a_repeated_or_malformed_stream_id_changes_nothing() {
        let logs = FakeLogs::new();
        let mut set = set(&logs);
        set.subscribe(request(1, TARGET, 300), &clock(), Instant::now());
        set.subscribe(request(1, TARGET, 300), &clock(), Instant::now());
        let mut broken = request(2, TARGET, 300);
        broken.stream_id = String::from("not-a-uuid");
        set.subscribe(broken, &clock(), Instant::now());
        assert_eq!(set.len(), 1);
        assert!(frames(&mut set, &mut budget()).is_empty());
    }

    #[test]
    fn a_target_that_is_not_a_workload_is_refused_with_a_log_end() {
        let logs = FakeLogs::new();
        let mut set = set(&logs);
        set.subscribe(request(1, "/etc/passwd", 300), &clock(), Instant::now());
        set.subscribe(
            request(2, &format!("workload.{}", "a".repeat(500)), 300),
            &clock(),
            Instant::now(),
        );
        let seen = frames(&mut set, &mut budget());
        assert_eq!(seen.len(), 2);
        assert!(seen.iter().all(|frame| frame["reason"] == "error"));
        assert_eq!(set.len(), 0);
        assert!(logs.opens().is_empty());
    }

    #[test]
    fn more_streams_than_the_agent_serves_are_refused() {
        let logs = FakeLogs::new();
        let mut set = set(&logs);
        for number in 0..MAX_STREAMS {
            set.subscribe(request(number, TARGET, 300), &clock(), Instant::now());
        }
        set.subscribe(request(99, TARGET, 300), &clock(), Instant::now());
        let seen = frames(&mut set, &mut budget());
        let refusal = seen
            .iter()
            .find(|frame| frame["type"] == "logEnd")
            .expect("a refusal");
        assert_eq!(refusal["streamId"], stream_id(99));
        assert_eq!(refusal["reason"], "error");
        assert_eq!(set.len(), MAX_STREAMS);
    }

    #[test]
    fn an_agent_without_an_opener_answers_unsupported() {
        let mut set = StreamSet::new(None);
        set.subscribe(request(1, TARGET, 300), &clock(), Instant::now());
        let seen = frames(&mut set, &mut budget());
        assert_eq!(seen[0]["reason"], "unsupported");
        assert_eq!(seen[0]["streamId"], stream_id(1));
    }

    #[test]
    fn a_request_that_is_already_expired_is_ignored() {
        let logs = FakeLogs::new();
        let mut set = set(&logs);
        set.subscribe(request(1, TARGET, -5), &clock(), Instant::now());
        assert_eq!(set.len(), 0);
        assert!(frames(&mut set, &mut budget()).is_empty());
    }

    #[test]
    fn the_server_can_cancel_a_stream_and_its_source_is_dropped() {
        let logs = FakeLogs::new();
        logs.line(TARGET, "web", "running");
        let mut set = set(&logs);
        set.subscribe(request(1, TARGET, 300), &clock(), Instant::now());
        let mut budget = budget();
        collect_until(&mut set, &mut budget, |seen| !seen.is_empty());
        assert_eq!(logs.closed(), 0);
        set.cancel(&stream_id(1));
        assert_eq!(set.len(), 0);
        assert_eq!(logs.closed(), 1);
        assert!(frames(&mut set, &mut budget).is_empty());
    }

    #[test]
    fn a_stream_cancelled_while_it_opens_never_leaks_its_source() {
        let logs = FakeLogs::new();
        logs.slow_open(Duration::from_millis(150));
        let mut set = set(&logs);
        set.subscribe(request(1, TARGET, 300), &clock(), Instant::now());
        set.cancel(&stream_id(1));
        let deadline = Instant::now() + Duration::from_secs(5);
        while logs.closed() == 0 {
            assert!(Instant::now() < deadline, "the source was never dropped");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(set.len(), 0);
    }

    #[test]
    fn streams_are_independent_and_end_one_by_one() {
        let logs = FakeLogs::new();
        let other = "workload.docker.ba9876543210";
        logs.line(TARGET, "web", "from the first");
        logs.line(other, "db", "from the second");
        logs.end(TARGET, SourceState::Finished);
        let mut set = set(&logs);
        set.subscribe(request(1, TARGET, 300), &clock(), Instant::now());
        set.subscribe(request(2, other, 300), &clock(), Instant::now());
        let mut budget = budget();
        let seen = collect_until(&mut set, &mut budget, |seen| {
            ends(seen)
                && seen
                    .iter()
                    .filter(|frame| frame["type"] == "logChunk")
                    .count()
                    >= 2
        });
        let finished = seen.iter().find(|frame| frame["type"] == "logEnd").unwrap();
        assert_eq!(finished["streamId"], stream_id(1));
        assert_eq!(finished["reason"], "finished");
        assert_eq!(set.len(), 1);
    }

    #[test]
    fn a_failed_open_is_reported_with_its_reason() {
        let logs = FakeLogs::new();
        logs.refuse(crate::control::log_stream::source::OpenFailure::Denied(
            "no".into(),
        ));
        let mut set = set(&logs);
        set.subscribe(request(1, TARGET, 300), &clock(), Instant::now());
        let seen = collect_until(&mut set, &mut budget(), ends);
        assert_eq!(seen[0]["reason"], "denied");
        assert_eq!(set.len(), 0);
    }
}
