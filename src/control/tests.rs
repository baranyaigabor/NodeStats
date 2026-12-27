//! End to end tests of the control channel against a loopback server built on tungstenite.

use super::{
    capability_feed::fakes::Scripted,
    executor::{
        CommandExecutor,
        fakes::{Gated, Recording},
    },
    outcome::Outcome,
    send_budget::BURST,
    *,
};
use crate::{
    benchmark::{ChannelLink, Store as BenchmarkStore},
    cleanup::{
        engine::{
            self, CleanupExecutor, ExecError, Outcome as Cleaned, Probe, Request as CleanupRequest,
            Selection,
        },
        job::Refusal,
    },
    config::CONFIG_FILE,
    control::{
        executor::ExecutionRequest,
        executors::{
            benchmark::{LocalMeasure, RunBenchmark},
            cancel_benchmark::{ActiveRuns, CancelBenchmark},
            cleanup::{Cleaner, Cleanup, DockerCleaner},
            testing,
        },
        log_stream::{OpenFailure, SourceState, fakes::FakeLogs},
    },
    engines::EngineState,
    policy::{Authority, Flags},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    net::{TcpListener, TcpStream},
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc::{self, Receiver, Sender},
    },
    time::{Duration, Instant},
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tungstenite::{
    Message, accept_hdr,
    handshake::server::{ErrorResponse, Request, Response},
    http::{HeaderValue, StatusCode},
    protocol::CloseFrame,
};

const TOKEN: &str = "ns_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const WAIT: Duration = Duration::from_secs(5);

fn id(number: usize) -> String {
    format!("00000000-0000-4000-8000-{number:012}")
}

#[derive(Clone, Copy)]
struct WelcomeSpec {
    heartbeat_ms: u64,
    timeout_ms: u64,
    max_inflight: usize,
}

#[derive(Clone, Copy)]
struct Behaviour {
    welcome: Option<WelcomeSpec>,
    pong: bool,
    stored: bool,
}

impl Default for Behaviour {
    fn default() -> Self {
        Self {
            welcome: Some(WelcomeSpec {
                heartbeat_ms: 60_000,
                timeout_ms: 180_000,
                max_inflight: 4,
            }),
            pong: true,
            stored: false,
        }
    }
}

enum Plan {
    Reject(u16),
}

#[derive(Debug)]
enum Event {
    Connected {
        authorization: Option<String>,
        subprotocol: Option<String>,
    },
    Frame(Value),
    Closed(Option<u16>),
    Dropped,
}

enum Action {
    Send(Value),
    SendText(String),
    SendBinary,
    Close(u16),
    Drop,
}

struct Shared {
    stop: AtomicBool,
    behaviour: Mutex<Behaviour>,
    plans: Mutex<VecDeque<Plan>>,
    connections: AtomicUsize,
}

struct FakeServer {
    port: u16,
    shared: Arc<Shared>,
    events: Receiver<Event>,
    actions: Sender<Action>,
    thread: Option<std::thread::JoinHandle<()>>,
}

fn now_text() -> String {
    OffsetDateTime::now_utc().format(&Rfc3339).unwrap()
}

fn welcome_frame(spec: WelcomeSpec) -> Value {
    json!({
        "v": 1,
        "type": "welcome",
        "connectionId": "connection-1",
        "serverTime": now_text(),
        "heartbeatIntervalMs": spec.heartbeat_ms,
        "heartbeatTimeoutMs": spec.timeout_ms,
        "reconnect": {"minDelayMs": 20, "maxDelayMs": 200, "multiplier": 2, "jitterRatio": 0.5},
        "limits": {"maxMessageBytes": 65_536, "maxInflightCommands": spec.max_inflight},
    })
}

fn command_frame(number: usize, kind: &str, args: &Value, expires_in_secs: i64) -> Value {
    let now = OffsetDateTime::now_utc();
    let expires = now + time::Duration::seconds(expires_in_secs);
    json!({
        "v": 1,
        "type": "command",
        "id": id(number),
        "kind": kind,
        "args": args,
        "issuedAt": now.format(&Rfc3339).unwrap(),
        "expiresAt": expires.format(&Rfc3339).unwrap(),
        "timeoutMs": 30_000,
        "attempt": 1,
    })
}

impl FakeServer {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            behaviour: Mutex::new(Behaviour::default()),
            plans: Mutex::new(VecDeque::new()),
            connections: AtomicUsize::new(0),
        });
        let (event_sender, events) = mpsc::channel();
        let (actions, action_receiver) = mpsc::channel();
        let thread = {
            let shared = Arc::clone(&shared);
            std::thread::spawn(move || {
                accept_loop(&listener, &shared, &event_sender, &action_receiver)
            })
        };
        Self {
            port,
            shared,
            events,
            actions,
            thread: Some(thread),
        }
    }

    fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn behave(&self, change: impl FnOnce(&mut Behaviour)) {
        change(&mut self.shared.behaviour.lock().unwrap());
    }

    fn plan(&self, plan: Plan) {
        self.shared.plans.lock().unwrap().push_back(plan);
    }

    fn connections(&self) -> usize {
        self.shared.connections.load(Ordering::SeqCst)
    }

    fn send(&self, frame: Value) {
        self.actions.send(Action::Send(frame)).unwrap();
    }

    fn act(&self, action: Action) {
        self.actions.send(action).unwrap();
    }

    fn event(&self) -> Event {
        self.events
            .recv_timeout(WAIT)
            .expect("the server saw no event in time")
    }

    fn try_event(&self, wait: Duration) -> Option<Event> {
        self.events.recv_timeout(wait).ok()
    }

    fn connected(&self) -> (Option<String>, Option<String>) {
        match self.event() {
            Event::Connected {
                authorization,
                subprotocol,
            } => (authorization, subprotocol),
            other => panic!("expected a connection, got {other:?}"),
        }
    }

    fn frame(&self, kind: &str) -> Value {
        loop {
            match self.event() {
                Event::Frame(frame) if frame["type"] == kind => return frame,
                Event::Frame(frame) if frame["type"] == "ping" && kind != "ping" => {}
                other => panic!("expected a {kind} frame, got {other:?}"),
            }
        }
    }

    fn frames_through(&self, kind: &str, within: Duration) -> Vec<Value> {
        let deadline = Instant::now() + within;
        let mut frames = Vec::new();
        while let Ok(event) = self
            .events
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            if let Event::Frame(frame) = event {
                let reached = frame["type"] == kind;
                frames.push(frame);
                if reached {
                    break;
                }
            }
        }
        frames
    }

    fn frames(&self, count: usize, within: Duration) -> Vec<Value> {
        let deadline = Instant::now() + within;
        let mut frames = Vec::new();
        while frames.len() < count {
            let remaining = deadline.saturating_duration_since(Instant::now());
            match self.events.recv_timeout(remaining) {
                Ok(Event::Frame(frame)) => frames.push(frame),
                Ok(_) => {}
                Err(_) => break,
            }
        }
        frames
    }
}

