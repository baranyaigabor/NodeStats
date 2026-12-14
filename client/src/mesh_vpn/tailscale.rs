//! The Tailscale adapter, reading `tailscale status --json` and optionally `tailscale ping`.
//!
//! The status document is read as loosely typed JSON, so a field added or removed by a newer
//! Tailscale never fails the whole read. Only the peer identity, host name, reachability, the
//! current path, the relay region code and the last handshake are taken from it. Login names, user
//! ids, tailnet names, addresses, endpoints and authentication URLs stay behind. A peer's
//! Tailscale address is kept inside the adapter only, to address the optional ping.

use super::{
    AdapterKind, BackendState, Fetched, Handshake, Moment, PathKind, Peer, Source, blank_peer,
    clean_name, locate, peer_id,
};
use crate::{
    network_config::VpnSettings,
    section_command::{self, Limits},
    section_wire::SourceStatus,
};
use serde_json::Value;
use std::{
    collections::HashMap,
    ffi::OsStr,
    io,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const STATUS_BUDGET: Duration = Duration::from_secs(5);
const STATUS_MAX_BYTES: usize = 8 * 1024 * 1024;
const PING_TIMEOUT: Duration = Duration::from_secs(3);
const PING_BUDGET: Duration = Duration::from_secs(5);
const PING_MAX_BYTES: usize = 16 * 1024;
const PINGS_PER_RUN: usize = 4;
const RTT_RETAIN_INTERVALS: u32 = 3;
const PERMISSION_MARKERS: [&str; 3] = [
    "access denied",
    "permission denied",
    "operation not permitted",
];
const ZERO_TIME_YEAR: i32 = 1;

/// One peer of the status document, with the address that only the ping uses.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct StatusPeer {
    pub peer: Peer,
    pub address: Option<String>,
}

/// The parts of the status document the section uses.
#[derive(Debug, PartialEq)]
pub(super) struct Status {
    pub backend_state: BackendState,
    pub peers: Vec<StatusPeer>,
}

fn backend_state(text: &str) -> BackendState {
    match text {
        "Running" => BackendState::Running,
        "Stopped" => BackendState::Stopped,
        "Starting" => BackendState::Starting,
        "NeedsLogin" => BackendState::NeedsLogin,
        "NeedsMachineAuth" => BackendState::NeedsMachineAuth,
        "NoState" => BackendState::NoState,
        _ => BackendState::Unknown,
    }
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key)?.as_str().filter(|text| !text.is_empty())
}

fn timestamp(value: &Value, key: &str) -> Option<OffsetDateTime> {
    let parsed = OffsetDateTime::parse(text(value, key)?, &Rfc3339).ok()?;
    (parsed.year() > ZERO_TIME_YEAR).then_some(parsed)
}

fn path_of(peer: &Value) -> (PathKind, Option<String>) {
    if text(peer, "CurAddr").is_some() {
        (PathKind::Direct, None)
    } else if text(peer, "PeerRelay").is_some() {
        (PathKind::Relay, None)
    } else if let Some(region) = text(peer, "Relay") {
        (PathKind::Derp, clean_name(region))
    } else {
        (PathKind::Unknown, None)
    }
}

fn to_peer(entry: &Value, now: OffsetDateTime) -> Option<StatusPeer> {
    let identity = text(entry, "ID").or_else(|| text(entry, "PublicKey"))?;
    let last_handshake = timestamp(entry, "LastHandshake");
    let (path, relay) = path_of(entry);
    let mut peer = blank_peer(peer_id(identity));
    peer.name = text(entry, "HostName").and_then(clean_name);
    peer.online = entry.get("Online").and_then(Value::as_bool);
    peer.path = path;
    peer.relay = relay;
    peer.handshake = Handshake::classify(last_handshake, now);
    peer.last_handshake_at = last_handshake;
    let address = entry
        .get("TailscaleIPs")
        .and_then(Value::as_array)
        .and_then(|addresses| addresses.iter().find_map(Value::as_str))
        .map(str::to_owned);
    Some(StatusPeer { peer, address })
}

