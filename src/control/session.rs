//! One connection of the control channel, from `hello` to the close.
//!
//! A session sends `hello` with the capability report and the resume lists, waits for `welcome`,
//! and then serves a single loop: read a frame with a short timeout, hand commands to the
//! [`Dispatcher`], send the acknowledgements and results the [`Ledger`] owes, keep the heartbeat,
//! and report capability changes. Everything the session sends is paced by a [`SendBudget`], so a
//! reconnect with many owed results never trips the rate limit of the server.

use super::{
    backoff::Guidance,
    capability_feed::{CapabilitySource, ReportSchedule},
    dispatch::{Dispatcher, Disposition},
    ledger::{Ledger, Phase, Step},
    log_stream::{LogOpener, StreamSet},
    outcome::{Outcome, Squeeze},
    payload::MAX_ITEM_MESSAGE_CHARS,
    send_budget::SendBudget,
    server_clock::ServerClock,
    stop::StopSignal,
    transport::Socket,
    tuning::Tuning,
    wire::{
        AckStatus, AgentMessage, DecodeError, EncodeError, FEATURE_BENCHMARK_NETWORK,
        FEATURE_BENCHMARK_STORAGE, FEATURE_BENCHMARK_VOLUME, FEATURE_CLEANUP_BUNDLES,
        FEATURE_LOG_STREAM, FEATURE_PROCESS_ACTION, FEATURE_PROCESS_DETAILS,
        FEATURE_STARTUP_ITEM_ACTION, MAX_LOG_CHARS, ServerError, ServerMessage, Welcome,
        close_code, decode, encode,
    },
};
use crate::benchmark::ChannelLink;
use std::{
    collections::HashMap,
    fmt,
    io::ErrorKind,
    sync::Arc,
    time::{Duration, Instant},
};
use tungstenite::{
    Error, Message,
    protocol::{CloseFrame, frame::coding::CloseCode},
};

const LONGEST_HEARTBEAT: Duration = Duration::from_secs(120);
const LONGEST_HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(600);
const SQUEEZE_LADDER: [Squeeze; 5] = [
    Squeeze {
        log_chars: MAX_LOG_CHARS,
        message_chars: MAX_ITEM_MESSAGE_CHARS,
        typed: true,
    },
    Squeeze {
        log_chars: 6_000,
        message_chars: 120,
        typed: true,
    },
    Squeeze {
        log_chars: 2_000,
        message_chars: 0,
        typed: true,
    },
    Squeeze {
        log_chars: 500,
        message_chars: 0,
        typed: true,
    },
    Squeeze {
        log_chars: 500,
        message_chars: 0,
        typed: false,
    },
];
const LONGEST_SERVER_TEXT: usize = 200;
const RESULT_TOO_LARGE: &str = "resultTooLarge";

/// Tells the session whether the control channel is switched on right now.
pub(crate) type EnabledSwitch = Arc<dyn Fn() -> bool + Send + Sync>;

/// Everything a session needs from the agent and shares across reconnects.
pub(crate) struct Environment {
    pub(crate) ledger: Arc<Ledger>,
    pub(crate) dispatcher: Dispatcher,
    pub(crate) capabilities: Arc<dyn CapabilitySource>,
    pub(crate) tuning: Tuning,
    pub(crate) stop: StopSignal,
    pub(crate) enabled: EnabledSwitch,
    /// Opens the log sources of `logSubscribe`. Without it the agent does not offer log streams.
    pub(crate) logs: Option<Arc<dyn LogOpener>>,
    /// Whether the channel is connected, which a long benchmark run watches.
    pub(crate) link: ChannelLink,
}

/// Why a session ended.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum EndReason {
    /// The agent shuts down.
    Stopped,
    /// The control channel was switched off.
    Disabled,
    /// The server closed the connection, with the close code when it sent one.
    ClosedByServer(Option<u16>),
    /// The network failed or the server stopped answering.
    Lost(String),
    /// The server broke the protocol.
    Violation(String),
    /// The server speaks another protocol version.
    Unsupported(String),
}