impl Drop for FakeServer {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn accept_loop(
    listener: &TcpListener,
    shared: &Shared,
    events: &Sender<Event>,
    actions: &Receiver<Action>,
) {
    while !shared.stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _)) => {
                shared.connections.fetch_add(1, Ordering::SeqCst);
                while actions.try_recv().is_ok() {}
                serve(stream, shared, events, actions);
            }
            Err(_) => std::thread::sleep(Duration::from_millis(5)),
        }
    }
}

fn serve(stream: TcpStream, shared: &Shared, events: &Sender<Event>, actions: &Receiver<Action>) {
    stream.set_nonblocking(false).unwrap();
    let plan = shared.plans.lock().unwrap().pop_front();
    let mut seen = (None, None);
    let handshake = accept_hdr(stream, |request: &Request, mut response: Response| {
        if let Some(Plan::Reject(status)) = &plan {
            let mut rejection = ErrorResponse::new(None);
            *rejection.status_mut() = StatusCode::from_u16(*status).unwrap();
            return Err(rejection);
        }
        let header = |name: &str| {
            request
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned)
        };
        seen = (header("authorization"), header("sec-websocket-protocol"));
        response.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            HeaderValue::from_static("nodestats.control.v1"),
        );
        Ok(response)
    });
    let Ok(mut socket) = handshake else {
        return;
    };
    let _ = events.send(Event::Connected {
        authorization: seen.0,
        subprotocol: seen.1,
    });
    socket
        .get_ref()
        .set_read_timeout(Some(Duration::from_millis(10)))
        .unwrap();
    loop {
        if shared.stop.load(Ordering::SeqCst) {
            return;
        }
        while let Ok(action) = actions.try_recv() {
            let outcome = match action {
                Action::Send(frame) => socket.send(Message::text(frame.to_string())),
                Action::SendText(text) => socket.send(Message::text(text)),
                Action::SendBinary => socket.send(Message::binary(vec![1_u8, 2, 3])),
                Action::Close(code) => socket.close(Some(CloseFrame {
                    code: code.into(),
                    reason: "test".into(),
                })),
                Action::Drop => return,
            };
            if outcome.is_err() {
                return;
            }
        }
        match socket.read() {
            Ok(Message::Text(text)) => {
                let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) else {
                    continue;
                };
                let behaviour = *shared.behaviour.lock().unwrap();
                let reply = automatic_reply(&frame, behaviour);
                let _ = events.send(Event::Frame(frame));
                if let Some(reply) = reply
                    && socket.send(Message::text(reply.to_string())).is_err()
                {
                    return;
                }
            }
            Ok(Message::Close(frame)) => {
                let _ = events.send(Event::Closed(frame.map(|frame| u16::from(frame.code))));
                let _ = socket.flush();
                return;
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(error))
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) => {}
            Err(_) => {
                let _ = events.send(Event::Dropped);
                return;
            }
        }
    }
}

fn automatic_reply(frame: &Value, behaviour: Behaviour) -> Option<Value> {
    match frame["type"].as_str()? {
        "hello" => behaviour.welcome.map(welcome_frame),
        "ping" if behaviour.pong => Some(json!({"v": 1, "type": "pong", "serverTime": now_text()})),
        "result" if behaviour.stored => Some(json!({
            "v": 1,
            "type": "stored",
            "commandId": frame["commandId"],
            "state": frame["status"],
        })),
        _ => None,
    }
}

struct Running {
    channel: ControlChannel,
    capabilities: Arc<Scripted>,
    enabled: Arc<AtomicBool>,
}

fn capabilities_report(process_kill: bool) -> Value {
    json!({
        "version": 1,
        "policyRevision": "revision-1",
        "readOnly": false,
        "effective": {"processKill": process_kill},
        "reportedAt": now_text(),
    })
}

fn start_channel(server: &FakeServer, executors: Vec<Arc<dyn CommandExecutor>>) -> Running {
    start_channel_with(server, executors, Ledger::new(LEDGER_CAPACITY))
}

fn start_channel_with(
    server: &FakeServer,
    executors: Vec<Arc<dyn CommandExecutor>>,
    ledger: Ledger,
) -> Running {
    start_channel_full(server, executors, ledger, None)
}

fn start_channel_full(
    server: &FakeServer,
    executors: Vec<Arc<dyn CommandExecutor>>,
    ledger: Ledger,
    logs: Option<Arc<dyn LogOpener>>,
) -> Running {
    let mut registry = ExecutorRegistry::new();
    for executor in executors {
        registry.register(executor).unwrap();
    }
    let capabilities = Scripted::new(capabilities_report(true));
    let enabled = Arc::new(AtomicBool::new(true));
    let switch = Arc::clone(&enabled);
    let parts = Parts {
        target: Target::new(&server.origin(), Secret::new(TOKEN), None).unwrap(),
        registry,
        ledger,
        capabilities: capabilities.clone(),
        tuning: Tuning::fast(),
        enabled: Arc::new(move || switch.load(Ordering::SeqCst)),
        logs,
        inventory: Arc::new(WorkloadInventory::new()),
        link: ChannelLink::default(),
    };
    Running {
        channel: spawn(parts).unwrap(),
        capabilities,
        enabled,
    }
}

fn recording(kind: &'static str, outcome: Outcome) -> Arc<Recording> {
    Recording::new(kind, outcome)
}

