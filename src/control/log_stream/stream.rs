//! One open log stream: opening the source, pacing, batching and ending.
//!
//! A [`Stream`] is driven by [`Stream::step`], which the session calls on every tick. It never
//! blocks: the source is opened on a helper thread and read through its non blocking
//! [`LogSource::pull`]. Lines wait in a bounded queue until the send budget of the connection has
//! room for a chunk, and every line that cannot be delivered is counted and reported in `dropped`.

use super::{
    super::{
        send_budget::SendBudget,
        wire::{AgentMessage, Dropped, EncodeError, LogRecord, StreamEnd, StreamLimits, encode},
    },
    pacing::Pacer,
    record::{Sequences, shape, source_name},
    source::{LogOpener, LogSource, OpenFailure, SourceState},
};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::mpsc::{Receiver, TryRecvError},
    time::{Duration, Instant},
};

/// The most lines that wait for the send budget. Beyond it the source queue holds them.
pub(super) const MAX_PENDING: usize = 1_000;
/// How often buffered lines are collected into chunks.
pub(super) const PULL_INTERVAL: Duration = Duration::from_millis(200);
/// How often the local policy is asked whether the stream may go on.
pub(super) const PERMISSION_INTERVAL: Duration = Duration::from_secs(2);
/// The longest message of a `logEnd`.
pub(super) const MAX_END_MESSAGE_CHARS: usize = 512;

const MAX_CHUNK_BYTES: usize = 48_000;
const CHUNK_OVERHEAD_BYTES: usize = 400;
const MAX_TALLY_SOURCES: usize = 32;
const HARD_LINES_PER_SECOND: u32 = 1_000;
const HARD_BYTES_PER_SECOND: u32 = 1_048_576;
const HARD_CHUNK_RECORDS: usize = 200;
const HARD_LINE_CHARS: usize = 8_192;
const READ_FAILED: &str = "The log source could not be opened";

/// The limits of the server, narrowed to what this agent is willing to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Limits {
    lines_per_second: u32,
    bytes_per_second: u32,
    chunk_records: usize,
    line_chars: usize,
}

impl From<StreamLimits> for Limits {
    fn from(limits: StreamLimits) -> Self {
        Self {
            lines_per_second: limits.max_lines_per_second.clamp(1, HARD_LINES_PER_SECOND),
            bytes_per_second: limits.max_bytes_per_second.clamp(1, HARD_BYTES_PER_SECOND),
            chunk_records: limits.max_chunk_records.clamp(1, HARD_CHUNK_RECORDS),
            line_chars: limits.max_line_chars.clamp(1, HARD_LINE_CHARS),
        }
    }
}

/// The result of opening a source on the helper thread.
pub(super) type Opened = Result<Box<dyn LogSource>, OpenFailure>;

enum Phase {
    Opening(Receiver<Opened>),
    Reading(Box<dyn LogSource>),
    Ended,
}

struct Ending {
    reason: StreamEnd,
    message: Option<String>,
}

#[derive(Default)]
struct Tally {
    by_source: BTreeMap<String, u64>,
    other: u64,
}

impl Tally {
    fn add(&mut self, source: &str, count: u64) {
        let name = source_name(source);
        if self.by_source.contains_key(&name) || self.by_source.len() < MAX_TALLY_SOURCES {
            let total = self.by_source.entry(name).or_insert(0);
            *total = total.saturating_add(count);
        } else {
            self.other = self.other.saturating_add(count);
        }
    }

    fn is_empty(&self) -> bool {
        self.by_source.is_empty() && self.other == 0
    }

    fn report(&self) -> Option<Dropped> {
        if self.is_empty() {
            return None;
        }
        let total = self
            .by_source
            .values()
            .fold(self.other, |sum, count| sum.saturating_add(*count));
        let source = match (self.by_source.len(), self.other) {
            (1, 0) => self.by_source.keys().next().cloned(),
            _ => None,
        };
        Some(Dropped {
            count: total.max(1),
            source,
        })
    }