impl fmt::Display for EndReason {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Stopped => formatter.write_str("the agent is stopping"),
            Self::Disabled => formatter.write_str("the control channel was switched off"),
            Self::ClosedByServer(Some(code)) => write!(formatter, "the server closed it ({code})"),
            Self::ClosedByServer(None) => formatter.write_str("the server closed it"),
            Self::Lost(reason) | Self::Violation(reason) | Self::Unsupported(reason) => {
                formatter.write_str(reason)
            }
        }
    }
}

/// The result of one session.
#[derive(Debug)]
pub(crate) struct Ended {
    pub(crate) reason: EndReason,
    /// Whether the server answered `hello` with `welcome`.
    pub(crate) welcomed: bool,
    /// The reconnect guidance of the last `welcome`.
    pub(crate) guidance: Option<Guidance>,
    /// How long the connection lived after the handshake.
    pub(crate) lasted: Duration,
}

/// Runs one session over `socket` until it ends and closes the socket. `on_welcome` is called once
/// the server accepted the connection, before the first command can arrive.
pub(crate) fn run(
    socket: Socket,
    environment: &Environment,
    on_welcome: &mut dyn FnMut(),
) -> Ended {
    let started = Instant::now();
    let mut session = Session {
        socket,
        environment,
    };
    let (reason, guidance, welcomed) = match session.establish() {
        Ok(link) => {
            let guidance = link.guidance;
            on_welcome();
            (session.serve(link), Some(guidance), true)
        }
        Err(reason) => (reason, None, false),
    };
    session.close(&reason);
    Ended {
        reason,
        welcomed,
        guidance,
        lasted: started.elapsed(),
    }
}

struct Session<'a> {
    socket: Socket,
    environment: &'a Environment,
}

/// The state of a connection after `welcome`.
struct Link {
    clock: ServerClock,
    max_inflight: usize,
    guidance: Guidance,
    heartbeat_interval: Duration,
    heartbeat_timeout: Duration,
    announced: HashMap<String, Phase>,
    streams: StreamSet,
    schedule: ReportSchedule,
    budget: SendBudget,
    last_inbound: Instant,
    next_ping: Instant,
    next_check: Instant,
}

enum Incoming {
    Text(String),
    Control,
    Idle,
    Closed(Option<u16>),
    Lost(String),
    Violation(String),
}