fn wait_until(mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !condition() {
        assert!(Instant::now() < deadline, "the condition never became true");
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn hello_carries_the_credential_the_report_and_an_empty_resume() {
    let server = FakeServer::start();
    let _running = start_channel(&server, vec![]);
    let (authorization, subprotocol) = server.connected();
    assert_eq!(
        authorization.as_deref(),
        Some(format!("Bearer {TOKEN}").as_str())
    );
    assert_eq!(subprotocol.as_deref(), Some("nodestats.control.v1"));
    let hello = server.frame("hello");
    assert_eq!(hello["v"], 1);
    assert_eq!(hello["agentVersion"], env!("CARGO_PKG_VERSION"));
    assert_eq!(hello["capabilities"]["effective"]["processKill"], true);
    assert_eq!(hello["resume"], json!({"inflight": [], "unconfirmed": []}));
}

#[test]
fn a_command_is_acknowledged_executed_and_answered_in_order() {
    let server = FakeServer::start();
    let executor = recording("cleanup", Outcome::succeeded());
    let running = start_channel(&server, vec![executor.clone()]);
    server.connected();
    server.frame("hello");
    server.send(command_frame(1, "cleanup", &json!({}), 60));

    let accepted = server.frame("ack");
    assert_eq!(
        (accepted["commandId"].as_str(), accepted["status"].as_str()),
        (Some(id(1).as_str()), Some("accepted"))
    );
    assert_eq!(server.frame("ack")["status"], "running");
    let result = server.frame("result");
    assert_eq!(result["commandId"], id(1));
    assert_eq!(result["status"], "succeeded");
    assert_eq!(executor.runs(), 1);
    assert!(running.channel.has_handled(&id(1)));
    assert!(!running.channel.has_handled(&id(2)));
}

#[test]
fn a_redelivered_command_is_not_executed_again_but_answered_again() {
    let server = FakeServer::start();
    let executor = recording("cleanup", Outcome::succeeded());
    let _running = start_channel(&server, vec![executor.clone()]);
    server.connected();
    server.frame("hello");
    server.send(command_frame(1, "cleanup", &json!({}), 60));
    server.frame("ack");
    server.frame("ack");
    server.frame("result");

    server.send(command_frame(1, "cleanup", &json!({}), 60));
    assert_eq!(server.frame("ack")["status"], "accepted");
    assert_eq!(server.frame("ack")["status"], "running");
    assert_eq!(server.frame("result")["status"], "succeeded");
    assert_eq!(executor.runs(), 1);
}

#[test]
fn an_expired_command_is_answered_with_expired_and_never_runs() {
    let server = FakeServer::start();
    let executor = recording("cleanup", Outcome::succeeded());
    let _running = start_channel(&server, vec![executor.clone()]);
    server.connected();
    server.frame("hello");
    server.send(command_frame(1, "cleanup", &json!({}), -30));
    let result = server.frame("result");
    assert_eq!(result["status"], "expired");
    assert_eq!(result["error"]["code"], "commandExpired");
    assert_eq!(executor.runs(), 0);
}

#[test]
fn an_unknown_kind_is_answered_with_not_supported() {
    let server = FakeServer::start();
    let _running = start_channel(&server, vec![]);
    server.connected();
    server.frame("hello");
    server.send(command_frame(1, "selfUpdate", &json!({}), 60));
    let result = server.frame("result");
    assert_eq!(result["status"], "unavailable");
    assert_eq!(result["error"]["code"], "notSupported");
}

#[test]
fn the_inflight_limit_of_the_welcome_is_enforced() {
    let server = FakeServer::start();
    server.behave(|behaviour| {
        if let Some(welcome) = behaviour.welcome.as_mut() {
            welcome.max_inflight = 1;
        }
    });
    let (gated, release) = Gated::new("workloadAction");
    let _running = start_channel(&server, vec![gated.clone()]);
    server.connected();
    server.frame("hello");
    server.send(command_frame(1, "workloadAction", &json!({}), 60));
    server.send(command_frame(2, "workloadAction", &json!({}), 60));
    let frames = server.frames(3, WAIT);
    let busy = frames
        .iter()
        .find(|frame| frame["type"] == "result" && frame["commandId"] == id(2))
        .expect("the second command was not refused");
    assert_eq!(busy["error"]["code"], "agentBusy");
    release.send(()).unwrap();
    assert_eq!(gated.started(), 1);
}

#[test]
fn heartbeats_carry_the_policy_revision_and_a_resync_triggers_a_new_report() {
    let server = FakeServer::start();
    server.behave(|behaviour| {
        behaviour.welcome = Some(WelcomeSpec {
            heartbeat_ms: 100,
            timeout_ms: 60_000,
            max_inflight: 4,
        });
        behaviour.pong = false;
    });
    let _running = start_channel(&server, vec![]);
    server.connected();
    server.frame("hello");
    let ping = server.frame("ping");
    assert_eq!(ping["policyRevision"], "revision-1");
    server.send(json!({"v": 1, "type": "pong", "serverTime": now_text(), "resync": true}));
    let report = server.frame("capabilities");
    assert_eq!(report["capabilities"]["effective"]["processKill"], true);
}

#[test]
fn a_capability_change_is_reported_within_seconds() {
    let server = FakeServer::start();
    let running = start_channel(&server, vec![]);
    server.connected();
    server.frame("hello");
    assert!(server.try_event(Duration::from_millis(200)).is_none());
    running
        .capabilities
        .set(capabilities_report(false), "revision-2");
    let report = server.frame("capabilities");
    assert_eq!(report["capabilities"]["effective"]["processKill"], false);
}

#[test]
fn unconfirmed_results_are_listed_on_reconnect_and_delivered_again() {
    let server = FakeServer::start();
    let executor = recording("cleanup", Outcome::succeeded());
    let _running = start_channel(&server, vec![executor]);
    server.connected();
    server.frame("hello");
    server.send(command_frame(1, "cleanup", &json!({}), 60));
    server.frame("ack");
    server.frame("ack");
    server.frame("result");

    server.act(Action::Drop);
    server.connected();
    let hello = server.frame("hello");
    assert_eq!(hello["resume"]["unconfirmed"], json!([id(1)]));
    assert_eq!(hello["resume"]["inflight"], json!([]));
    let result = server.frame("result");
    assert_eq!(result["commandId"], id(1));

    server.send(json!({"v": 1, "type": "stored", "commandId": id(1), "state": "succeeded"}));
    std::thread::sleep(Duration::from_millis(100));
    server.act(Action::Drop);
    server.connected();
    assert_eq!(server.frame("hello")["resume"]["unconfirmed"], json!([]));
}

struct AcrossRestart {
    release: Mutex<Receiver<()>>,
    executed: AtomicUsize,
}

impl AcrossRestart {
    fn new() -> (Arc<Self>, Sender<()>) {
        let (sender, receiver) = mpsc::channel();
        let executor = Arc::new(Self {
            release: Mutex::new(receiver),
            executed: AtomicUsize::new(0),
        });
        (executor, sender)
    }
}

impl CommandExecutor for AcrossRestart {
    fn kind(&self) -> &'static str {
        "selfUpdate"
    }

    fn execute(&self, _request: &ExecutionRequest<'_>) -> Outcome {
        self.executed.fetch_add(1, Ordering::SeqCst);
        let _ = self
            .release
            .lock()
            .unwrap()
            .recv_timeout(Duration::from_secs(30));
        Outcome::failed("neverReported", "the process was already gone")
    }

    fn resume(&self, _command_id: &str) -> Option<Outcome> {
        let _ = self
            .release
            .lock()
            .unwrap()
            .recv_timeout(Duration::from_secs(30));
        Some(Outcome::succeeded())
    }
}

fn restart_ledger(directory: &tempfile::TempDir) -> Ledger {
    Ledger::persistent(
        LEDGER_CAPACITY,
        ledger::Store::in_directory(directory.path()),
    )
}

fn settle_events(server: &FakeServer) {
    while server.try_event(Duration::from_millis(300)).is_some() {}
}

#[test]
fn a_command_delivered_again_after_the_agent_restarted_is_answered_without_running_again() {
    let directory = tempfile::tempdir().unwrap();
    let server = FakeServer::start();
    let before = recording("cleanup", Outcome::succeeded_with_logs("done".into()));
    let first = start_channel_with(&server, vec![before.clone()], restart_ledger(&directory));
    server.connected();
    server.frame("hello");
    server.send(command_frame(1, "cleanup", &json!({}), 60));
    server.frame("ack");
    server.frame("ack");
    assert_eq!(server.frame("result")["commandId"], json!(id(1)));
    drop(first);
    settle_events(&server);

    let after = recording("cleanup", Outcome::failed("never", "never"));
    let _second = start_channel_with(&server, vec![after.clone()], restart_ledger(&directory));
    server.connected();
    let hello = server.frame("hello");
    assert_eq!(hello["resume"]["unconfirmed"], json!([id(1)]));
    assert_eq!(hello["resume"]["inflight"], json!([]));
    server.send(command_frame(1, "cleanup", &json!({}), 60));
    let frames = server.frames_through("result", WAIT);
    let result = frames.last().expect("the result of the command again");
    assert_eq!(result["commandId"], json!(id(1)));
    assert_eq!(result["status"], json!("succeeded"));
    assert_eq!(result["output"]["logs"], json!("done"));
    assert_eq!(after.runs(), 0);
    assert_eq!(before.runs(), 1);
}

#[test]
fn a_command_that_outlives_the_process_is_reported_by_the_next_one() {
    let directory = tempfile::tempdir().unwrap();
    let server = FakeServer::start();
    let (before, _never) = AcrossRestart::new();
    let first = start_channel_with(&server, vec![before.clone()], restart_ledger(&directory));
    server.connected();
    server.frame("hello");
    server.send(command_frame(1, "selfUpdate", &json!({}), 600));
    server.frame("ack");
    server.frame("ack");
    wait_until(|| before.executed.load(Ordering::SeqCst) == 1);
    drop(first);
    settle_events(&server);

    let (after, release) = AcrossRestart::new();
    let second = start_channel_with(&server, vec![after.clone()], restart_ledger(&directory));
    server.connected();
    let hello = server.frame("hello");
    assert_eq!(hello["resume"]["inflight"], json!([id(1)]));
    assert_eq!(hello["resume"]["unconfirmed"], json!([]));
    server.send(command_frame(1, "selfUpdate", &json!({}), 600));
    release.send(()).unwrap();
    let frames = server.frames_through("result", WAIT);
    let result = frames.last().expect("a result frame");
    assert_eq!(result["commandId"], json!(id(1)));
    assert_eq!(result["status"], json!("succeeded"));
    assert_eq!(after.executed.load(Ordering::SeqCst), 0);
    server.send(json!({"v": 1, "type": "stored", "commandId": id(1), "state": "succeeded"}));
    std::thread::sleep(Duration::from_millis(100));
    drop(second);
    settle_events(&server);

    let (third, _release) = AcrossRestart::new();
    let _third = start_channel_with(&server, vec![third], restart_ledger(&directory));
    server.connected();
    let hello = server.frame("hello");
    assert_eq!(hello["resume"], json!({"inflight": [], "unconfirmed": []}));
}

#[test]
fn a_command_that_was_lost_with_the_process_is_reported_as_interrupted() {
    let directory = tempfile::tempdir().unwrap();
    let server = FakeServer::start();
    let (gated, _release) = Gated::new("workloadAction");
    let first = start_channel_with(&server, vec![gated.clone()], restart_ledger(&directory));
    server.connected();
    server.frame("hello");
    server.send(command_frame(1, "workloadAction", &json!({}), 60));
    server.frame("ack");
    server.frame("ack");
    wait_until(|| gated.started() == 1);
    drop(first);
    settle_events(&server);

    let after = recording("workloadAction", Outcome::succeeded());
    let _second = start_channel_with(&server, vec![after.clone()], restart_ledger(&directory));
    server.connected();
    let hello = server.frame("hello");
    assert_eq!(hello["resume"]["unconfirmed"], json!([id(1)]));
    let frames = server.frames_through("result", WAIT);
    let result = frames.last().expect("a result frame");
    assert_eq!(result["status"], json!("failed"));
    assert_eq!(result["error"]["code"], json!("agentRestarted"));
    assert_eq!(after.runs(), 0);
}

#[test]
fn a_running_command_is_listed_as_inflight_after_a_reconnect() {
    let server = FakeServer::start();
    let (gated, release) = Gated::new("workloadAction");
    let _running = start_channel(&server, vec![gated.clone()]);
    server.connected();
    server.frame("hello");
    server.send(command_frame(1, "workloadAction", &json!({}), 60));
    server.frame("ack");
    server.frame("ack");
    server.act(Action::Drop);
    server.connected();
    let hello = server.frame("hello");
    assert_eq!(hello["resume"]["inflight"], json!([id(1)]));
    release.send(()).unwrap();
    let frames = server.frames_through("result", WAIT);
    let last = frames.last().expect("a result frame");
    assert_eq!(last["type"], json!("result"));
    assert_eq!(last["commandId"], json!(id(1)));
    assert!(
        frames[..frames.len() - 1]
            .iter()
            .all(|frame| frame["type"] == "ack")
    );
    assert_eq!(gated.started(), 1);
}

#[test]
fn many_owed_results_are_paced_below_the_server_rate_limit() {
    let server = FakeServer::start();
    let running = start_channel(&server, vec![]);
    server.connected();
    server.frame("hello");
    server.behave(|behaviour| behaviour.welcome = None);
    server.act(Action::Drop);
    server.connected();
    server.frame("hello");
    let total = 40;
    for number in 0..total {
        running.channel.ledger.accept(&id(number), None, "cleanup");
        running
            .channel
            .ledger
            .finish(&id(number), Outcome::succeeded());
    }
    server.send(welcome_frame(WelcomeSpec {
        heartbeat_ms: 60_000,
        timeout_ms: 180_000,
        max_inflight: 4,
    }));
    let burst = server.frames(total, Duration::from_millis(250));
    let limit = usize::try_from(BURST).unwrap() + 4;
    assert!(
        burst.len() <= limit,
        "{} messages arrived in the first 250 ms",
        burst.len()
    );
    let rest = server.frames(total - burst.len(), WAIT);
    assert_eq!(
        burst.len() + rest.len(),
        total,
        "every owed result is delivered eventually"
    );
    assert!(
        burst
            .iter()
            .chain(&rest)
            .all(|frame| frame["type"] == "result")
    );
}

#[test]
fn a_revoked_credential_close_waits_the_long_pause_before_reconnecting() {
    let server = FakeServer::start();
    let _running = start_channel(&server, vec![]);
    server.connected();
    server.frame("hello");
    let closed_at = Instant::now();
    server.act(Action::Close(4401));
    assert!(matches!(server.event(), Event::Closed(_) | Event::Dropped));
    server.connected();
    assert!(
        closed_at.elapsed() >= Tuning::fast().unauthorized_retry - Duration::from_millis(60),
        "reconnected after {:?}",
        closed_at.elapsed()
    );
}

#[test]
fn a_rejected_upgrade_follows_its_status() {
    let server = FakeServer::start();
    server.plan(Plan::Reject(401));
    let started = Instant::now();
    let _running = start_channel(&server, vec![]);
    wait_until(|| server.connections() >= 1);
    server.connected();
    assert!(
        started.elapsed() >= Tuning::fast().unauthorized_retry - Duration::from_millis(60),
        "retried after {:?}",
        started.elapsed()
    );

    let missing = FakeServer::start();
    missing.plan(Plan::Reject(404));
    let started = Instant::now();
    let _second = start_channel(&missing, vec![]);
    missing.connected();
    assert!(started.elapsed() >= Tuning::fast().unsupported_retry - Duration::from_millis(60));
}

#[test]
fn silence_after_the_welcome_ends_the_session_and_reconnects() {
    let server = FakeServer::start();
    server.behave(|behaviour| {
        behaviour.welcome = Some(WelcomeSpec {
            heartbeat_ms: 50,
            timeout_ms: 150,
            max_inflight: 4,
        });
        behaviour.pong = false;
    });
    let _running = start_channel(&server, vec![]);
    server.connected();
    server.frame("hello");
    wait_until(|| server.connections() >= 2);
}

#[test]
fn switching_the_channel_off_closes_it_and_switching_it_on_reconnects() {
    let server = FakeServer::start();
    let running = start_channel(&server, vec![]);
    server.connected();
    server.frame("hello");
    running.enabled.store(false, Ordering::SeqCst);
    assert!(matches!(server.event(), Event::Closed(Some(1000))));
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(server.connections(), 1);
    running.enabled.store(true, Ordering::SeqCst);
    server.connected();
    server.frame("hello");
}

#[test]
fn stopping_the_agent_closes_the_connection_normally() {
    let server = FakeServer::start();
    let running = start_channel(&server, vec![]);
    server.connected();
    server.frame("hello");
    drop(running);
    assert!(matches!(server.event(), Event::Closed(Some(1000))));
}

#[test]
fn an_oversized_server_frame_is_a_protocol_violation_and_the_agent_reconnects() {
    let server = FakeServer::start();
    let _running = start_channel(&server, vec![]);
    server.connected();
    server.frame("hello");
    server.act(Action::SendText("x".repeat(70_000)));
    wait_until(|| server.connections() >= 2);
}

#[test]
fn binary_frames_are_a_protocol_violation() {
    let server = FakeServer::start();
    let _running = start_channel(&server, vec![]);
    server.connected();
    server.frame("hello");
    server.act(Action::SendBinary);
    assert!(matches!(
        server.event(),
        Event::Closed(Some(1002)) | Event::Dropped
    ));
}

#[test]
fn unknown_and_malformed_messages_are_ignored() {
    let server = FakeServer::start();
    let executor = recording("cleanup", Outcome::succeeded());
    let _running = start_channel(&server, vec![executor.clone()]);
    server.connected();
    server.frame("hello");
    server.send(json!({"v": 1, "type": "somethingNew", "value": 1}));
    server.act(Action::SendText(String::from("not json")));
    server.send(json!({"v": 1, "type": "command", "id": "x"}));
    server.send(command_frame(1, "cleanup", &json!({}), 60));
    assert_eq!(server.frame("ack")["commandId"], id(1));
    assert_eq!(server.connections(), 1);
}

#[test]
fn the_enable_switch_follows_the_environment_before_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let none = |_: &str| None;
    assert!(is_enabled(dir.path(), &none));
    std::fs::write(
        dir.path().join(config::CONFIG_FILE),
        "control_enabled = false\n",
    )
    .unwrap();
    assert!(!is_enabled(dir.path(), &none));
    let on = |name: &str| (name == "NODESTATS_CONTROL_ENABLED").then(|| String::from("true"));
    assert!(is_enabled(dir.path(), &on));
    let off = |name: &str| (name == "NODESTATS_CONTROL_ENABLED").then(|| String::from("false"));
    std::fs::write(
        dir.path().join(config::CONFIG_FILE),
        "control_enabled = true\n",
    )
    .unwrap();
    assert!(!is_enabled(dir.path(), &off));
}

