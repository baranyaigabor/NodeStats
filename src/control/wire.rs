//! The messages of the control channel, protocol version 1.
//!
//! The source of truth is `docs/spec/control-protocol.md` and `shared/src/monitor-control.ts`.
//! Every message is a JSON object with an envelope `{ "v": 1, "type": "<type>", ... }` in one text
//! frame of at most [`MAX_FRAME_BYTES`] bytes. Server messages of an unknown type decode to
//! [`ServerMessage::Unknown`] so a newer server never breaks an older agent.

use super::outcome::{Failure, Output, ResultStatus};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;
use time::OffsetDateTime;

/// The only protocol version this agent speaks.
pub(crate) const PROTOCOL_VERSION: u8 = 1;
/// The WebSocket subprotocol that selects version 1.
pub(crate) const SUBPROTOCOL: &str = "nodestats.control.v1";
/// The path of the control endpoint below the server origin.
pub(crate) const CONTROL_PATH: &str = "/api/monitor/control";
/// The largest text frame in bytes, in both directions.
pub(crate) const MAX_FRAME_BYTES: usize = 65_536;
/// The most in-flight command ids `hello.resume` may list.
pub(crate) const MAX_RESUME_INFLIGHT: usize = 16;
/// The most unconfirmed result ids `hello.resume` may list.
pub(crate) const MAX_RESUME_UNCONFIRMED: usize = 64;
/// The longest log excerpt in characters.
pub(crate) const MAX_LOG_CHARS: usize = 12_000;
/// The longest error code in characters.
pub(crate) const MAX_ERROR_CODE_CHARS: usize = 64;
/// The longest error message in characters.
pub(crate) const MAX_ERROR_MESSAGE_CHARS: usize = 512;
/// The optional extension of version 1 that streams the logs of a workload.
pub(crate) const FEATURE_LOG_STREAM: &str = "logStream.v1";
/// The optional extension of version 1 that executes cleanup jobs in dependency order for bundles.
pub(crate) const FEATURE_CLEANUP_BUNDLES: &str = "cleanupBundles.v1";
/// The optional extension of version 1 that supports `processAction`.
pub(crate) const FEATURE_PROCESS_ACTION: &str = "processAction.v1";
/// Listed when the agent runs the benchmark's disk test on a chosen volume (`runBenchmark` with `volume`).
pub(crate) const FEATURE_BENCHMARK_VOLUME: &str = "benchmarkVolume.v1";
/// The feature of an agent whose volume test is the storage test `volume-2` and takes its presets.
pub(crate) const FEATURE_BENCHMARK_STORAGE: &str = "benchmarkStorage.v1";
/// Listed when the agent runs the network speed test (`runBenchmark` with `mode: network`).
pub(crate) const FEATURE_BENCHMARK_NETWORK: &str = "benchmarkNetwork.v1";
/// The optional extension of version 1 that supports `startupItemAction`.
pub(crate) const FEATURE_STARTUP_ITEM_ACTION: &str = "startupItemAction.v1";
/// The optional extension of version 1 that supports `processDetails`.
pub(crate) const FEATURE_PROCESS_DETAILS: &str = "processDetails.v1";

/// Application close codes of the control channel and the standard ones the agent reacts to.
pub(crate) mod close_code {
    /// The agent closes on purpose.
    pub(crate) const NORMAL: u16 = 1000;
    /// The agent closes because the other side broke the protocol.
    pub(crate) const PROTOCOL_ERROR: u16 = 1002;
    /// The node credential was rotated or the node deleted.
    pub(crate) const CREDENTIAL_REVOKED: u16 = 4401;
    /// A newer connection of the same node took over.
    pub(crate) const REPLACED: u16 = 4409;
    /// The server does not speak the version the agent sent.
    pub(crate) const UNSUPPORTED_VERSION: u16 = 4426;
}

/// Receipt of a command.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AckStatus {
    /// The command was validated and queued locally.
    Accepted,
    /// The execution started.
    Running,
}

/// Commands the agent still holds or has not delivered results for.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub(crate) struct Resume {
    pub(crate) inflight: Vec<String>,
    pub(crate) unconfirmed: Vec<String>,
}

