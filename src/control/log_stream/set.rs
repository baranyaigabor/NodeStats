//! The log streams of one connection.

use super::{
    super::{
        send_budget::SendBudget,
        server_clock::ServerClock,
        wire::{AgentMessage, LogSubscribe, StreamEnd, encode, is_uuid},
    },
    source::{LogOpener, OpenFailure, OpenRequest},
    stream::{MAX_END_MESSAGE_CHARS, Opened, Stream},
};
use std::{
    collections::VecDeque,
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{Arc, mpsc},
    thread,
    time::{Duration, Instant},
};

/// The most streams one connection serves. The server allows two per node.
pub(crate) const MAX_STREAMS: usize = 4;
/// The longest a stream may stay open, whatever the server asks for.
pub(crate) const MAX_WINDOW: Duration = Duration::from_secs(900);
/// The most history lines a stream starts with.
pub(crate) const MAX_TAIL: u32 = 200;

const MAX_OUTBOX: usize = 16;
const LONGEST_TARGET: usize = 200;
const OPEN_THREAD: &str = "nodestats-log-open";

/// The streams of a connection and the refusals that still have to be sent.
///
/// The set belongs to the session thread. It never blocks: sources are opened on helper threads and
/// read without waiting, and everything it wants to send is returned by [`StreamSet::collect`].
pub(crate) struct StreamSet {
    opener: Option<Arc<dyn LogOpener>>,
    streams: Vec<Stream>,
    outbox: VecDeque<String>,
}

impl StreamSet {
    /// A set that opens sources with `opener`. Without one every request ends as unsupported.
    pub(crate) fn new(opener: Option<Arc<dyn LogOpener>>) -> Self {
        Self {
            opener,
            streams: Vec::new(),
            outbox: VecDeque::new(),
        }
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
        if !is_uuid(&request.stream_id) || self.streams.iter().any(|s| s.id() == request.stream_id)
        {
            return;
        }
        let Some(opener) = self.opener.clone() else {
            return self.refuse(
                &request.stream_id,
                StreamEnd::Unsupported,
                "This agent cannot stream logs",
            );
        };
        if request.target.len() > LONGEST_TARGET || !request.target.starts_with("workload.") {
            return self.refuse(
                &request.stream_id,
                StreamEnd::Error,
                "The stream target is malformed",
            );
        }
        if self.streams.len() >= MAX_STREAMS {
            return self.refuse(
                &request.stream_id,
                StreamEnd::Error,
                "Too many log streams are open on this agent",
            );
        }
        if clock.is_expired(request.expires_at, now) {
            return;
        }
        let remaining = (request.expires_at - clock.estimate(now))
            .try_into()
            .unwrap_or(Duration::ZERO)
            .min(MAX_WINDOW);
        let open = OpenRequest {
            stream_id: request.stream_id.clone(),
            target: request.target.clone(),
            tail: request.tail.min(MAX_TAIL),
        };
        let Some(opened) = spawn_open(opener, open) else {
            return self.refuse(
                &request.stream_id,
                StreamEnd::Error,
                "The log source could not be opened",
            );
        };
        self.streams.push(Stream::opening(
            request.stream_id,
            request.target,
            now + remaining,
            request.limits,
            opened,
            now,
        ));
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
        self.streams.retain_mut(|stream| {
            let output = stream.step(now, &*opener, budget);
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

fn spawn_open(opener: Arc<dyn LogOpener>, request: OpenRequest) -> Option<mpsc::Receiver<Opened>> {
    let (sender, receiver) = mpsc::channel();
    thread::Builder::new()
        .name(String::from(OPEN_THREAD))
        .spawn(move || {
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
    use crate::control::wire::StreamLimits;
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