#[test]
fn only_workload_presence_and_control_rows_reach_the_inventory() {
    let server = FakeServer::start();
    let running = start_channel(&server, vec![]);
    running.channel.publish_inventory(vec![
        json!({"key": "workload.docker.0123456789ab.present", "value": 1}),
        json!({"key": "workload.docker.0123456789ab.cpu", "value": 1}),
        json!({"key": "cpu.total", "value": 1}),
    ]);
    let snapshot = running.channel.inventory.latest().unwrap();
    assert_eq!(snapshot.metrics.len(), 1);
}

const STREAM_TARGET: &str = "workload.docker.0123456789ab";

fn stream_id(number: usize) -> String {
    format!("11111111-0000-4000-8000-{number:012}")
}

fn subscribe_frame(number: usize, target: &str, lines_per_second: u32) -> Value {
    let expires = OffsetDateTime::now_utc() + time::Duration::seconds(120);
    json!({
        "v": 1,
        "type": "logSubscribe",
        "streamId": stream_id(number),
        "target": target,
        "tail": 50,
        "expiresAt": expires.format(&Rfc3339).unwrap(),
        "limits": {
            "maxLinesPerSecond": lines_per_second,
            "maxBytesPerSecond": 131_072,
            "maxChunkRecords": 200,
            "maxLineChars": 4096,
        },
    })
}