    fn clear(&mut self) {
        self.by_source.clear();
        self.other = 0;
    }
}

/// How many chunks of a stream may be on their way to a reader that confirms them.
struct Window {
    limit: u32,
    unconfirmed: u32,
}

/// What one step of a stream produced.
pub(super) struct Output {
    /// The encoded frames to send, in order.
    pub(super) frames: Vec<String>,
    /// Whether the stream is over and can be forgotten.
    pub(super) finished: bool,
    /// Whether the source opened in this step.
    pub(super) opened: bool,
    /// Whether the window of the stream ran out, which sends nothing by itself.
    pub(super) expired: bool,
}

/// One open log stream of this connection.
pub(super) struct Stream {
    id: String,
    target: String,
    deadline: Instant,
    limits: Limits,
    phase: Phase,
    pacer: Pacer,
    sequences: Sequences,
    pending: VecDeque<LogRecord>,
    tally: Tally,
    next_pull: Instant,
    next_check: Instant,
    ending: Option<Ending>,
    window: Option<Window>,
}

impl Stream {
    /// A stream whose source is being opened on another thread.
    pub(super) fn opening(
        id: String,
        target: String,
        deadline: Instant,
        limits: StreamLimits,
        opened: Receiver<Opened>,
        now: Instant,
    ) -> Self {
        let limits = Limits::from(limits);
        Self {
            id,
            target,
            deadline,
            limits,
            phase: Phase::Opening(opened),
            pacer: Pacer::new(limits.lines_per_second, limits.bytes_per_second, now),
            sequences: Sequences::default(),
            pending: VecDeque::new(),
            tally: Tally::default(),
            next_pull: now,
            next_check: now + PERMISSION_INTERVAL,
            ending: None,
            window: None,
        }
    }

    /// Sends at most `chunks` chunks before the reader confirms one with [`Stream::confirm`]. What
    /// does not fit waits, and is counted as dropped once the queues are full.
    pub(super) fn with_window(mut self, chunks: u32) -> Self {
        self.window = Some(Window {
            limit: chunks.max(1),
            unconfirmed: 0,
        });
        self
    }

    /// Whether the reader of the stream confirms its chunks.
    pub(super) fn is_windowed(&self) -> bool {
        self.window.is_some()
    }

    /// The reader has taken one chunk.
    pub(super) fn confirm(&mut self) {
        if let Some(window) = &mut self.window {
            window.unconfirmed = window.unconfirmed.saturating_sub(1);
        }
    }

    /// The id of the stream.
    pub(super) fn id(&self) -> &str {
        &self.id
    }

    /// Advances the stream to `now` and returns the frames that are due.
    pub(super) fn step(
        &mut self,
        now: Instant,
        opener: &dyn LogOpener,
        budget: &mut SendBudget,
    ) -> Output {
        if now >= self.deadline {
            return Output {
                frames: Vec::new(),
                finished: true,
                opened: false,
                expired: true,
            };
        }
        let opened = self.advance_opening();
        self.check_permission(now, opener);
        if self.ending.is_none() {
            self.pull(now);
        }
        let mut frames = self.drain(now, budget);
        let finished = self.finish(now, budget, &mut frames);
        Output {
            frames,
            finished,
            opened,
            expired: false,
        }
    }

    /// Takes over the source once the helper thread has it, and says whether it did just now.
    fn advance_opening(&mut self) -> bool {
        let Phase::Opening(receiver) = &self.phase else {
            return false;
        };
        match receiver.try_recv() {
            Ok(Ok(source)) => {
                self.phase = Phase::Reading(source);
                return true;
            }
            Ok(Err(failure)) => {
                let (reason, message) = failure.into_end();
                self.end_with(reason, Some(message));
            }
            Err(TryRecvError::Disconnected) => {
                self.end_with(StreamEnd::Error, Some(READ_FAILED.to_owned()));
            }
            Err(TryRecvError::Empty) => {}
        }
        false
    }

