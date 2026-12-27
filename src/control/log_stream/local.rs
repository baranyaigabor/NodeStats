//! The log streams of the desktop app for this computer, without a server and without an account.
//!
//! The app speaks to its collector over the standard streams, one JSON value per line. It sends
//! [`LocalLogCommand`] lines and reads `{"logStream": …}` lines, which carry the `logChunk` and
//! `logEnd` messages of the control protocol plus a `logOpen` once the source runs, see "Local log
//! streams" in `docs/spec/control-protocol.md`.
//!
//! The streams run in the same [`StreamSet`] as those of a server, so the targets, the policy and
//! the limits are the same. One thing is added: the app confirms every chunk with `logAck`, and no
//! more than [`CHUNK_WINDOW`] chunks of a stream are ever on their way. A slow app therefore makes
//! the collector drop and count lines instead of buffering them anywhere.

use super::{
    super::{
        executors::Gate, inventory::WorkloadInventory, send_budget::SendBudget, wire::StreamLimits,
    },
    docker::DockerLogs,
    kube::KubeLogs,
    set::{LocalSubscribe, StreamEvent, StreamSet},
    source::{LogOpener, LogSource, OpenFailure, OpenRequest},
};
use crate::policy::PolicyHandle;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io,
    sync::{
        Arc,
        mpsc::{Receiver, RecvTimeoutError, Sender, channel},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

/// What the collector announces to the app so it knows that these commands are understood.
pub(crate) const LOCAL_LOG_FEATURE: &str = "localLogs.v1";

/// The chunks of one stream that may be unconfirmed.
pub(super) const CHUNK_WINDOW: u32 = 4;

/// The limits a server sets by default.
const LIMITS: StreamLimits = StreamLimits {
    max_lines_per_second: 300,
    max_bytes_per_second: 131_072,
    max_chunk_records: 200,
    max_line_chars: 4_096,
};
const DEFAULT_WINDOW_SECONDS: u32 = 300;
/// The oldest inventory a stream may open against. The app samples at most once a minute.
const MAX_INVENTORY_AGE: Duration = Duration::from_secs(180);
/// How long after its start the collector may still lack workloads it is about to list.
const STARTUP_PATIENCE: Duration = Duration::from_secs(15);
const TICK: Duration = Duration::from_millis(50);
const MESSAGES_PER_SECOND: u32 = 1_000;
const THREAD_NAME: &str = "nodestats-local-logs";

/// A request of the app.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum LocalLogCommand {
    /// Starts to follow the workload `target` as the stream `id`, a UUID the app chose.
    #[serde(rename_all = "camelCase")]
    LogSubscribe {
        id: String,
        target: String,
        tail: Option<u32>,
        window_seconds: Option<u32>,
    },
    /// The app has taken one chunk of the stream.
    LogAck { id: String },
    /// Ends the stream at once.
    LogCancel { id: String },
    /// Ends the thread. The app cannot send it.
    #[serde(skip)]
    Stop,
}

/// Docker containers and Kubernetes pods of this computer.
struct LocalOpener {
    inventory: Arc<WorkloadInventory>,
    started: Instant,
    docker: DockerLogs,
    kube: KubeLogs,
}

impl LocalOpener {
    fn lists(&self, target: &str) -> bool {
        let present = format!("{target}.present");
        self.inventory.latest().is_some_and(|snapshot| {
            snapshot
                .metrics
                .iter()
                .any(|metric| metric["key"].as_str() == Some(&present))
        })
    }
}

impl LogOpener for LocalOpener {
    fn open(&self, request: &OpenRequest) -> Result<Box<dyn LogSource>, OpenFailure> {
        // The app may show the workloads it remembers before the collector has listed them again.
        // This runs on the thread of the open, so waiting holds up nothing else.
        while self.started.elapsed() < STARTUP_PATIENCE && !self.lists(&request.target) {
            thread::sleep(TICK);
        }
        if request.target.starts_with("workload.kubernetes.") {
            self.kube.open(request)
        } else {
            self.docker.open(request)
        }
    }

    fn permitted(&self, target: &str) -> bool {
        self.docker.permitted(target)
    }
}

/// The local streams on their own thread. Dropping it ends them and the processes they follow.
pub(crate) struct LocalLogs {
    commands: Sender<LocalLogCommand>,
    inventory: Arc<WorkloadInventory>,
    thread: Option<JoinHandle<()>>,
}