/// A message the agent sends.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum AgentMessage {
    /// The first message of every connection.
    #[serde(rename_all = "camelCase")]
    Hello {
        agent_version: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        capabilities: Option<Value>,
        resume: Resume,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        features: Vec<&'static str>,
    },
    /// The capability report after a change, a resync request or an hour without one.
    Capabilities { capabilities: Value },
    /// The heartbeat.
    #[serde(rename_all = "camelCase")]
    Ping { policy_revision: String },
    /// The receipt of a command.
    #[serde(rename_all = "camelCase")]
    Ack {
        command_id: String,
        status: AckStatus,
    },
    /// The final outcome of a command.
    #[serde(rename_all = "camelCase")]
    Result {
        command_id: String,
        status: ResultStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        output: Option<Box<Output>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<Failure>,
    },
    /// A batch of lines of an open log stream.
    #[serde(rename_all = "camelCase")]
    LogChunk {
        stream_id: String,
        records: Vec<LogRecord>,
        #[serde(skip_serializing_if = "Option::is_none")]
        dropped: Option<Dropped>,
    },
    /// The agent ends a log stream by itself.
    #[serde(rename_all = "camelCase")]
    LogEnd {
        stream_id: String,
        reason: StreamEnd,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
}

/// Which pipe of the workload a log line came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LogChannel {
    /// The standard output.
    Stdout,
    /// The standard error.
    Stderr,
}

/// One line of a log stream.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct LogRecord {
    pub(crate) source: String,
    pub(crate) timestamp: String,
    pub(crate) text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) stream: Option<LogChannel>,
    /// Set when the text is only the beginning of the line.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) truncated: Option<bool>,
}

/// The lines the agent skipped itself since the previous chunk.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Dropped {
    pub(crate) count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) source: Option<String>,
}

/// Why the agent ends a log stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum StreamEnd {
    /// The source finished.
    Finished,
    /// The source vanished.
    SourceGone,
    /// The local policy denies reading it.
    Denied,
    /// The engine cannot stream it.
    Unsupported,
    /// Reading failed.
    Error,
}

#[derive(Serialize)]
struct Frame<'a> {
    v: u8,
    #[serde(flatten)]
    message: &'a AgentMessage,
}

/// Why an agent message could not be encoded.
#[derive(Debug)]
pub(crate) enum EncodeError {
    /// The message is not serializable.
    Serialize(serde_json::Error),
    /// The frame exceeds [`MAX_FRAME_BYTES`].
    TooLarge(usize),
}

impl fmt::Display for EncodeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Serialize(error) => {
                write!(formatter, "the message cannot be serialized: {error}")
            }
            Self::TooLarge(size) => write!(
                formatter,
                "the message is {size} bytes and exceeds the {MAX_FRAME_BYTES} byte limit"
            ),
        }
    }
}

/// Serializes `message` into one text frame, enforcing the size limit.
pub(crate) fn encode(message: &AgentMessage) -> Result<String, EncodeError> {
    let frame = serde_json::to_string(&Frame {
        v: PROTOCOL_VERSION,
        message,
    })
    .map_err(EncodeError::Serialize)?;
    if frame.len() > MAX_FRAME_BYTES {
        return Err(EncodeError::TooLarge(frame.len()));
    }
    Ok(frame)
}

/// The reconnect guidance of the server.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Reconnect {
    pub(crate) min_delay_ms: u64,
    pub(crate) max_delay_ms: u64,
    pub(crate) multiplier: f64,
    pub(crate) jitter_ratio: f64,
}

/// The limits the server announces.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Limits {
    pub(crate) max_inflight_commands: usize,
}

/// The reply to `hello`: it means the hello is fully applied.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Welcome {
    pub(crate) connection_id: String,
    #[serde(with = "time::serde::rfc3339")]
    pub(crate) server_time: OffsetDateTime,
    pub(crate) heartbeat_interval_ms: u64,
    pub(crate) heartbeat_timeout_ms: u64,
    pub(crate) reconnect: Reconnect,
    pub(crate) limits: Limits,
}

/// The reply to `ping`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Pong {
    #[serde(default)]
    pub(crate) resync: bool,
}

/// The confirmation that a result is persisted.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Stored {
    pub(crate) command_id: String,
}

/// A problem the server reports.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServerError {
    pub(crate) code: String,
    #[serde(default)]
    pub(crate) message: String,
    pub(crate) command_id: Option<String>,
}

/// A command for the agent.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommandRequest {
    pub(crate) id: String,
    pub(crate) kind: String,
    #[serde(default)]
    pub(crate) args: Value,
    #[serde(with = "time::serde::rfc3339")]
    pub(crate) issued_at: OffsetDateTime,
    #[serde(with = "time::serde::rfc3339")]
    pub(crate) expires_at: OffsetDateTime,
    pub(crate) timeout_ms: u64,
    pub(crate) attempt: u32,
    #[serde(default)]
    pub(crate) request_id: Option<String>,
}