/// Parses `tailscale status --json`. Fails only when the document is not a JSON object.
pub(super) fn parse_status(json: &str, now: OffsetDateTime) -> Result<Status, SourceStatus> {
    let document: Value = serde_json::from_str(json).map_err(|_| SourceStatus::Unknown)?;
    if !document.is_object() {
        return Err(SourceStatus::Unknown);
    }
    let state = backend_state(text(&document, "BackendState").unwrap_or_default());
    let peers = document
        .get("Peer")
        .and_then(Value::as_object)
        .map(|peers| {
            peers
                .values()
                .filter_map(|entry| to_peer(entry, now))
                .collect()
        })
        .unwrap_or_default();
    Ok(Status {
        backend_state: state,
        peers,
    })
}

/// The result of one `tailscale ping`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Pong {
    pub rtt_ms: f64,
    pub path: PathKind,
}

/// Parses the `pong from` line of `tailscale ping` output.
///
/// The path after `via` is `DERP(<region>)` for a relay and an address otherwise.
pub(super) fn parse_pong(output: &str) -> Option<Pong> {
    let line = output.lines().find(|line| line.starts_with("pong from"))?;
    let (_, rest) = line.split_once(" via ")?;
    let (route, latency) = rest.rsplit_once(" in ")?;
    let milliseconds = latency.trim().strip_suffix("ms")?;
    let rtt_ms: f64 = milliseconds
        .parse()
        .ok()
        .filter(|value: &f64| value.is_finite() && *value >= 0.0)?;
    let path = if route.starts_with("DERP(") {
        PathKind::Derp
    } else if route.starts_with("peer-relay(") {
        PathKind::Relay
    } else {
        PathKind::Direct
    };
    Some(Pong { rtt_ms, path })
}

/// Classifies a failed `tailscale` run from its error text.
pub(super) fn classify_failure(stderr: &str) -> SourceStatus {
    let lowered = stderr.to_ascii_lowercase();
    if PERMISSION_MARKERS
        .iter()
        .any(|marker| lowered.contains(marker))
    {
        SourceStatus::Denied
    } else {
        SourceStatus::Unknown
    }
}

struct Measured {
    rtt_ms: f64,
    path: PathKind,
    at: OffsetDateTime,
    measured_at: Instant,
}

/// Rotates through the online peers and keeps the latest round trip of each.
#[derive(Default)]
struct PingBook {
    last_run: Option<Instant>,
    cursor: usize,
    results: HashMap<String, Measured>,
}

impl PingBook {
    fn due(&self, interval: Duration, now: Instant) -> bool {
        self.last_run
            .is_none_or(|last| now.saturating_duration_since(last) >= interval)
    }

    fn pick(&mut self, candidates: &[&StatusPeer]) -> Vec<(String, String)> {
        if candidates.is_empty() {
            return Vec::new();
        }
        let count = PINGS_PER_RUN.min(candidates.len());
        let chosen = (0..count)
            .filter_map(|offset| {
                let entry = candidates[(self.cursor + offset) % candidates.len()];
                Some((entry.peer.peer_id.clone(), entry.address.clone()?))
            })
            .collect();
        self.cursor = (self.cursor + count) % candidates.len();
        chosen
    }

    fn expire(&mut self, interval: Duration, now: Instant) {
        let keep = interval * RTT_RETAIN_INTERVALS;
        self.results
            .retain(|_, measured| now.saturating_duration_since(measured.measured_at) <= keep);
    }
}

/// Reads Tailscale through the installed `tailscale` tool.
pub(super) struct Tailscale {
    candidates: Vec<PathBuf>,
    pings: PingBook,
}

impl Tailscale {
    /// The tool locations of this platform.
    pub(super) fn system() -> Self {
        Self::with_candidates(tool_locations())
    }

    pub(super) fn with_candidates(candidates: Vec<PathBuf>) -> Self {
        Self {
            candidates,
            pings: PingBook::default(),
        }
    }