fn start_streaming(server: &FakeServer, logs: &Arc<FakeLogs>) -> Running {
    let opener: Arc<dyn LogOpener> = Arc::clone(logs) as Arc<dyn LogOpener>;
    start_channel_full(server, vec![], Ledger::new(LEDGER_CAPACITY), Some(opener))
}

fn texts(frames: &[Value]) -> Vec<String> {
    frames
        .iter()
        .filter(|frame| frame["type"] == "logChunk")
        .flat_map(|frame| frame["records"].as_array().cloned().unwrap_or_default())
        .filter_map(|record| record["text"].as_str().map(str::to_owned))
        .collect()
}

fn frames_until(server: &FakeServer, mut done: impl FnMut(&[Value]) -> bool) -> Vec<Value> {
    let deadline = Instant::now() + WAIT;
    let mut seen = Vec::new();
    while !done(&seen) {
        let remaining = deadline.saturating_duration_since(Instant::now());
        assert!(
            !remaining.is_zero(),
            "the expected frames never came: {seen:?}"
        );
        seen.extend(server.frames(1, remaining.min(Duration::from_millis(250))));
    }
    seen
}

#[test]
fn the_hello_offers_log_streams_only_to_an_agent_that_can_serve_them() {
    let server = FakeServer::start();
    let logs = FakeLogs::new();
    let streaming = start_streaming(&server, &logs);
    server.connected();
    let hello = server.frame("hello");
    assert_eq!(
        hello["features"],
        json!(["logStream.v1", "cleanupBundles.v1"])
    );
    drop(streaming);
    settle_events(&server);

    let _plain = start_channel(&server, vec![]);
    server.connected();
    assert_eq!(
        server.frame("hello")["features"],
        json!(["cleanupBundles.v1"])
    );
}

