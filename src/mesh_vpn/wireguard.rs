//! The WireGuard adapter, reading `wg show all dump`.
//!
//! The dump is tab separated. An interface line has five fields and starts with the interface
//! private key, a peer line has nine fields and carries the pre-shared key. Neither secret is ever
//! copied into the result: the parser takes only the interface name, the peer public key (which is
//! hashed into the peer id), the latest handshake and nothing else.

use super::{
    AdapterKind, Fetched, Handshake, Interface, Moment, PathKind, Source, blank_peer,
    clean_interface, locate, peer_id,
};
use crate::{
    network_config::VpnSettings,
    section_command::{self, Limits},
    section_wire::SourceStatus,
};
use std::{collections::BTreeMap, ffi::OsStr, io, path::PathBuf, time::Duration};
use time::OffsetDateTime;

const DUMP_BUDGET: Duration = Duration::from_secs(5);
const DUMP_MAX_BYTES: usize = 2 * 1024 * 1024;
const INTERFACE_FIELDS: usize = 5;
const PEER_FIELDS: usize = 9;
const NO_ENDPOINT: &str = "(none)";
const PERMISSION_MARKERS: [&str; 3] = [
    "operation not permitted",
    "permission denied",
    "access is denied",
];
const MISSING_MODULE_MARKERS: [&str; 2] = ["protocol not supported", "no such device"];

/// One peer line, with only the fields the report may use.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct DumpPeer {
    pub interface: String,
    pub public_key: String,
    pub has_endpoint: bool,
    pub handshake_epoch: u64,
}

/// What the dump holds.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Dump {
    pub interfaces: Vec<String>,
    pub peers: Vec<DumpPeer>,
}

/// Parses the output of `wg show all dump`. Lines of an unknown shape are skipped.
pub(super) fn parse_dump(text: &str) -> Dump {
    let mut dump = Dump::default();
    for line in text.lines() {
        let fields: Vec<&str> = line.split('\t').collect();
        match fields.len() {
            INTERFACE_FIELDS => dump.interfaces.push(fields[0].to_owned()),
            PEER_FIELDS => {
                let Ok(handshake_epoch) = fields[5].parse() else {
                    continue;
                };
                dump.peers.push(DumpPeer {
                    interface: fields[0].to_owned(),
                    public_key: fields[1].to_owned(),
                    has_endpoint: fields[3] != NO_ENDPOINT && !fields[3].is_empty(),
                    handshake_epoch,
                });
            }
            _ => {}
        }
    }
    dump
}

/// Reduces a parsed dump to the report fields, judging handshake freshness at `now`.
pub(super) fn to_fetched(dump: &Dump, now: OffsetDateTime) -> Fetched {
    let mut counts: BTreeMap<&str, usize> = dump
        .interfaces
        .iter()
        .map(|name| (name.as_str(), 0))
        .collect();
    let peers = dump
        .peers
        .iter()
        .map(|entry| {
            *counts.entry(entry.interface.as_str()).or_default() += 1;
            let last = (entry.handshake_epoch > 0)
                .then(|| i64::try_from(entry.handshake_epoch).ok())
                .flatten()
                .and_then(|epoch| OffsetDateTime::from_unix_timestamp(epoch).ok());
            let handshake = Handshake::classify(last, now);
            let mut peer = blank_peer(peer_id(&entry.public_key));
            peer.interface = Some(clean_interface(&entry.interface));
            peer.path = if entry.has_endpoint {
                PathKind::Direct
            } else {
                PathKind::Unknown
            };
            peer.handshake = handshake;
            peer.last_handshake_at = last;
            peer
        })
        .collect();
    Fetched {
        peers,
        interfaces: counts
            .into_iter()
            .map(|(name, peer_count)| Interface {
                name: clean_interface(name),
                peer_count,
            })
            .collect(),
        backend_state: None,
    }
}

/// Classifies a failed `wg` run from its error text.
pub(super) fn classify_failure(stderr: &str) -> SourceStatus {
    let lowered = stderr.to_ascii_lowercase();
    if PERMISSION_MARKERS
        .iter()
        .any(|marker| lowered.contains(marker))
    {
        SourceStatus::Denied
    } else if MISSING_MODULE_MARKERS
        .iter()
        .any(|marker| lowered.contains(marker))
    {
        SourceStatus::Unsupported
    } else {
        SourceStatus::Unknown
    }
}

/// Reads WireGuard through the installed `wg` tool.
pub(super) struct WireGuard {
    candidates: Vec<PathBuf>,
}

impl WireGuard {
    /// The tool locations of this platform.
    pub(super) fn system() -> Self {
        Self {
            candidates: tool_locations(),
        }
    }

    #[cfg(test)]
    pub(super) fn with_candidates(candidates: Vec<PathBuf>) -> Self {
        Self { candidates }
    }
}

#[cfg(target_os = "linux")]
fn tool_locations() -> Vec<PathBuf> {
    [
        "/usr/bin/wg",
        "/usr/sbin/wg",
        "/usr/local/bin/wg",
        "/bin/wg",
    ]
    .map(PathBuf::from)
    .to_vec()
}

#[cfg(target_os = "macos")]
fn tool_locations() -> Vec<PathBuf> {
    ["/opt/homebrew/bin/wg", "/usr/local/bin/wg"]
        .map(PathBuf::from)
        .to_vec()
}

#[cfg(windows)]
fn tool_locations() -> Vec<PathBuf> {
    std::env::var_os("ProgramFiles")
        .map(|root| vec![PathBuf::from(root).join("WireGuard").join("wg.exe")])
        .unwrap_or_default()
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn tool_locations() -> Vec<PathBuf> {
    Vec::new()
}

impl Source for WireGuard {
    fn kind(&self) -> AdapterKind {
        AdapterKind::Wireguard
    }

    fn fetch(&mut self, _settings: &VpnSettings, moment: Moment) -> Result<Fetched, SourceStatus> {
        let tool = locate(&self.candidates).ok_or(SourceStatus::Unsupported)?;
        let outcome = section_command::run(
            tool.as_os_str(),
            [OsStr::new("show"), OsStr::new("all"), OsStr::new("dump")],
            Limits::new(DUMP_BUDGET, DUMP_MAX_BYTES),
        )
        .map_err(|error| match error.kind() {
            io::ErrorKind::PermissionDenied => SourceStatus::Denied,
            io::ErrorKind::NotFound => SourceStatus::Unsupported,
            _ => SourceStatus::Unknown,
        })?;
        if !outcome.succeeded() {
            return Err(classify_failure(&outcome.stderr_text()));
        }
        let text = String::from_utf8_lossy(&outcome.stdout);
        Ok(to_fetched(&parse_dump(&text), moment.wall))
    }
}