    fn check_permission(&mut self, now: Instant, opener: &dyn LogOpener) {
        // Lines of a source that already ended still wait for the budget or the reader.
        let readable = matches!(self.phase, Phase::Reading(_)) || !self.pending.is_empty();
        if !readable || now < self.next_check {
            return;
        }
        self.next_check = now + PERMISSION_INTERVAL;
        if !opener.permitted(&self.target) {
            self.pending.clear();
            self.tally.clear();
            self.ending = None;
            self.end_with(
                StreamEnd::Denied,
                Some("The local policy no longer allows reading the logs".to_owned()),
            );
        }
    }

    fn pull(&mut self, now: Instant) {
        let Phase::Reading(source) = &mut self.phase else {
            return;
        };
        if now < self.next_pull {
            return;
        }
        self.next_pull = now + PULL_INTERVAL;
        let room = MAX_PENDING.saturating_sub(self.pending.len());
        if room == 0 {
            return;
        }
        let pulled = source.pull(room);
        for skipped in pulled.skipped {
            self.tally.add(&skipped.source, skipped.count);
        }
        for line in pulled.lines {
            let record = shape(line, self.limits.line_chars, &mut self.sequences);
            if self.pacer.admit(record.text.len(), now) {
                self.pending.push_back(record);
            } else {
                self.tally.add(&record.source, 1);
            }
        }
        match pulled.state {
            SourceState::Running => {}
            SourceState::Finished => self.end_with(StreamEnd::Finished, None),
            SourceState::Failed(message) => self.end_with(StreamEnd::Error, Some(message)),
        }
    }

    fn end_with(&mut self, reason: StreamEnd, message: Option<String>) {
        if self.ending.is_some() {
            return;
        }
        self.phase = Phase::Ended;
        self.ending = Some(Ending {
            reason,
            message: message.map(|text| text.chars().take(MAX_END_MESSAGE_CHARS).collect()),
        });
    }

    fn drain(&mut self, now: Instant, budget: &mut SendBudget) -> Vec<String> {
        let mut frames = Vec::new();
        while !self.pending.is_empty() || !self.tally.is_empty() {
            if self
                .window
                .as_ref()
                .is_some_and(|window| window.unconfirmed >= window.limit)
                || !budget.try_take(now)
            {
                break;
            }
            match self.next_chunk() {
                Some(frame) => {
                    if let Some(window) = &mut self.window {
                        window.unconfirmed += 1;
                    }
                    frames.push(frame);
                }
                None => break,
            }
        }
        frames
    }

    fn next_chunk(&mut self) -> Option<String> {
        let mut records = self.take_records();
        let dropped = self.tally.report();
        loop {
            let message = AgentMessage::LogChunk {
                stream_id: self.id.clone(),
                records: records.clone(),
                dropped: dropped.clone(),
            };
            match encode(&message) {
                Ok(frame) => {
                    self.tally.clear();
                    return Some(frame);
                }
                Err(EncodeError::TooLarge(_)) if records.len() > 1 => {
                    let keep = records.len() / 2;
                    for record in records.split_off(keep).into_iter().rev() {
                        self.pending.push_front(record);
                    }
                }
                Err(EncodeError::TooLarge(_)) => {
                    if let Some(record) = records.pop() {
                        self.tally.add(&record.source, 1);
                    }
                    return None;
                }
                Err(EncodeError::Serialize(_)) => return None,
            }
        }
    }

    fn take_records(&mut self) -> Vec<LogRecord> {
        let mut records = Vec::new();
        let mut size = CHUNK_OVERHEAD_BYTES;
        while let Some(front) = self.pending.front() {
            let cost = serde_json::to_string(front).map_or(MAX_CHUNK_BYTES, |text| text.len() + 1);
            if !records.is_empty()
                && (records.len() >= self.limits.chunk_records || size + cost > MAX_CHUNK_BYTES)
            {
                break;
            }
            size += cost;
            if let Some(record) = self.pending.pop_front() {
                records.push(record);
            }
        }
        records
    }

