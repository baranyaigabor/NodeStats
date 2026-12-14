//! Scripted log sources for tests: lines, endings and refusals are pushed by the test.

use super::source::{
    LogOpener, LogSource, OpenFailure, OpenRequest, Pulled, RawLine, Skipped, SourceState,
};
use crate::control::wire::LogChannel;
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};
use time::OffsetDateTime;

#[derive(Default)]
struct Script {
    lines: HashMap<String, VecDeque<RawLine>>,
    skipped: HashMap<String, Vec<Skipped>>,
    ended: HashMap<String, SourceState>,
    opens: Vec<OpenRequest>,
    refusal: Option<OpenFailure>,
    permitted: Option<bool>,
    delay: Duration,
    closed: usize,
}

/// An opener whose sources replay what the test pushed for their target.
#[derive(Default)]
pub(crate) struct FakeLogs {
    script: Arc<Mutex<Script>>,
}

impl FakeLogs {
    /// An opener that permits everything and has nothing to read.
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Queues a line of `source` on stdout for the stream of `target`.
    pub(crate) fn line(&self, target: &str, source: &str, text: &str) {
        self.push(target, source, text, LogChannel::Stdout);
    }

    /// Queues a line of `source` on stderr for the stream of `target`.
    pub(crate) fn error_line(&self, target: &str, source: &str, text: &str) {
        self.push(target, source, text, LogChannel::Stderr);
    }

    fn push(&self, target: &str, source: &str, text: &str, channel: LogChannel) {
        let mut script = self.script.lock().unwrap();
        let queue = script.lines.entry(target.to_owned()).or_default();
        let offset = i64::try_from(queue.len()).unwrap_or(0);
        queue.push_back(RawLine {
            source: source.to_owned(),
            channel,
            timestamp: OffsetDateTime::from_unix_timestamp(1_767_225_600 + offset).unwrap(),
            text: text.to_owned(),
        });
    }

    /// Reports lines the source lost itself.
    pub(crate) fn skip(&self, target: &str, source: &str, count: u64) {
        self.script
            .lock()
            .unwrap()
            .skipped
            .entry(target.to_owned())
            .or_default()
            .push(Skipped {
                source: source.to_owned(),
                count,
            });
    }

    /// Lets the source of `target` end with `state` once its lines are read.
    pub(crate) fn end(&self, target: &str, state: SourceState) {
        self.script
            .lock()
            .unwrap()
            .ended
            .insert(target.to_owned(), state);
    }

    /// Makes every following open fail with `failure`.
    pub(crate) fn refuse(&self, failure: OpenFailure) {
        self.script.lock().unwrap().refusal = Some(failure);
    }

    /// Answers the permission check of running streams.
    pub(crate) fn permit(&self, allowed: bool) {
        self.script.lock().unwrap().permitted = Some(allowed);
    }

    /// Makes opening take `delay`.
    pub(crate) fn slow_open(&self, delay: Duration) {
        self.script.lock().unwrap().delay = delay;
    }

    /// The requests the opener received.
    pub(crate) fn opens(&self) -> Vec<OpenRequest> {
        self.script.lock().unwrap().opens.clone()
    }

    /// How many sources were dropped, which is how the stream stops reading.
    pub(crate) fn closed(&self) -> usize {
        self.script.lock().unwrap().closed
    }
}

impl LogOpener for FakeLogs {
    fn open(&self, request: &OpenRequest) -> Result<Box<dyn LogSource>, OpenFailure> {
        let delay = self.script.lock().unwrap().delay;
        std::thread::sleep(delay);
        let mut script = self.script.lock().unwrap();
        script.opens.push(request.clone());
        if let Some(failure) = script.refusal.clone() {
            return Err(failure);
        }
        Ok(Box::new(FakeSource {
            target: request.target.clone(),
            script: Arc::clone(&self.script),
        }))
    }

    fn permitted(&self, _target: &str) -> bool {
        self.script.lock().unwrap().permitted.unwrap_or(true)
    }
}

struct FakeSource {
    target: String,
    script: Arc<Mutex<Script>>,
}

impl LogSource for FakeSource {
    fn pull(&mut self, limit: usize) -> Pulled {
        let mut script = self.script.lock().unwrap();
        let queue = script.lines.entry(self.target.clone()).or_default();
        let take = limit.min(queue.len());
        let lines: Vec<RawLine> = queue.drain(..take).collect();
        let drained = queue.is_empty();
        let skipped = script.skipped.remove(&self.target).unwrap_or_default();
        let state = match script.ended.get(&self.target) {
            Some(state) if drained => state.clone(),
            _ => SourceState::Running,
        };
        Pulled {
            lines,
            skipped,
            state,
        }
    }
}

impl Drop for FakeSource {
    fn drop(&mut self) {
        self.script.lock().unwrap().closed += 1;
    }
}