impl Session<'_> {
    fn establish(&mut self) -> Result<Link, EndReason> {
        let environment = self.environment;
        let report = environment.capabilities.report();
        let mut features = Vec::new();
        if environment.logs.is_some() {
            features.push(FEATURE_LOG_STREAM);
        }
        features.push(FEATURE_CLEANUP_BUNDLES);
        if environment
            .dispatcher
            .kinds()
            .contains(&super::executors::process::ACTION_KIND)
        {
            features.push(FEATURE_PROCESS_ACTION);
        }
        if environment
            .dispatcher
            .kinds()
            .contains(&super::executors::benchmark::KIND)
        {
            features.push(FEATURE_BENCHMARK_VOLUME);
            features.push(FEATURE_BENCHMARK_STORAGE);
            features.push(FEATURE_BENCHMARK_NETWORK);
        }
        if environment
            .dispatcher
            .kinds()
            .contains(&super::executors::startup::KIND)
        {
            features.push(FEATURE_STARTUP_ITEM_ACTION);
        }
        if environment
            .dispatcher
            .kinds()
            .contains(&super::executors::process_details::KIND)
        {
            features.push(FEATURE_PROCESS_DETAILS);
        }
        let hello = AgentMessage::Hello {
            agent_version: env!("CARGO_PKG_VERSION"),
            capabilities: Some(report.clone()),
            resume: environment.ledger.resume(),
            features,
        };
        self.send(&hello).map_err(EndReason::Lost)?;
        let deadline = Instant::now() + environment.tuning.welcome_timeout;
        loop {
            if environment.stop.is_set() {
                return Err(EndReason::Stopped);
            }
            match self.poll() {
                Incoming::Text(text) => match decode(&text) {
                    Ok(ServerMessage::Welcome(welcome)) => {
                        return Ok(self.link(&welcome, &report));
                    }
                    Ok(ServerMessage::Error(error)) => log_server_error(&error),
                    Ok(
                        ServerMessage::Pong(_)
                        | ServerMessage::Stored(_)
                        | ServerMessage::Command(_)
                        | ServerMessage::LogSubscribe(_)
                        | ServerMessage::LogEnd(_)
                        | ServerMessage::Unknown(_),
                    ) => {}
                    Err(DecodeError::UnsupportedVersion(version)) => {
                        return Err(EndReason::Unsupported(format!(
                            "the server speaks protocol version {version}"
                        )));
                    }
                    Err(error) => {
                        eprintln!("Control channel: ignored a malformed message ({error}).")
                    }
                },
                Incoming::Closed(code) => return Err(EndReason::ClosedByServer(code)),
                Incoming::Lost(reason) => return Err(EndReason::Lost(reason)),
                Incoming::Violation(reason) => return Err(EndReason::Violation(reason)),
                Incoming::Control | Incoming::Idle => {}
            }
            if Instant::now() >= deadline {
                return Err(EndReason::Lost(String::from(
                    "the server did not answer hello",
                )));
            }
        }
    }

    fn link(&self, welcome: &Welcome, report: &serde_json::Value) -> Link {
        let now = Instant::now();
        let tuning = self.environment.tuning;
        let heartbeat_interval = Duration::from_millis(welcome.heartbeat_interval_ms)
            .clamp(tuning.min_heartbeat, LONGEST_HEARTBEAT);
        let heartbeat_timeout = Duration::from_millis(welcome.heartbeat_timeout_ms)
            .clamp(heartbeat_interval * 2, LONGEST_HEARTBEAT_TIMEOUT);
        let mut schedule = ReportSchedule::new();
        schedule.mark_sent(report, now);
        let announced = self
            .environment
            .ledger
            .finished_ids()
            .into_iter()
            .map(|id| (id, Phase::Running))
            .collect();
        let mut budget = SendBudget::standard(now);
        budget.take(now);
        Link {
            clock: ServerClock::new(welcome.server_time, now),
            max_inflight: welcome.limits.max_inflight_commands.max(1),
            guidance: Guidance::from(welcome.reconnect),
            heartbeat_interval,
            heartbeat_timeout,
            announced,
            streams: StreamSet::new(self.environment.logs.clone()),
            schedule,
            budget,
            last_inbound: now,
            next_ping: now + heartbeat_interval,
            next_check: now + tuning.capability_check,
        }
    }

    fn serve(&mut self, mut link: Link) -> EndReason {
        loop {
            if self.environment.stop.is_set() {
                return EndReason::Stopped;
            }
            let now = Instant::now();
            match self.poll() {
                Incoming::Text(text) => {
                    if let Some(reason) = self.receive(&text, &mut link, now) {
                        return reason;
                    }
                }
                Incoming::Control => link.last_inbound = now,
                Incoming::Idle => {}
                Incoming::Closed(code) => return EndReason::ClosedByServer(code),
                Incoming::Lost(reason) => return EndReason::Lost(reason),
                Incoming::Violation(reason) => return EndReason::Violation(reason),
            }
            if let Some(reason) = self.tick(&mut link, Instant::now()) {
                return reason;
            }
        }
    }

    fn receive(&mut self, text: &str, link: &mut Link, now: Instant) -> Option<EndReason> {
        link.last_inbound = now;
        match decode(text) {
            Ok(ServerMessage::Pong(pong)) => {
                if pong.resync {
                    link.schedule.resync();
                    link.next_check = now;
                }
            }
            Ok(ServerMessage::Stored(stored)) => {
                self.environment.ledger.mark_stored(&stored.command_id)
            }
            Ok(ServerMessage::Command(command)) => {
                let id = command.id.clone();
                let disposition = self.environment.dispatcher.handle(
                    command,
                    &link.clock,
                    link.max_inflight,
                    now,
                );
                if disposition == Disposition::Replayed {
                    link.announced.remove(&id);
                }
            }
            Ok(ServerMessage::LogSubscribe(subscribe)) => {
                link.streams.subscribe(subscribe, &link.clock, now);
            }
            Ok(ServerMessage::LogEnd(end)) => link.streams.cancel(&end.stream_id),
            Ok(ServerMessage::Error(error)) => log_server_error(&error),
            Ok(ServerMessage::Welcome(_) | ServerMessage::Unknown(_)) => {}
            Err(DecodeError::UnsupportedVersion(version)) => {
                return Some(EndReason::Unsupported(format!(
                    "the server speaks protocol version {version}"
                )));
            }
            Err(error) => eprintln!("Control channel: ignored a malformed message ({error})."),
        }
        None
    }

    fn tick(&mut self, link: &mut Link, now: Instant) -> Option<EndReason> {
        if let Err(reason) = self.flush_owed(link, now) {
            return Some(EndReason::Lost(reason));
        }
        if let Err(reason) = self.flush_streams(link, now) {
            return Some(EndReason::Lost(reason));
        }
        if now.saturating_duration_since(link.last_inbound) >= link.heartbeat_timeout {
            return Some(EndReason::Lost(String::from(
                "the server stopped answering the heartbeat",
            )));
        }
        if now >= link.next_ping {
            link.next_ping = now + link.heartbeat_interval;
            link.budget.take(now);
            let ping = AgentMessage::Ping {
                policy_revision: self.environment.capabilities.policy_revision(),
            };
            if let Err(reason) = self.send(&ping) {
                return Some(EndReason::Lost(reason));
            }
        }
        if now >= link.next_check {
            link.next_check = now + self.environment.tuning.capability_check;
            if !(self.environment.enabled)() {
                return Some(EndReason::Disabled);
            }
            link.announced
                .retain(|id, _| self.environment.ledger.has_id(id));
            if let Err(reason) = self.report_capabilities(link, now) {
                return Some(EndReason::Lost(reason));
            }
        }
        None
    }

    fn report_capabilities(&mut self, link: &mut Link, now: Instant) -> Result<(), String> {
        let report = self.environment.capabilities.report();
        if !link.schedule.is_due(&report, now) || !link.budget.try_take(now) {
            return Ok(());
        }
        self.send(&AgentMessage::Capabilities {
            capabilities: report.clone(),
        })?;
        link.schedule.mark_sent(&report, now);
        Ok(())
    }

    fn flush_owed(&mut self, link: &mut Link, now: Instant) -> Result<(), String> {
        for owed in self.environment.ledger.owed(&link.announced) {
            for (phase, step) in owed.steps {
                if !link.budget.try_take(now) {
                    return Ok(());
                }
                self.send_step(&owed.command_id, &step)?;
                link.announced.insert(owed.command_id.clone(), phase);
            }
        }
        Ok(())
    }

    fn flush_streams(&mut self, link: &mut Link, now: Instant) -> Result<(), String> {
        for frame in link.streams.collect(now, &mut link.budget) {
            self.write(frame)?;
        }
        Ok(())
    }

    fn send_step(&mut self, command_id: &str, step: &Step) -> Result<(), String> {
        match step {
            Step::Accepted => self.send(&AgentMessage::Ack {
                command_id: command_id.to_owned(),
                status: AckStatus::Accepted,
            }),
            Step::Running => self.send(&AgentMessage::Ack {
                command_id: command_id.to_owned(),
                status: AckStatus::Running,
            }),
            Step::Result(outcome) => {
                eprintln!("Control command {command_id} {}.", outcome.summary());
                let frame =
                    encode_result(command_id, outcome).map_err(|error| error.to_string())?;
                self.write(frame)
            }
        }
    }

    fn send(&mut self, message: &AgentMessage) -> Result<(), String> {
        let frame = encode(message).map_err(|error| error.to_string())?;
        self.write(frame)
    }

    fn write(&mut self, frame: String) -> Result<(), String> {
        self.socket
            .send(Message::text(frame))
            .map_err(|error| format!("the message could not be sent: {error}"))
    }

    fn poll(&mut self) -> Incoming {
        match self.socket.read() {
            Ok(Message::Text(text)) => Incoming::Text(text.as_str().to_owned()),
            Ok(Message::Close(frame)) => Incoming::Closed(frame.map(|frame| u16::from(frame.code))),
            Ok(Message::Binary(_)) => {
                Incoming::Violation(String::from("the server sent a binary message"))
            }
            Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) => Incoming::Control,
            Err(Error::Io(error))
                if matches!(
                    error.kind(),
                    ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                ) =>
            {
                Incoming::Idle
            }
            Err(Error::ConnectionClosed | Error::AlreadyClosed) => {
                Incoming::Lost(String::from("the connection was closed"))
            }
            Err(error @ (Error::Capacity(_) | Error::Protocol(_) | Error::Utf8(_))) => {
                Incoming::Violation(error.to_string())
            }
            Err(error) => Incoming::Lost(error.to_string()),
        }
    }

    fn close(&mut self, reason: &EndReason) {
        let (code, text, wait_for_peer) = match reason {
            EndReason::Stopped => (close_code::NORMAL, "The agent is stopping", true),
            EndReason::Disabled => (
                close_code::NORMAL,
                "The control channel was switched off",
                true,
            ),
            EndReason::Violation(_) => (close_code::PROTOCOL_ERROR, "Protocol error", false),
            EndReason::Unsupported(_) => (
                close_code::PROTOCOL_ERROR,
                "Unsupported protocol version",
                false,
            ),
            EndReason::ClosedByServer(_) => {
                let _ = self.socket.flush();
                return;
            }
            EndReason::Lost(_) => return,
        };
        let frame = CloseFrame {
            code: CloseCode::from(code),
            reason: text.into(),
        };
        if self.socket.close(Some(frame)).is_err() {
            return;
        }
        let _ = self.socket.flush();
        if wait_for_peer {
            self.await_peer_close();
        }
    }

    /// Reads until the server completed the close handshake or the grace period is over. After a
    /// read error the socket is never read again, its buffers are in an undefined state.
    fn await_peer_close(&mut self) {
        let deadline = Instant::now() + self.environment.tuning.close_grace;
        while Instant::now() < deadline {
            match self.socket.read() {
                Err(Error::Io(error))
                    if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                Ok(_) => {}
                Err(_) => return,
            }
        }
    }
}