    fn finish(&mut self, now: Instant, budget: &mut SendBudget, frames: &mut Vec<String>) -> bool {
        let Some(ending) = &self.ending else {
            return false;
        };
        if !self.pending.is_empty() || !self.tally.is_empty() {
            return false;
        }
        budget.take(now);
        let message = AgentMessage::LogEnd {
            stream_id: self.id.clone(),
            reason: ending.reason,
            message: ending.message.clone(),
        };
        if let Ok(frame) = encode(&message) {
            frames.push(frame);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::{
        super::{
            fakes::FakeLogs,
            source::{OpenRequest, SourceState},
        },
        *,
    };
    use crate::control::wire::MAX_FRAME_BYTES;
    use serde_json::{Value, json};
    use std::sync::{Arc, mpsc};

    const TARGET: &str = "workload.docker.0123456789ab";

    fn limits(lines: u32, chunk: usize) -> StreamLimits {
        StreamLimits {
            max_lines_per_second: lines,
            max_bytes_per_second: 1_048_576,
            max_chunk_records: chunk,
            max_line_chars: 4096,
        }
    }

    fn open(logs: &Arc<FakeLogs>, limits: StreamLimits, start: Instant) -> Stream {
        let request = OpenRequest {
            stream_id: String::from("00000000-0000-4000-8000-000000000001"),
            target: TARGET.into(),
            tail: 50,
        };
        let (sender, receiver) = mpsc::channel();
        sender.send(logs.open(&request)).unwrap();
        Stream::opening(
            request.stream_id,
            request.target,
            start + Duration::from_secs(300),
            limits,
            receiver,
            start,
        )
    }

    fn plenty(start: Instant) -> SendBudget {
        SendBudget::new(1_000, 1_000, start)
    }

    fn json_frames(output: &Output) -> Vec<Value> {
        output
            .frames
            .iter()
            .map(|frame| serde_json::from_str(frame).unwrap())
            .collect()
    }

    fn records_of(frames: &[Value]) -> usize {
        frames
            .iter()
            .filter(|frame| frame["type"] == "logChunk")
            .map(|frame| frame["records"].as_array().unwrap().len())
            .sum()
    }

    #[test]
    fn lines_become_one_chunk_with_the_source_the_channel_and_a_sequence() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        logs.line(TARGET, "web", "one");
        logs.error_line(TARGET, "web", "two");
        logs.line(TARGET, "db", "three");
        let mut stream = open(&logs, limits(300, 200), start);
        let output = stream.step(start, &*logs, &mut plenty(start));
        let frames = json_frames(&output);
        assert_eq!(frames.len(), 1);
        assert_eq!(
            frames[0]["streamId"],
            "00000000-0000-4000-8000-000000000001"
        );
        assert_eq!(
            frames[0]["records"],
            json!([
                {"source": "web", "timestamp": "2026-01-01T00:00:00.000Z", "text": "one", "seq": 0, "stream": "stdout"},
                {"source": "web", "timestamp": "2026-01-01T00:00:01.000Z", "text": "two", "seq": 1, "stream": "stderr"},
                {"source": "db", "timestamp": "2026-01-01T00:00:02.000Z", "text": "three", "seq": 0, "stream": "stdout"},
            ])
        );
        assert!(!output.finished);
    }

    #[test]
    fn lines_collected_between_pulls_wait_for_the_next_interval() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        let mut stream = open(&logs, limits(300, 200), start);
        let mut budget = plenty(start);
        assert!(stream.step(start, &*logs, &mut budget).frames.is_empty());
        logs.line(TARGET, "web", "late");
        let soon = start + Duration::from_millis(50);
        assert!(stream.step(soon, &*logs, &mut budget).frames.is_empty());
        let due = start + PULL_INTERVAL + Duration::from_millis(1);
        assert_eq!(
            records_of(&json_frames(&stream.step(due, &*logs, &mut budget))),
            1
        );
    }