/// The limits the server sets for one log stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StreamLimits {
    pub(crate) max_lines_per_second: u32,
    pub(crate) max_bytes_per_second: u32,
    pub(crate) max_chunk_records: usize,
    pub(crate) max_line_chars: usize,
}

/// The request to start a read-only stream of one workload.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LogSubscribe {
    pub(crate) stream_id: String,
    pub(crate) target: String,
    #[serde(default)]
    pub(crate) tail: u32,
    #[serde(with = "time::serde::rfc3339")]
    pub(crate) expires_at: OffsetDateTime,
    pub(crate) limits: StreamLimits,
}

/// The order to stop one log stream.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServerLogEnd {
    pub(crate) stream_id: String,
    #[serde(default)]
    pub(crate) reason: String,
}

/// A message the server sends.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ServerMessage {
    Welcome(Welcome),
    Pong(Pong),
    Stored(Stored),
    Error(ServerError),
    Command(CommandRequest),
    /// The order to open a log stream.
    LogSubscribe(LogSubscribe),
    /// The order to close a log stream.
    LogEnd(ServerLogEnd),
    /// A message type this agent does not know. It is ignored.
    Unknown(String),
}

/// Why a server frame could not be decoded.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum DecodeError {
    /// The frame is not a JSON object.
    NotAnObject,
    /// The envelope has no `type`.
    MissingType,
    /// The envelope announces another protocol version.
    UnsupportedVersion(u64),
    /// A known message type has the wrong shape.
    Malformed { kind: String, reason: String },
}

impl fmt::Display for DecodeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotAnObject => formatter.write_str("the frame is not a JSON object"),
            Self::MissingType => formatter.write_str("the frame has no message type"),
            Self::UnsupportedVersion(version) => {
                write!(formatter, "the frame uses protocol version {version}")
            }
            Self::Malformed { kind, reason } => {
                write!(formatter, "the {kind} message is malformed: {reason}")
            }
        }
    }
}

/// Decodes one text frame of the server.
pub(crate) fn decode(text: &str) -> Result<ServerMessage, DecodeError> {
    let value: Value = serde_json::from_str(text).map_err(|_| DecodeError::NotAnObject)?;
    let Some(envelope) = value.as_object() else {
        return Err(DecodeError::NotAnObject);
    };
    let version = envelope.get("v").and_then(Value::as_u64);
    if version != Some(u64::from(PROTOCOL_VERSION)) {
        return Err(DecodeError::UnsupportedVersion(version.unwrap_or_default()));
    }
    let kind = envelope
        .get("type")
        .and_then(Value::as_str)
        .ok_or(DecodeError::MissingType)?
        .to_owned();
    match kind.as_str() {
        "welcome" => typed(&kind, value).map(ServerMessage::Welcome),
        "pong" => typed(&kind, value).map(ServerMessage::Pong),
        "stored" => typed(&kind, value).map(ServerMessage::Stored),
        "error" => typed(&kind, value).map(ServerMessage::Error),
        "command" => typed(&kind, value).map(ServerMessage::Command),
        "logSubscribe" => typed(&kind, value).map(ServerMessage::LogSubscribe),
        "logEnd" => typed(&kind, value).map(ServerMessage::LogEnd),
        _ => Ok(ServerMessage::Unknown(kind)),
    }
}

fn typed<T: serde::de::DeserializeOwned>(kind: &str, value: Value) -> Result<T, DecodeError> {
    serde_json::from_value(value).map_err(|error| DecodeError::Malformed {
        kind: kind.to_owned(),
        reason: error.to_string(),
    })
}