#[test]
fn the_hello_advertises_process_action_when_its_executor_is_registered() {
    let server = FakeServer::start();
    let _channel = start_channel(
        &server,
        vec![Recording::new("processAction", Outcome::succeeded())],
    );
    server.connected();
    let hello = server.frame("hello");
    assert_eq!(
        hello["features"],
        json!(["cleanupBundles.v1", "processAction.v1"])
    );
}

#[test]
fn the_hello_advertises_startup_item_action_when_its_executor_is_registered() {
    let server = FakeServer::start();
    let _channel = start_channel(
        &server,
        vec![Recording::new("startupItemAction", Outcome::succeeded())],
    );
    server.connected();
    let hello = server.frame("hello");
    assert_eq!(
        hello["features"],
        json!(["cleanupBundles.v1", "startupItemAction.v1"])
    );
}

#[test]
fn a_subscription_streams_the_lines_until_the_server_ends_it() {
    let server = FakeServer::start();
    let logs = FakeLogs::new();
    logs.line(STREAM_TARGET, "web", "history");
    let _running = start_streaming(&server, &logs);
    server.connected();
    server.frame("hello");
    server.send(subscribe_frame(1, STREAM_TARGET, 300));
    let seen = frames_until(&server, |seen| texts(seen).len() == 1);
    assert_eq!(seen[0]["streamId"], json!(stream_id(1)));
    assert_eq!(seen[0]["records"][0]["source"], json!("web"));
    assert_eq!(seen[0]["records"][0]["stream"], json!("stdout"));

    logs.error_line(STREAM_TARGET, "web", "live");
    let seen = frames_until(&server, |seen| texts(seen).contains(&String::from("live")));
    assert_eq!(texts(&seen), ["live"]);

    server.send(json!({
        "v": 1, "type": "logEnd", "streamId": stream_id(1), "reason": "windowEnded",
    }));
    wait_until(|| logs.closed() == 1);
    logs.line(STREAM_TARGET, "web", "after the end");
    assert!(
        server
            .frames(1, Duration::from_millis(600))
            .iter()
            .all(|frame| frame["type"] != "logChunk")
    );
}

#[test]
fn a_source_that_ends_closes_its_stream_with_a_reason() {
    let server = FakeServer::start();
    let logs = FakeLogs::new();
    logs.line(STREAM_TARGET, "web", "bye");
    logs.end(STREAM_TARGET, SourceState::Finished);
    let _running = start_streaming(&server, &logs);
    server.connected();
    server.frame("hello");
    server.send(subscribe_frame(1, STREAM_TARGET, 300));
    let seen = frames_until(&server, |seen| {
        seen.iter().any(|frame| frame["type"] == "logEnd")
    });
    assert_eq!(texts(&seen), ["bye"]);
    let end = seen.last().unwrap();
    assert_eq!(end["streamId"], json!(stream_id(1)));
    assert_eq!(end["reason"], json!("finished"));
}

#[test]
fn a_refused_subscription_is_answered_with_the_reason_and_leaves_no_stream() {
    let server = FakeServer::start();
    let logs = FakeLogs::new();
    logs.refuse(OpenFailure::Denied(String::from("not allowed")));
    let _running = start_streaming(&server, &logs);
    server.connected();
    server.frame("hello");
    server.send(subscribe_frame(1, STREAM_TARGET, 300));
    let end = server.frame("logEnd");
    assert_eq!(end["reason"], json!("denied"));
    assert_eq!(end["message"], json!("not allowed"));
    server.send(subscribe_frame(2, "../../etc/passwd", 300));
    assert_eq!(server.frame("logEnd")["reason"], json!("error"));
    assert_eq!(logs.opens().len(), 1);
}

#[test]
fn a_connection_that_drops_takes_its_streams_with_it() {
    let server = FakeServer::start();
    let logs = FakeLogs::new();
    let _running = start_streaming(&server, &logs);
    server.connected();
    server.frame("hello");
    server.send(subscribe_frame(1, STREAM_TARGET, 300));
    wait_until(|| !logs.opens().is_empty());
    std::thread::sleep(Duration::from_millis(100));
    server.act(Action::Drop);
    server.connected();
    server.frame("hello");
    wait_until(|| logs.closed() == 1);
    logs.line(STREAM_TARGET, "web", "orphan");
    assert!(
        server
            .frames(1, Duration::from_millis(600))
            .iter()
            .all(|frame| frame["type"] != "logChunk")
    );
}

#[test]
fn a_flood_is_paced_batched_and_accounted_for() {
    let server = FakeServer::start();
    let logs = FakeLogs::new();
    for number in 0..600 {
        logs.line(STREAM_TARGET, "web", &format!("line {number}"));
    }
    let _running = start_streaming(&server, &logs);
    server.connected();
    server.frame("hello");
    server.send(subscribe_frame(1, STREAM_TARGET, 100));
    let started = Instant::now();
    let seen = frames_until(&server, |seen| {
        let delivered = texts(seen).len() as u64;
        let dropped: u64 = seen
            .iter()
            .filter_map(|frame| frame["dropped"]["count"].as_u64())
            .sum();
        delivered + dropped == 600
    });
    let chunks = seen
        .iter()
        .filter(|frame| frame["type"] == "logChunk")
        .count();
    assert!(
        chunks <= 6,
        "{chunks} chunks for one flood after {:?}",
        started.elapsed()
    );
    assert!(texts(&seen).len() <= 110, "the line rate was not respected");
}