fn result_message(command_id: &str, outcome: &Outcome) -> AgentMessage {
    AgentMessage::Result {
        command_id: command_id.to_owned(),
        status: outcome.status,
        output: outcome.output.clone(),
        error: outcome.failure.clone(),
    }
}

/// Encodes a result, shortening the log excerpt, then the item messages of a typed cleanup report
/// and last the typed payloads themselves until the frame fits the size limit.
fn encode_result(command_id: &str, outcome: &Outcome) -> Result<String, EncodeError> {
    for squeeze in SQUEEZE_LADDER {
        let shortened = outcome.clone().squeezed(squeeze);
        if let Ok(frame) = encode(&result_message(command_id, &shortened)) {
            return Ok(frame);
        }
    }
    encode(&result_message(
        command_id,
        &Outcome::failed(RESULT_TOO_LARGE, "The result does not fit into one message"),
    ))
}

fn log_server_error(error: &ServerError) {
    let message: String = error.message.chars().take(LONGEST_SERVER_TEXT).collect();
    let code: String = error.code.chars().take(LONGEST_SERVER_TEXT).collect();
    eprintln!("Control channel: the server reported {code} ({message}).");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::control::{
        payload::{CleanupReport, ItemReport, ItemStatus},
        wire::MAX_FRAME_BYTES,
    };
    use serde_json::{Value, json};

    const COMMAND_ID: &str = "00000000-0000-4000-8000-000000000001";

    fn item(number: usize, id_chars: usize, message_chars: usize) -> ItemReport {
        ItemReport {
            id: format!("{number:03}{}", "i".repeat(id_chars)),
            status: ItemStatus::Failed,
            attempts: 1,
            retryable: true,
            estimated_bytes: Some(1_000),
            reclaimed_bytes: None,
            message: Some("m".repeat(message_chars)),
        }
    }

    fn report(id_chars: usize, message_chars: usize) -> CleanupReport {
        let results = (0..64)
            .map(|number| item(number, id_chars, message_chars))
            .collect();
        CleanupReport::new(false, results).expect("within the schema maximum")
    }

    fn frame_of(outcome: &Outcome) -> Value {
        let frame = encode_result(COMMAND_ID, outcome).expect("a result always fits");
        assert!(frame.len() <= MAX_FRAME_BYTES, "{} bytes", frame.len());
        serde_json::from_str(&frame).unwrap()
    }

    #[test]
    fn a_small_typed_result_travels_untouched() {
        let outcome = Outcome::succeeded_with_logs("done".into())
            .with_benchmark(json!({"version": 1, "status": "completed"}))
            .with_cleanup(report(20, 40));
        let frame = frame_of(&outcome);
        assert_eq!(frame["output"]["logs"], "done");
        assert_eq!(frame["output"]["benchmark"]["status"], "completed");
        assert_eq!(
            frame["output"]["cleanup"]["results"][0]["message"],
            "m".repeat(40)
        );
    }

    #[test]
    fn long_texts_are_shortened_before_the_typed_report_is_given_up() {
        let outcome =
            Outcome::succeeded_with_logs("é".repeat(MAX_LOG_CHARS)).with_cleanup(report(400, 300));
        let frame = frame_of(&outcome);
        let results = frame["output"]["cleanup"]["results"].as_array().unwrap();
        assert_eq!(results.len(), 64, "no item is dropped");
        assert!(
            results
                .iter()
                .all(|result| result["id"].as_str().unwrap().len() == 403),
            "no id is cut"
        );
        assert_eq!(results[0]["message"].as_str().map(str::len), Some(120));
        assert_eq!(
            frame["output"]["logs"]
                .as_str()
                .map(|logs| logs.chars().count()),
            Some(6_000)
        );
    }

    #[test]
    fn a_report_that_cannot_fit_even_without_messages_is_dropped_and_the_text_stays() {
        let outcome = Outcome::failed("cleanupFailed", "1 failed").with_cleanup(report(1_000, 300));
        let frame = frame_of(&outcome);
        assert!(frame["output"].get("cleanup").is_none());
        assert_eq!(frame["error"]["code"], "cleanupFailed");

        let with_text = Outcome::succeeded_with_logs("Cleanup: 64 failed".into())
            .with_cleanup(report(1_000, 300));
        let frame = frame_of(&with_text);
        assert!(frame["output"].get("cleanup").is_none());
        assert_eq!(frame["output"]["logs"], "Cleanup: 64 failed");
    }

    #[test]
    fn a_benchmark_report_keeps_its_place_next_to_the_longest_log() {
        let outcome = Outcome::succeeded_with_logs("l".repeat(MAX_LOG_CHARS))
            .with_benchmark(json!({"version": 1, "cases": vec!["x".repeat(100); 20]}));
        let frame = frame_of(&outcome);
        assert_eq!(frame["output"]["benchmark"]["version"], 1);
    }
}