impl LocalLogs {
    /// Serves the streams of the app, authorized by `policy`. `write` receives whole lines.
    pub(crate) fn start(
        policy: Arc<PolicyHandle>,
        write: impl FnMut(&[u8]) -> io::Result<()> + Send + 'static,
    ) -> io::Result<Self> {
        let inventory = Arc::new(WorkloadInventory::new());
        let gate = Gate::system(policy, true);
        let opener = LocalOpener {
            inventory: Arc::clone(&inventory),
            started: Instant::now(),
            docker: DockerLogs::new(gate.clone(), Arc::clone(&inventory))
                .with_max_age(MAX_INVENTORY_AGE),
            kube: KubeLogs::new(gate, Arc::clone(&inventory), MAX_INVENTORY_AGE),
        };
        Self::serve(Arc::new(opener), inventory, write)
    }

    fn serve(
        opener: Arc<dyn LogOpener>,
        inventory: Arc<WorkloadInventory>,
        write: impl FnMut(&[u8]) -> io::Result<()> + Send + 'static,
    ) -> io::Result<Self> {
        let (commands, requests) = channel();
        let thread = thread::Builder::new()
            .name(String::from(THREAD_NAME))
            .spawn(move || run(&requests, opener, write))?;
        Ok(Self {
            commands,
            inventory,
            thread: Some(thread),
        })
    }

    /// Hands the inventory rows of the newest sample to the openers.
    pub(crate) fn publish_inventory(&self, rows: Vec<Value>) {
        self.inventory.publish(rows);
    }

    /// Where the reader of the standard input sends the requests of the app.
    pub(crate) fn commands(&self) -> Sender<LocalLogCommand> {
        self.commands.clone()
    }
}