    fn run_pings(&mut self, tool: &Path, status: &[StatusPeer], moment: Moment) {
        let online: Vec<&StatusPeer> = status
            .iter()
            .filter(|entry| entry.peer.online == Some(true) && entry.address.is_some())
            .collect();
        self.pings.last_run = Some(moment.mono);
        for (id, address) in self.pings.pick(&online) {
            if let Some(pong) = ping(tool, &address) {
                self.pings.results.insert(
                    id,
                    Measured {
                        rtt_ms: pong.rtt_ms,
                        path: pong.path,
                        at: moment.wall,
                        measured_at: moment.mono,
                    },
                );
            }
        }
    }
}

fn ping(tool: &Path, address: &str) -> Option<Pong> {
    let timeout = format!("{}s", PING_TIMEOUT.as_secs());
    let outcome = section_command::run(
        tool.as_os_str(),
        [
            OsStr::new("ping"),
            OsStr::new("--c=1"),
            OsStr::new("--until-direct=false"),
            OsStr::new("--timeout"),
            OsStr::new(&timeout),
            OsStr::new(address),
        ],
        Limits::new(PING_BUDGET, PING_MAX_BYTES),
    )
    .ok()?;
    parse_pong(&String::from_utf8_lossy(&outcome.stdout))
}

#[cfg(target_os = "linux")]
fn tool_locations() -> Vec<PathBuf> {
    [
        "/usr/bin/tailscale",
        "/usr/sbin/tailscale",
        "/usr/local/bin/tailscale",
        "/snap/bin/tailscale",
    ]
    .map(PathBuf::from)
    .to_vec()
}

#[cfg(target_os = "macos")]
fn tool_locations() -> Vec<PathBuf> {
    [
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
    ]
    .map(PathBuf::from)
    .to_vec()
}

#[cfg(windows)]
fn tool_locations() -> Vec<PathBuf> {
    std::env::var_os("ProgramFiles")
        .map(|root| vec![PathBuf::from(root).join("Tailscale").join("tailscale.exe")])
        .unwrap_or_default()
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn tool_locations() -> Vec<PathBuf> {
    Vec::new()
}

impl Source for Tailscale {
    fn kind(&self) -> AdapterKind {
        AdapterKind::Tailscale
    }

    fn fetch(&mut self, settings: &VpnSettings, moment: Moment) -> Result<Fetched, SourceStatus> {
        let tool = locate(&self.candidates)
            .ok_or(SourceStatus::Unsupported)?
            .to_path_buf();
        let outcome = section_command::run(
            tool.as_os_str(),
            [OsStr::new("status"), OsStr::new("--json")],
            Limits::new(STATUS_BUDGET, STATUS_MAX_BYTES),
        )
        .map_err(|error| match error.kind() {
            io::ErrorKind::PermissionDenied => SourceStatus::Denied,
            io::ErrorKind::NotFound => SourceStatus::Unsupported,
            _ => SourceStatus::Unknown,
        })?;
        if !outcome.succeeded() {
            return Err(classify_failure(&outcome.stderr_text()));
        }
        let status = parse_status(&String::from_utf8_lossy(&outcome.stdout), moment.wall)?;
        match settings.ping_interval {
            Some(interval) => {
                if self.pings.due(interval, moment.mono) {
                    self.run_pings(&tool, &status.peers, moment);
                }
                self.pings.expire(interval, moment.mono);
            }
            None => self.pings.results.clear(),
        }
        Ok(self.assemble(status))
    }
}

impl Tailscale {
    fn assemble(&self, status: Status) -> Fetched {
        let peers = status
            .peers
            .into_iter()
            .map(|entry| {
                let mut peer = entry.peer;
                if let Some(measured) = self.pings.results.get(&peer.peer_id) {
                    peer.rtt_ms = Some(measured.rtt_ms);
                    peer.rtt_at = Some(measured.at);
                    if peer.path == PathKind::Unknown {
                        peer.path = measured.path;
                    }
                }
                peer
            })
            .collect();
        Fetched {
            peers,
            interfaces: Vec::new(),
            backend_state: Some(status.backend_state),
        }
    }
}