#[test]
fn a_withdrawn_permission_ends_a_running_stream() {
    let server = FakeServer::start();
    let logs = FakeLogs::new();
    logs.line(STREAM_TARGET, "web", "visible");
    let _running = start_streaming(&server, &logs);
    server.connected();
    server.frame("hello");
    server.send(subscribe_frame(1, STREAM_TARGET, 300));
    frames_until(&server, |seen| texts(seen).len() == 1);
    logs.permit(false);
    let seen = frames_until(&server, |seen| {
        seen.iter().any(|frame| frame["type"] == "logEnd")
    });
    assert_eq!(seen.last().unwrap()["reason"], json!("denied"));
    wait_until(|| logs.closed() == 1);
}

const TINY_BENCHMARK: &str =
    r#"{"cases":["cpu","memory"],"threads":1,"cpuIterations":20000,"memoryBytes":1048576}"#;

fn granted_gate(config: &str) -> (tempfile::TempDir, Gate) {
    let (dir, gate) = testing::gate(Flags::default(), true, EngineState::Available);
    std::fs::write(dir.path().join(CONFIG_FILE), config).unwrap();
    (dir, gate)
}

fn answer_to(server: &FakeServer, number: usize, kind: &str, args: &Value) -> Value {
    server.send(command_frame(number, kind, args, 60));
    assert_eq!(server.frame("ack")["status"], "accepted");
    assert_eq!(server.frame("ack")["status"], "running");
    server.frame("result")
}

#[test]
fn a_benchmark_runs_once_over_the_channel_and_a_redelivery_only_repeats_the_answer() {
    let server = FakeServer::start();
    let state = tempfile::tempdir().unwrap();
    let (_dir, gate) = granted_gate("allow_benchmark = true\n");
    let executor = Arc::new(RunBenchmark::new(
        gate,
        LocalMeasure::new(state.path().to_path_buf()),
        ActiveRuns::default(),
    ));
    let _running = start_channel(&server, vec![executor]);
    server.connected();
    server.frame("hello");
    let args: Value = serde_json::from_str(TINY_BENCHMARK).unwrap();

    let result = answer_to(&server, 1, "runBenchmark", &args);
    assert_eq!(result["status"], "succeeded");
    let store = BenchmarkStore::new(state.path());
    let report = store.load(&id(1)).expect("the run stored its report");
    assert_eq!(report.cases.len(), 2);
    assert_eq!(
        result["output"]["benchmark"],
        serde_json::to_value(&report).unwrap(),
        "the numbers arrive with the result"
    );
    assert_eq!(result["output"]["benchmark"]["version"], 1);
    assert_eq!(result["output"]["benchmark"]["runId"], id(1));

    let mut again = command_frame(1, "runBenchmark", &args, 60);
    again["attempt"] = json!(2);
    server.send(again);
    assert_eq!(server.frame("ack")["status"], "accepted");
    assert_eq!(server.frame("ack")["status"], "running");
    let repeated = server.frame("result");
    assert_eq!(repeated["status"], "succeeded");
    assert_eq!(
        repeated["output"]["benchmark"],
        result["output"]["benchmark"]
    );
    assert_eq!(store.reports().len(), 1);

    let named = json!({"runId": id(1), "cases": ["cpu"], "threads": 1, "cpuIterations": 1000});
    assert_eq!(
        answer_to(&server, 2, "runBenchmark", &named)["status"],
        "succeeded"
    );
    assert_eq!(
        store.reports().len(),
        1,
        "a known run id never measures again"
    );
}

#[test]
fn a_benchmark_is_refused_with_the_effective_capability_and_leaves_nothing_behind() {
    let server = FakeServer::start();
    let state = tempfile::tempdir().unwrap();
    let (_dir, gate) = granted_gate("");
    let executor = Arc::new(RunBenchmark::new(
        gate,
        LocalMeasure::new(state.path().to_path_buf()),
        ActiveRuns::default(),
    ));
    let _running = start_channel(&server, vec![executor]);
    server.connected();
    server.frame("hello");
    let args: Value = serde_json::from_str(TINY_BENCHMARK).unwrap();
    let result = answer_to(&server, 1, "runBenchmark", &args);
    assert_eq!(result["status"], "denied");
    assert_eq!(result["error"]["code"], "capabilityMissing");
    assert!(BenchmarkStore::new(state.path()).reports().is_empty());
}

const LONG_BENCHMARK: &str = r#"{"cases":["cpu"],"threads":1,"cpuIterations":2000000000}"#;