impl Drop for LocalLogs {
    fn drop(&mut self) {
        let _ = self.commands.send(LocalLogCommand::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn run(
    requests: &Receiver<LocalLogCommand>,
    opener: Arc<dyn LogOpener>,
    mut write: impl FnMut(&[u8]) -> io::Result<()>,
) {
    let mut set = StreamSet::new(Some(opener));
    let mut budget = SendBudget::new(MESSAGES_PER_SECOND, MESSAGES_PER_SECOND, Instant::now());
    let mut output = Vec::new();
    loop {
        let first = if set.is_idle() {
            requests.recv().map_err(|_| RecvTimeoutError::Disconnected)
        } else {
            requests.recv_timeout(TICK)
        };
        let mut next = match first {
            Ok(command) => Some(command),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => return,
        };
        while let Some(command) = next {
            if !apply(&mut set, command) {
                return;
            }
            next = requests.try_recv().ok();
        }
        let frames = set.collect(Instant::now(), &mut budget);
        let events = set.take_events();
        output.clear();
        for (id, _) in events.iter().filter(|(_, e)| *e == StreamEvent::Opened) {
            push_line(
                &mut output,
                &json!({"v": 1, "type": "logOpen", "streamId": id}).to_string(),
            );
        }
        for frame in &frames {
            push_line(&mut output, frame);
        }
        for (id, _) in events.iter().filter(|(_, e)| *e == StreamEvent::Expired) {
            let end = json!({"v": 1, "type": "logEnd", "streamId": id, "reason": "windowEnded"});
            push_line(&mut output, &end.to_string());
        }
        // A reader that is gone ends the streams.
        if !output.is_empty() && write(&output).is_err() {
            return;
        }
    }
}

fn apply(set: &mut StreamSet, command: LocalLogCommand) -> bool {
    match command {
        LocalLogCommand::LogSubscribe {
            id,
            target,
            tail,
            window_seconds,
        } => {
            let seconds = window_seconds.unwrap_or(DEFAULT_WINDOW_SECONDS).max(1);
            set.subscribe_local(
                LocalSubscribe {
                    stream_id: id,
                    target,
                    tail: tail.unwrap_or(u32::MAX),
                    window: Duration::from_secs(u64::from(seconds)),
                    limits: LIMITS,
                    chunk_window: CHUNK_WINDOW,
                },
                Instant::now(),
            );
        }
        LocalLogCommand::LogAck { id } => set.confirm(&id),
        LocalLogCommand::LogCancel { id } => set.cancel(&id),
        LocalLogCommand::Stop => return false,
    }
    true
}

fn push_line(output: &mut Vec<u8>, frame: &str) {
    output.extend_from_slice(b"{\"logStream\":");
    output.extend_from_slice(frame.as_bytes());
    output.extend_from_slice(b"}\n");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::control::log_stream::fakes::FakeLogs;
    use std::sync::Mutex;

    const TARGET: &str = "workload.docker.0123456789ab";

    fn id(number: u32) -> String {
        format!("00000000-0000-4000-8000-{number:012}")
    }

    /// The runner with scripted sources, and the lines it wrote.
    struct Harness {
        logs: LocalLogs,
        written: Arc<Mutex<Vec<Value>>>,
    }

    impl Harness {
        fn new(source: &Arc<FakeLogs>) -> Self {
            let written = Arc::new(Mutex::new(Vec::new()));
            let sink = Arc::clone(&written);
            let logs = LocalLogs::serve(
                Arc::clone(source) as Arc<dyn LogOpener>,
                Arc::new(WorkloadInventory::new()),
                move |bytes| {
                    let text = std::str::from_utf8(bytes).unwrap();
                    assert!(text.ends_with('\n'));
                    sink.lock().unwrap().extend(text.lines().map(|line| {
                        serde_json::from_str::<Value>(line).unwrap()["logStream"].clone()
                    }));
                    Ok(())
                },
            )
            .unwrap();
            Self { logs, written }
        }

        /// Sends a command the way the app writes it.
        fn send(&self, command: Value) {
            let command = serde_json::from_value(command).expect("a known command");
            self.logs.commands().send(command).unwrap();
        }

        fn subscribe(&self, number: u32, target: &str) {
            self.send(json!({"type": "logSubscribe", "id": id(number), "target": target}));
        }

        fn lines(&self) -> Vec<Value> {
            self.written.lock().unwrap().clone()
        }

        fn kinds(&self) -> Vec<String> {
            self.lines()
                .iter()
                .map(|line| line["type"].as_str().unwrap().to_owned())
                .collect()
        }

        fn wait_for(&self, wanted: impl Fn(&[Value]) -> bool) -> Vec<Value> {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let lines = self.lines();
                if wanted(&lines) {
                    return lines;
                }
                assert!(Instant::now() < deadline, "not written: {lines:?}");
                thread::sleep(Duration::from_millis(10));
            }
        }
    }

    fn chunks(lines: &[Value]) -> usize {
        lines
            .iter()
            .filter(|line| line["type"] == "logChunk")
            .count()
    }

    fn until(condition: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !condition() {
            assert!(Instant::now() < deadline, "the condition never held");
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_stream_reports_that_it_opened_before_its_lines() {
        let source = FakeLogs::new();
        source.line(TARGET, "web", "hello");
        let harness = Harness::new(&source);
        harness.subscribe(1, TARGET);
        let lines = harness.wait_for(|lines| chunks(lines) == 1);
        assert_eq!(harness.kinds(), ["logOpen", "logChunk"]);
        assert_eq!(lines[0]["streamId"], id(1));
        assert_eq!(lines[1]["records"][0]["text"], "hello");
        assert_eq!(source.opens()[0].tail, 200);
    }

    #[test]
    fn an_unconfirmed_reader_gets_only_the_window_and_the_rest_waits() {
        let source = FakeLogs::new();
        // More than the chunk window, the pending queue and one second of the line rate hold.
        for number in 0..5_000 {
            source.line(TARGET, "web", &format!("line {number}"));
        }
        let harness = Harness::new(&source);
        harness.subscribe(1, TARGET);
        harness.wait_for(|lines| chunks(lines) >= 1);
        thread::sleep(Duration::from_millis(1_500));
        let sent = chunks(&harness.lines());
        assert!(sent <= CHUNK_WINDOW as usize, "{sent} chunks unconfirmed");
        // Confirmed chunks make room for more, and what could not wait is reported as skipped.
        for _ in 0..CHUNK_WINDOW {
            harness.send(json!({"type": "logAck", "id": id(1)}));
        }
        let later = harness.wait_for(|lines| lines.iter().any(|line| !line["dropped"].is_null()));
        assert!(chunks(&later) <= sent + CHUNK_WINDOW as usize);
    }

    #[test]
    fn cancelling_drops_the_source_and_nothing_more_is_written() {
        let source = FakeLogs::new();
        source.line(TARGET, "web", "one");
        let harness = Harness::new(&source);
        harness.subscribe(1, TARGET);
        harness.wait_for(|lines| chunks(lines) == 1);
        assert_eq!(source.closed(), 0);
        harness.send(json!({"type": "logCancel", "id": id(1)}));
        until(|| source.closed() == 1);
        source.line(TARGET, "web", "two");
        thread::sleep(Duration::from_millis(300));
        assert_eq!(chunks(&harness.lines()), 1);
    }

    #[test]
    fn dropping_the_runner_drops_every_source() {
        let source = FakeLogs::new();
        let harness = Harness::new(&source);
        harness.subscribe(1, TARGET);
        harness.subscribe(2, TARGET);
        harness.wait_for(|lines| lines.len() == 2);
        drop(harness.logs);
        assert_eq!(source.closed(), 2);
    }

    #[test]
    fn a_reader_that_is_gone_ends_the_streams() {
        let source = FakeLogs::new();
        source.line(TARGET, "web", "unread");
        let logs = LocalLogs::serve(
            Arc::clone(&source) as Arc<dyn LogOpener>,
            Arc::new(WorkloadInventory::new()),
            |_| Err(io::Error::from(io::ErrorKind::BrokenPipe)),
        )
        .unwrap();
        let subscribe = json!({"type": "logSubscribe", "id": id(1), "target": TARGET});
        logs.commands()
            .send(serde_json::from_value(subscribe).unwrap())
            .unwrap();
        until(|| source.closed() == 1);
    }

    #[test]
    fn the_end_of_the_window_is_reported_and_the_source_is_dropped() {
        let source = FakeLogs::new();
        let harness = Harness::new(&source);
        harness.send(
            json!({"type": "logSubscribe", "id": id(1), "target": TARGET, "windowSeconds": 1}),
        );
        let lines = harness.wait_for(|lines| lines.iter().any(|line| line["type"] == "logEnd"));
        assert_eq!(lines.last().unwrap()["reason"], "windowEnded");
        assert_eq!(source.closed(), 1);
    }

    #[test]
    fn a_refusal_ends_the_stream_without_opening_it() {
        let source = FakeLogs::new();
        source.refuse(OpenFailure::Denied("refused: capabilityMissing".into()));
        let harness = Harness::new(&source);
        harness.subscribe(1, TARGET);
        let lines = harness.wait_for(|lines| !lines.is_empty());
        assert_eq!(harness.kinds(), ["logEnd"]);
        assert_eq!(lines[0]["reason"], "denied");
    }

    #[test]
    fn a_target_that_is_not_a_workload_or_one_stream_too_many_is_refused() {
        let source = FakeLogs::new();
        let harness = Harness::new(&source);
        harness.subscribe(1, "--since=0");
        harness.send(json!({"type": "logSubscribe", "id": "not-a-uuid", "target": TARGET}));
        let lines = harness.wait_for(|lines| !lines.is_empty());
        assert_eq!(lines[0]["reason"], "error");
        assert!(source.opens().is_empty());
        for number in 2..7 {
            harness.subscribe(number, TARGET);
        }
        let lines = harness.wait_for(|lines| lines.len() == 6);
        let refused: Vec<&Value> = lines
            .iter()
            .filter(|line| line["type"] == "logEnd")
            .collect();
        assert_eq!(refused.len(), 2);
        assert_eq!(refused[1]["streamId"], id(6));
        assert_eq!(source.opens().len(), 4);
    }

    #[test]
    fn a_stream_asked_for_while_the_collector_starts_waits_for_its_workload() {
        let (_dir, policy) = crate::policy::testing::handle(
            crate::policy::EntryPoint::DesktopLocal,
            crate::policy::Flags::default(),
        );
        let written = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&written);
        let logs = LocalLogs::start(policy, move |bytes| {
            sink.lock().unwrap().extend_from_slice(bytes);
            Ok(())
        })
        .unwrap();
        let subscribe = json!({"type": "logSubscribe", "id": id(1), "target": TARGET});
        logs.commands()
            .send(serde_json::from_value(subscribe).unwrap())
            .unwrap();
        // The first sample of a collector lists no workloads yet.
        logs.publish_inventory(Vec::new());
        thread::sleep(Duration::from_millis(400));
        assert!(written.lock().unwrap().is_empty(), "refused too early");
        // An engine row has no log, which is known without asking any engine.
        logs.publish_inventory(vec![
            json!({"key": format!("{TARGET}.present"), "scope": "Docker runtime"}),
        ]);
        until(|| !written.lock().unwrap().is_empty());
        let text = String::from_utf8(written.lock().unwrap().clone()).unwrap();
        assert!(text.contains(r#""reason":"unsupported""#), "{text}");
    }

    #[test]
    fn a_line_of_the_app_parses_and_anything_else_does_not() {
        let command: LocalLogCommand = serde_json::from_str(
            r#"{"type":"logSubscribe","id":"a","target":"b","tail":5,"windowSeconds":60}"#,
        )
        .unwrap();
        assert!(matches!(
            command,
            LocalLogCommand::LogSubscribe {
                tail: Some(5),
                window_seconds: Some(60),
                ..
            }
        ));
        for line in [r#"{"type":"stop"}"#, r#"{"type":"processes","id":"a"}"#] {
            assert!(serde_json::from_str::<LocalLogCommand>(line).is_err());
        }
    }
}