/// Whether `text` has the shape of a UUID, the identifier of every command.
pub(crate) fn is_uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const COMMAND_ID: &str = "7f0f6a1e-3b0f-4c53-8c1c-0a5d2c0f9a11";

    fn parse(frame: &str) -> Value {
        serde_json::from_str(frame).unwrap()
    }

    #[test]
    fn hello_carries_the_envelope_capabilities_and_resume_lists() {
        let frame = encode(&AgentMessage::Hello {
            agent_version: "0.3.0",
            capabilities: Some(json!({"version": 1})),
            resume: Resume {
                inflight: vec![COMMAND_ID.into()],
                unconfirmed: vec![],
            },
            features: vec![],
        })
        .unwrap();
        assert_eq!(
            parse(&frame),
            json!({
                "v": 1,
                "type": "hello",
                "agentVersion": "0.3.0",
                "capabilities": {"version": 1},
                "resume": {"inflight": [COMMAND_ID], "unconfirmed": []},
            })
        );
    }

    #[test]
    fn hello_lists_the_optional_features_the_agent_implements() {
        let frame = encode(&AgentMessage::Hello {
            agent_version: "0.3.0",
            capabilities: None,
            resume: Resume::default(),
            features: vec![
                FEATURE_LOG_STREAM,
                FEATURE_CLEANUP_BUNDLES,
                FEATURE_PROCESS_ACTION,
                FEATURE_STARTUP_ITEM_ACTION,
                FEATURE_PROCESS_DETAILS,
            ],
        })
        .unwrap();
        assert_eq!(
            parse(&frame)["features"],
            json!([
                "logStream.v1",
                "cleanupBundles.v1",
                "processAction.v1",
                "startupItemAction.v1",
                "processDetails.v1"
            ])
        );
    }

    #[test]
    fn log_messages_have_the_shape_of_the_protocol_document() {
        let chunk = encode(&AgentMessage::LogChunk {
            stream_id: COMMAND_ID.into(),
            records: vec![LogRecord {
                source: "web".into(),
                timestamp: "2026-01-01T00:00:00.120Z".into(),
                text: "GET /health 200".into(),
                seq: Some(41),
                stream: Some(LogChannel::Stderr),
                truncated: Some(true),
            }],
            dropped: Some(Dropped {
                count: 12,
                source: Some("web".into()),
            }),
        })
        .unwrap();
        assert_eq!(
            parse(&chunk),
            json!({
                "v": 1, "type": "logChunk", "streamId": COMMAND_ID,
                "records": [{
                    "source": "web", "timestamp": "2026-01-01T00:00:00.120Z",
                    "text": "GET /health 200", "seq": 41, "stream": "stderr", "truncated": true,
                }],
                "dropped": {"count": 12, "source": "web"},
            })
        );
        let end = encode(&AgentMessage::LogEnd {
            stream_id: COMMAND_ID.into(),
            reason: StreamEnd::SourceGone,
            message: None,
        })
        .unwrap();
        assert_eq!(
            parse(&end),
            json!({"v": 1, "type": "logEnd", "streamId": COMMAND_ID, "reason": "sourceGone"})
        );
    }

    #[test]
    fn the_log_requests_of_the_server_are_decoded() {
        let subscribe = decode(&format!(
            r#"{{"v":1,"type":"logSubscribe","streamId":"{COMMAND_ID}",
            "target":"workload.docker.012345abcdef","tail":50,"expiresAt":"2026-01-01T00:05:00.000Z",
            "limits":{{"maxLinesPerSecond":300,"maxBytesPerSecond":131072,"maxChunkRecords":200,"maxLineChars":4096}}}}"#
        ))
        .unwrap();
        let ServerMessage::LogSubscribe(subscribe) = subscribe else {
            panic!("a logSubscribe was expected");
        };
        assert_eq!(subscribe.target, "workload.docker.012345abcdef");
        assert_eq!(subscribe.tail, 50);
        assert_eq!(subscribe.limits.max_lines_per_second, 300);
        assert_eq!(subscribe.limits.max_line_chars, 4096);
        assert_eq!(subscribe.expires_at.unix_timestamp(), 1_767_225_900);
        assert_eq!(
            decode(&format!(
                r#"{{"v":1,"type":"logEnd","streamId":"{COMMAND_ID}","reason":"windowEnded"}}"#
            )),
            Ok(ServerMessage::LogEnd(ServerLogEnd {
                stream_id: COMMAND_ID.into(),
                reason: "windowEnded".into(),
            }))
        );
    }

    #[test]
    fn ping_ack_and_result_use_the_camel_case_field_names_of_the_schema() {
        let ping = encode(&AgentMessage::Ping {
            policy_revision: "ab".repeat(32),
        })
        .unwrap();
        assert_eq!(parse(&ping)["policyRevision"], "ab".repeat(32));
        let ack = encode(&AgentMessage::Ack {
            command_id: COMMAND_ID.into(),
            status: AckStatus::Running,
        })
        .unwrap();
        assert_eq!(
            parse(&ack),
            json!({"v": 1, "type": "ack", "commandId": COMMAND_ID, "status": "running"})
        );
        let result = encode(&AgentMessage::Result {
            command_id: COMMAND_ID.into(),
            status: ResultStatus::Denied,
            output: None,
            error: Some(Failure::new("readOnly", "blocked")),
        })
        .unwrap();
        assert_eq!(
            parse(&result),
            json!({
                "v": 1, "type": "result", "commandId": COMMAND_ID, "status": "denied",
                "error": {"code": "readOnly", "message": "blocked"},
            })
        );
    }

    #[test]
    fn frames_above_the_limit_are_refused() {
        let message = AgentMessage::Capabilities {
            capabilities: json!({"padding": "x".repeat(MAX_FRAME_BYTES)}),
        };
        assert!(matches!(encode(&message), Err(EncodeError::TooLarge(_))));
    }

    #[test]
    fn decodes_the_server_messages_of_the_protocol_document() {
        let welcome = decode(
            r#"{"v":1,"type":"welcome","connectionId":"c","serverTime":"2026-01-01T00:00:00.000Z",
            "heartbeatIntervalMs":20000,"heartbeatTimeoutMs":60000,
            "reconnect":{"minDelayMs":1000,"maxDelayMs":60000,"multiplier":2,"jitterRatio":0.5},
            "limits":{"maxMessageBytes":65536,"maxInflightCommands":4}}"#,
        )
        .unwrap();
        let ServerMessage::Welcome(welcome) = welcome else {
            panic!("a welcome was expected");
        };
        assert_eq!(welcome.heartbeat_interval_ms, 20_000);
        assert_eq!(welcome.limits.max_inflight_commands, 4);
        assert_eq!(welcome.server_time.unix_timestamp(), 1_767_225_600);

        let command = decode(&format!(
            r#"{{"v":1,"type":"command","id":"{COMMAND_ID}","kind":"processForceQuit",
            "args":{{"pid":4242,"started":"1700000000"}},"issuedAt":"2026-01-01T00:00:00.000Z",
            "expiresAt":"2026-01-01T00:00:10.000Z","timeoutMs":30000,"attempt":2}}"#
        ))
        .unwrap();
        let ServerMessage::Command(command) = command else {
            panic!("a command was expected");
        };
        assert_eq!(command.kind, "processForceQuit");
        assert_eq!(command.args["pid"], 4242);
        assert_eq!(command.attempt, 2);
        assert_eq!(command.request_id, None);

        assert_eq!(
            decode(r#"{"v":1,"type":"pong","resync":true}"#).unwrap(),
            ServerMessage::Pong(Pong { resync: true })
        );
        assert_eq!(
            decode(&format!(
                r#"{{"v":1,"type":"stored","commandId":"{COMMAND_ID}","state":"succeeded"}}"#
            ))
            .unwrap(),
            ServerMessage::Stored(Stored {
                command_id: COMMAND_ID.into()
            })
        );
        let error = decode(r#"{"v":1,"type":"error","code":"unknownCommand","message":"m"}"#);
        assert!(matches!(error, Ok(ServerMessage::Error(ref e)) if e.code == "unknownCommand"));
    }

    #[test]
    fn unknown_types_are_tolerated_and_broken_frames_are_rejected() {
        assert_eq!(
            decode(r#"{"v":1,"type":"somethingNew"}"#),
            Ok(ServerMessage::Unknown("somethingNew".into()))
        );
        assert_eq!(decode("[]"), Err(DecodeError::NotAnObject));
        assert_eq!(decode("nope"), Err(DecodeError::NotAnObject));
        assert_eq!(
            decode(r#"{"v":2,"type":"pong"}"#),
            Err(DecodeError::UnsupportedVersion(2))
        );
        assert_eq!(decode(r#"{"v":1}"#), Err(DecodeError::MissingType));
        assert!(matches!(
            decode(r#"{"v":1,"type":"command","id":"x"}"#),
            Err(DecodeError::Malformed { .. })
        ));
    }

    #[test]
    fn recognizes_uuids() {
        assert!(is_uuid(COMMAND_ID));
        assert!(!is_uuid("7f0f6a1e-3b0f-4c53-8c1c-0a5d2c0f9a1"));
        assert!(!is_uuid("7f0f6a1e_3b0f-4c53-8c1c-0a5d2c0f9a11"));
        assert!(!is_uuid("zf0f6a1e-3b0f-4c53-8c1c-0a5d2c0f9a11"));
    }
}