fn wait_until_measuring(runs: &ActiveRuns, run_id: &str) {
    let deadline = Instant::now() + WAIT;
    while !runs.is_active(run_id) {
        assert!(Instant::now() < deadline, "the run never started measuring");
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn a_measuring_benchmark_is_cancelled_over_the_channel_and_both_commands_answer() {
    let server = FakeServer::start();
    let state = tempfile::tempdir().unwrap();
    let (_dir, gate) = granted_gate("allow_benchmark = true\n");
    let runs = ActiveRuns::default();
    let starter = Arc::new(RunBenchmark::new(
        gate.clone(),
        LocalMeasure::new(state.path().to_path_buf()),
        runs.clone(),
    ));
    let stopper = Arc::new(CancelBenchmark::new(gate, runs.clone()));
    let _running = start_channel(&server, vec![starter, stopper]);
    server.connected();
    server.frame("hello");

    let args: Value = serde_json::from_str(LONG_BENCHMARK).unwrap();
    server.send(command_frame(1, "runBenchmark", &args, 60));
    wait_until_measuring(&runs, &id(1));
    server.send(command_frame(
        2,
        "cancelBenchmark",
        &json!({"runId": id(1)}),
        60,
    ));

    let frames = frames_until(&server, |seen| {
        seen.iter()
            .filter(|frame| frame["type"] == "result")
            .count()
            == 2
    });
    let result_of = |number: usize| {
        frames
            .iter()
            .find(|frame| frame["type"] == "result" && frame["commandId"] == id(number))
            .unwrap_or_else(|| panic!("no result for command {number}: {frames:?}"))
    };
    assert_eq!(result_of(2)["status"], "succeeded");
    assert_eq!(result_of(1)["status"], "failed");
    assert_eq!(result_of(1)["error"]["code"], "benchmarkCancelled");
    let report = &result_of(1)["output"]["benchmark"];
    assert_eq!(report["status"], "cancelled");
    assert_eq!(report["runId"], id(1));
    assert!(!runs.is_active(&id(1)));
    let stored = BenchmarkStore::new(state.path()).load(&id(1)).unwrap();
    assert_eq!(*report, serde_json::to_value(&stored).unwrap());
}

#[test]
fn cancelling_a_run_that_is_not_measuring_is_unavailable_and_malformed_ids_fail() {
    let server = FakeServer::start();
    let (_dir, gate) = granted_gate("");
    let executor = Arc::new(CancelBenchmark::new(gate, ActiveRuns::default()));
    let _running = start_channel(&server, vec![executor]);
    server.connected();
    server.frame("hello");

    let unknown = answer_to(&server, 1, "cancelBenchmark", &json!({"runId": id(7)}));
    assert_eq!(unknown["status"], "unavailable");
    assert_eq!(unknown["error"]["code"], "benchmarkNotRunning");
    let malformed = answer_to(&server, 2, "cancelBenchmark", &json!({"runId": "../x"}));
    assert_eq!(malformed["status"], "failed");
    assert_eq!(malformed["error"]["code"], "invalidArguments");
}

struct RemovesEverything;

impl CleanupExecutor for RemovesEverything {
    fn probe(&mut self, _item: &Selection) -> Result<Probe, ExecError> {
        Ok(Probe::Present {
            in_use: false,
            estimated_bytes: Some(5),
        })
    }

    fn remove(&mut self, _item: &Selection) -> Result<Option<u64>, ExecError> {
        Ok(Some(5))
    }
}

struct LocalEngine;

impl Cleaner for LocalEngine {
    fn clean(
        &self,
        _authority: &Authority<'_>,
        request: &CleanupRequest,
        cancel: &AtomicBool,
    ) -> Result<Cleaned, Refusal> {
        engine::run(&mut RemovesEverything, request, cancel).map_err(Refusal::Invalid)
    }
}

fn cleanup_args(dry_run: bool) -> Value {
    json!({
        "items": [{"id": "docker/local/_/image/nginx", "kind": "image", "name": "nginx:1", "instance": "sha256:a"}],
        "dryRun": dry_run,
    })
}

#[test]
fn a_cleanup_reports_what_it_removed_over_the_channel() {
    let server = FakeServer::start();
    let (_dir, gate) = granted_gate("allow_cleanup = true\nallow_workload_management = true\n");
    let executor = Arc::new(Cleanup::new(gate, LocalEngine));
    let _running = start_channel(&server, vec![executor]);
    server.connected();
    server.frame("hello");

    let dry = answer_to(&server, 1, "cleanup", &cleanup_args(true));
    assert_eq!(dry["status"], "succeeded");
    let text = dry["output"]["logs"].as_str().unwrap().to_owned();
    assert!(
        text.contains("would remove: docker/local/_/image/nginx"),
        "{text}"
    );

    let done = answer_to(&server, 2, "cleanup", &cleanup_args(false));
    assert_eq!(done["status"], "succeeded");
    let text = done["output"]["logs"].as_str().unwrap().to_owned();
    assert!(
        text.contains("removed: docker/local/_/image/nginx"),
        "{text}"
    );
    assert!(text.contains("1 removed (5 bytes reclaimed)"), "{text}");
    assert_eq!(
        done["output"]["cleanup"],
        json!({
            "dryRun": false,
            "results": [{
                "id": "docker/local/_/image/nginx",
                "status": "removed",
                "attempts": 1,
                "retryable": false,
                "estimatedBytes": 5,
                "reclaimedBytes": 5,
            }],
        }),
        "the typed outcome states the freed bytes per item"
    );
    assert_eq!(dry["output"]["cleanup"]["dryRun"], true);
    assert_eq!(
        dry["output"]["cleanup"]["results"][0]["status"],
        "wouldRemove"
    );
}

struct OwnVolume(String);

impl OwnVolume {
    fn docker(args: &[&str]) -> bool {
        std::process::Command::new("docker")
            .args(args)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }

    fn with_data(megabytes: u64) -> Self {
        let name = format!("ns-wp16c-{}-blob", std::process::id());
        let image = std::env::var("NODESTATS_TEST_DOCKER_IMAGE")
            .unwrap_or_else(|_| String::from("node:22.23.2-alpine"));
        let volume = Self(name.clone());
        assert!(Self::docker(&[
            "volume",
            "create",
            "--label",
            "nodestats.wp16c=control",
            &name
        ]));
        assert!(Self::docker(&[
            "run",
            "--rm",
            "--pull",
            "never",
            "-v",
            &format!("{name}:/data"),
            &image,
            "sh",
            "-c",
            &format!("head -c {} /dev/zero > /data/blob", megabytes * 1_000_000),
        ]));
        volume
    }

    fn exists(&self) -> bool {
        Self::docker(&["volume", "inspect", &self.0])
    }
}

impl Drop for OwnVolume {
    fn drop(&mut self) {
        Self::docker(&["volume", "rm", "-f", &self.0]);
    }
}

#[test]
#[ignore = "creates a labeled volume on the local Docker daemon and removes it again"]
fn a_real_docker_cleanup_states_the_measured_size_over_the_channel() {
    let volume = OwnVolume::with_data(3);
    let name = volume.0.clone();
    let server = FakeServer::start();
    let (_dir, gate) = granted_gate("allow_cleanup = true\nallow_workload_management = true\n");
    let executor = Arc::new(Cleanup::new(gate, DockerCleaner));
    let _running = start_channel(&server, vec![executor]);
    server.connected();
    server.frame("hello");
    let args = |dry_run: bool| {
        json!({
            "items": [{
                "id": format!("docker/local/_/volume/{name}"),
                "kind": "volume",
                "name": name,
                "instance": name,
            }],
            "dryRun": dry_run,
        })
    };

    let dry = answer_to(&server, 1, "cleanup", &args(true));
    assert_eq!(dry["status"], "succeeded", "{dry}");
    assert_eq!(
        dry["output"]["cleanup"]["results"][0]["status"],
        "wouldRemove"
    );
    assert!(volume.exists(), "a dry run removes nothing");

    let done = answer_to(&server, 2, "cleanup", &args(false));
    assert_eq!(done["status"], "succeeded", "{done}");
    let result = &done["output"]["cleanup"]["results"][0];
    assert_eq!(result["status"], "removed");
    let freed = result["reclaimedBytes"].as_u64().expect("a measured size");
    assert!(
        (2_900_000..=3_100_000).contains(&freed),
        "the volume held 3 MB: {freed}"
    );
    assert!(!volume.exists());
}

#[test]
fn a_cleanup_is_refused_by_effective_capability_and_malformed_selections_are_failed() {
    let server = FakeServer::start();
    let (_dir, gate) = granted_gate("allow_cleanup = true\n");
    let executor = Arc::new(Cleanup::new(gate, DockerCleaner));
    let _running = start_channel(&server, vec![executor]);
    server.connected();
    server.frame("hello");

    let refused = answer_to(&server, 1, "cleanup", &cleanup_args(false));
    assert_eq!(refused["status"], "denied");
    assert_eq!(refused["error"]["code"], "capabilityMissing");

    let malformed = answer_to(&server, 2, "cleanup", &json!({"items": [], "prune": true}));
    assert_eq!(malformed["status"], "failed");
    assert_eq!(malformed["error"]["code"], "invalidArguments");
}