    #[test]
    fn a_chunk_never_holds_more_records_than_the_server_allows() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        for number in 0..8 {
            logs.line(TARGET, "web", &format!("line {number}"));
        }
        let mut stream = open(&logs, limits(300, 3), start);
        let frames = json_frames(&stream.step(start, &*logs, &mut plenty(start)));
        let sizes: Vec<usize> = frames
            .iter()
            .map(|frame| frame["records"].as_array().unwrap().len())
            .collect();
        assert_eq!(sizes, [3, 3, 2]);
    }

    #[test]
    fn long_lines_are_cut_to_the_limit_and_chunks_stay_below_the_frame_size() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        let long = "é".repeat(7_000);
        for _ in 0..70 {
            logs.line(TARGET, "web", &long);
        }
        let wide = StreamLimits {
            max_line_chars: 8_000,
            ..limits(1_000, 200)
        };
        let mut stream = open(&logs, wide, start);
        let output = stream.step(start, &*logs, &mut plenty(start));
        assert!(
            output
                .frames
                .iter()
                .all(|frame| frame.len() <= MAX_FRAME_BYTES)
        );
        assert!(output.frames.len() > 10);
        assert_eq!(records_of(&json_frames(&output)), 70);
        let cut = StreamLimits {
            max_line_chars: 10,
            ..limits(300, 200)
        };
        logs.line(TARGET, "web", &"x".repeat(100));
        let mut short = open(&logs, cut, start);
        let frames = json_frames(&short.step(start, &*logs, &mut plenty(start)));
        assert_eq!(frames[0]["records"][0]["text"], "x".repeat(10));
    }

    #[test]
    fn a_flood_is_paced_and_the_skipped_lines_are_reported() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        for number in 0..50 {
            logs.line(TARGET, "web", &format!("line {number}"));
        }
        let mut stream = open(&logs, limits(10, 200), start);
        let frames = json_frames(&stream.step(start, &*logs, &mut plenty(start)));
        assert_eq!(records_of(&frames), 10);
        assert_eq!(frames[0]["dropped"], json!({"count": 40, "source": "web"}));
    }

    #[test]
    fn lines_the_source_lost_itself_are_reported_without_any_record() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        logs.skip(TARGET, "web", 12);
        logs.skip(TARGET, "db", 3);
        let mut stream = open(&logs, limits(300, 200), start);
        let frames = json_frames(&stream.step(start, &*logs, &mut plenty(start)));
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["records"], json!([]));
        assert_eq!(frames[0]["dropped"], json!({"count": 15}));
    }

    #[test]
    fn the_report_of_skipped_lines_is_sent_once() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        logs.skip(TARGET, "web", 2);
        let mut stream = open(&logs, limits(300, 200), start);
        let mut budget = plenty(start);
        assert_eq!(stream.step(start, &*logs, &mut budget).frames.len(), 1);
        let later = start + PULL_INTERVAL * 2;
        assert!(stream.step(later, &*logs, &mut budget).frames.is_empty());
    }

    #[test]
    fn chunks_wait_for_the_send_budget_and_no_line_is_lost() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        for number in 0..9 {
            logs.line(TARGET, "web", &format!("line {number}"));
        }
        let mut stream = open(&logs, limits(300, 3), start);
        let mut budget = SendBudget::new(1, 1, start);
        let first = json_frames(&stream.step(start, &*logs, &mut budget));
        assert_eq!(records_of(&first), 3);
        let still = json_frames(&stream.step(start, &*logs, &mut budget));
        assert_eq!(records_of(&still), 0);
        let mut delivered = records_of(&first);
        for second in 1..=10 {
            let now = start + Duration::from_secs(second);
            delivered += records_of(&json_frames(&stream.step(now, &*logs, &mut budget)));
        }
        assert_eq!(delivered, 9);
    }

    #[test]
    fn an_unread_backlog_stays_in_the_source_and_arrives_later_without_loss() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        for number in 0..1_500 {
            logs.line(TARGET, "web", &format!("line {number}"));
        }
        let mut stream = open(&logs, limits(1_000, 200), start);
        let mut starved = SendBudget::new(0, 0, start);
        assert!(stream.step(start, &*logs, &mut starved).frames.is_empty());
        assert_eq!(stream.pending.len(), MAX_PENDING);
        let mut delivered = 0;
        let mut budget = plenty(start);
        for step in 1..=20 {
            let now = start + Duration::from_secs(step);
            let output = stream.step(now, &*logs, &mut budget);
            let frames = json_frames(&output);
            assert!(frames.iter().all(|frame| frame.get("dropped").is_none()));
            delivered += records_of(&frames);
        }
        assert_eq!(delivered, 1_500);
    }

    #[test]
    fn a_reader_that_confirms_nothing_holds_only_its_window_and_a_bounded_queue() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        let mut stream = open(&logs, limits(1_000, 200), start).with_window(2);
        let mut budget = plenty(start);
        let mut sent = 0;
        for second in 0..30 {
            for number in 0..1_000 {
                logs.line(TARGET, "web", &format!("line {second} {number}"));
            }
            let now = start + Duration::from_secs(second);
            sent += stream.step(now, &*logs, &mut budget).frames.len();
            assert!(stream.pending.len() <= MAX_PENDING);
        }
        assert_eq!(sent, 2);
        // A full queue takes nothing more, so the rest stays in the source, which is bounded itself.
        assert_eq!(stream.pending.len(), MAX_PENDING);
        stream.confirm();
        let now = start + Duration::from_secs(31);
        let frames = json_frames(&stream.step(now, &*logs, &mut budget));
        assert_eq!(records_of(&frames), 200);
        assert_eq!(frames.len(), 1);
    }

    #[test]
    fn a_stream_without_a_window_never_waits_for_a_confirmation() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        for number in 0..30 {
            logs.line(TARGET, "web", &format!("line {number}"));
        }
        let mut stream = open(&logs, limits(300, 1), start);
        let output = stream.step(start, &*logs, &mut plenty(start));
        assert_eq!(output.frames.len(), 30);
        assert!(!stream.is_windowed());
    }

    #[test]
    fn the_end_of_the_source_follows_its_last_lines() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        logs.line(TARGET, "web", "last words");
        logs.end(TARGET, SourceState::Finished);
        let mut stream = open(&logs, limits(300, 200), start);
        let output = stream.step(start, &*logs, &mut plenty(start));
        let frames = json_frames(&output);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["type"], "logChunk");
        assert_eq!(frames[1]["type"], "logEnd");
        assert_eq!(frames[1]["reason"], "finished");
        assert!(output.finished);
    }

    #[test]
    fn a_failing_source_ends_the_stream_with_a_bounded_message() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        logs.end(TARGET, SourceState::Failed("x".repeat(2_000)));
        let mut stream = open(&logs, limits(300, 200), start);
        let output = stream.step(start, &*logs, &mut plenty(start));
        let frames = json_frames(&output);
        assert_eq!(frames[0]["reason"], "error");
        assert_eq!(
            frames[0]["message"].as_str().unwrap().chars().count(),
            MAX_END_MESSAGE_CHARS
        );
        assert!(output.finished);
    }

    #[test]
    fn every_refusal_of_the_opener_maps_to_its_end_reason() {
        use crate::control::log_stream::source::OpenFailure;
        let cases = [
            (OpenFailure::Denied("d".into()), "denied"),
            (OpenFailure::SourceGone("g".into()), "sourceGone"),
            (OpenFailure::Unsupported("u".into()), "unsupported"),
            (OpenFailure::Failed("f".into()), "error"),
        ];
        for (failure, reason) in cases {
            let start = Instant::now();
            let logs = FakeLogs::new();
            logs.refuse(failure);
            let mut stream = open(&logs, limits(300, 200), start);
            let output = stream.step(start, &*logs, &mut plenty(start));
            let frames = json_frames(&output);
            assert_eq!(frames.len(), 1);
            assert_eq!(frames[0]["type"], "logEnd");
            assert_eq!(frames[0]["reason"], reason);
            assert!(output.finished);
        }
    }

    #[test]
    fn an_open_thread_that_vanished_ends_the_stream_as_an_error() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        let (sender, receiver) = mpsc::channel::<Opened>();
        drop(sender);
        let mut stream = Stream::opening(
            "00000000-0000-4000-8000-000000000001".into(),
            TARGET.into(),
            start + Duration::from_secs(60),
            limits(300, 200),
            receiver,
            start,
        );
        let output = stream.step(start, &*logs, &mut plenty(start));
        assert_eq!(json_frames(&output)[0]["reason"], "error");
        assert!(output.finished);
    }

    #[test]
    fn a_withdrawn_permission_also_stops_the_last_lines_of_an_ended_source() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        for number in 0..50 {
            logs.line(TARGET, "web", &format!("line {number}"));
        }
        logs.end(TARGET, SourceState::Finished);
        let mut stream = open(&logs, limits(300, 10), start).with_window(1);
        let mut budget = plenty(start);
        let first = stream.step(start, &*logs, &mut budget);
        assert_eq!(records_of(&json_frames(&first)), 10);
        assert!(!first.finished);
        logs.permit(false);
        stream.confirm();
        let later = start + PERMISSION_INTERVAL + Duration::from_millis(1);
        let last = stream.step(later, &*logs, &mut budget);
        let frames = json_frames(&last);
        assert_eq!(records_of(&frames), 0);
        assert_eq!(frames[0]["type"], "logEnd");
        assert_eq!(frames[0]["reason"], "denied");
        assert!(last.finished);
    }

    #[test]
    fn a_withdrawn_permission_ends_the_stream_and_discards_the_waiting_lines() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        logs.line(TARGET, "web", "secret");
        let mut stream = open(&logs, limits(300, 200), start);
        let mut starved = SendBudget::new(0, 0, start);
        assert!(stream.step(start, &*logs, &mut starved).frames.is_empty());
        logs.permit(false);
        let output = stream.step(start + PERMISSION_INTERVAL, &*logs, &mut plenty(start));
        let frames = json_frames(&output);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["type"], "logEnd");
        assert_eq!(frames[0]["reason"], "denied");
        assert!(output.finished);
    }

    #[test]
    fn the_end_of_the_window_stops_the_stream_without_a_message() {
        let start = Instant::now();
        let logs = FakeLogs::new();
        logs.line(TARGET, "web", "never sent");
        let mut stream = open(&logs, limits(300, 200), start);
        let output = stream.step(start + Duration::from_secs(300), &*logs, &mut plenty(start));
        assert!(output.frames.is_empty());
        assert!(output.finished);
    }

    #[test]
    fn the_limits_of_the_server_are_narrowed_to_what_the_agent_allows() {
        let wild = Limits::from(StreamLimits {
            max_lines_per_second: 5_000_000,
            max_bytes_per_second: u32::MAX,
            max_chunk_records: 10_000,
            max_line_chars: 1_000_000,
        });
        assert_eq!(
            wild,
            Limits {
                lines_per_second: HARD_LINES_PER_SECOND,
                bytes_per_second: HARD_BYTES_PER_SECOND,
                chunk_records: HARD_CHUNK_RECORDS,
                line_chars: HARD_LINE_CHARS,
            }
        );
        let zero = Limits::from(StreamLimits {
            max_lines_per_second: 0,
            max_bytes_per_second: 0,
            max_chunk_records: 0,
            max_line_chars: 0,
        });
        assert_eq!(
            (zero.lines_per_second, zero.chunk_records, zero.line_chars),
            (1, 1, 1)
        );
    }
}
