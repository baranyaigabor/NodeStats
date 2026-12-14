//! The `meshVpn` section: WireGuard and Tailscale peers, their paths and handshake freshness.
//!
//! It is a medium tier section and opt-in through the `vpnInventory` capability. Each adapter is a
//! [`Source`] that reads one client tool with a bounded runtime and output. The section keeps the
//! state of every source apart: a missing client binary is `unsupported`, a refused read is
//! `denied`, and a failed read keeps the last good result as `stale` for a bounded time before it
//! becomes `unknown`. Peers are reduced to the fields the contract allows before anything leaves
//! the process: a hashed peer id, an optional host name, reachability, the current path, handshake
//! freshness and an optional measured round trip. Keys, pre-shared keys, endpoints, addresses,
//! login names and authentication URLs are never read into the report.

mod tailscale;
mod wireguard;

#[cfg(test)]
mod tests;

use crate::{
    network_config::VpnSettings,
    policy::{Capability, PolicyHandle},
    scheduler::{Context, Grant, Tier},
    section_wire::{SourceStatus, bounded_text, short_hash},
    sections::{Delivery, SectionProvider},
};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tailscale::Tailscale;
use time::OffsetDateTime;
use wireguard::WireGuard;

/// The section name used in the sample.
pub(crate) const SECTION: &str = "meshVpn";
/// The version of the section layout.
pub(crate) const SECTION_VERSION: u8 = 1;
/// The most peers one adapter reports. Further peers only raise `total`.
pub(crate) const MAX_PEERS: usize = 128;
/// A handshake younger than this counts as fresh.
pub(crate) const HANDSHAKE_FRESH: Duration = Duration::from_secs(180);
/// The longest gap between two deliveries of an unchanged section.
const REFRESH: Duration = Duration::from_secs(300);
/// A failed read keeps the last good result for this many cadence intervals.
const STALE_RETAIN_INTERVALS: u32 = 10;
const STALE_RETAIN_FLOOR: Duration = Duration::from_secs(60);
const PEER_ID_BYTES: usize = 12;
const MAX_NAME_CHARS: usize = 63;
const MAX_INTERFACE_CHARS: usize = 32;

/// The mesh technologies the section reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum AdapterKind {
    Wireguard,
    Tailscale,
}

/// How the traffic to a peer currently travels, where the source says so.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PathKind {
    /// A direct UDP path between the two machines.
    Direct,
    /// A Tailscale DERP relay server carries the traffic.
    Derp,
    /// A peer relay carries the traffic.
    Relay,
    /// The source does not tell, or there is no traffic yet.
    Unknown,
}

/// How recent the last handshake with a peer is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Handshake {
    Fresh,
    Stale,
    Never,
}

impl Handshake {
    /// Classifies the last handshake time at `now`. `None` means it never happened.
    pub(crate) fn classify(last: Option<OffsetDateTime>, now: OffsetDateTime) -> Self {
        match last {
            None => Self::Never,
            Some(at) if now - at <= HANDSHAKE_FRESH => Self::Fresh,
            Some(_) => Self::Stale,
        }
    }
}

/// The state Tailscale reports for the local backend.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum BackendState {
    Running,
    Stopped,
    Starting,
    NeedsLogin,
    NeedsMachineAuth,
    NoState,
    Unknown,
}

/// One peer, reduced to the fields that may leave the process.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Peer {
    pub peer_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interface: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub online: Option<bool>,
    pub path: PathKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    pub path_since: Option<OffsetDateTime>,
    pub handshake: Handshake,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    pub last_handshake_at: Option<OffsetDateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rtt_ms: Option<f64>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    pub rtt_at: Option<OffsetDateTime>,
}

/// One WireGuard interface with the number of peers it holds.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Interface {
    pub name: String,
    pub peer_count: usize,
}

/// What a source read.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Fetched {
    pub peers: Vec<Peer>,
    pub interfaces: Vec<Interface>,
    pub backend_state: Option<BackendState>,
}

/// The two clocks a read is stamped with.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Moment {
    pub wall: OffsetDateTime,
    pub mono: Instant,
}

impl Moment {
    pub(crate) fn now() -> Self {
        Self {
            wall: OffsetDateTime::now_utc(),
            mono: Instant::now(),
        }
    }
}

/// One mesh client tool.
pub(crate) trait Source: Send {
    fn kind(&self) -> AdapterKind;

    /// Reads the peers, or says why that is not possible.
    fn fetch(&mut self, settings: &VpnSettings, moment: Moment) -> Result<Fetched, SourceStatus>;
}

/// The report of one adapter.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AdapterReport {
    pub kind: AdapterKind,
    pub status: SourceStatus,
    /// The time of the data, present only when it is `stale`. Fresh data is stamped by the registry,
    /// and a changing time inside the section would make every delivery look like a change.
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    pub collected_at: Option<OffsetDateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backend_state: Option<BackendState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interfaces: Option<Vec<Interface>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peers: Option<Vec<Peer>>,
}

impl AdapterReport {
    fn without_data(kind: AdapterKind, status: SourceStatus) -> Self {
        Self {
            kind,
            status,
            collected_at: None,
            backend_state: None,
            interfaces: None,
            total: None,
            peers: None,
        }
    }

    fn with_data(kind: AdapterKind, status: SourceStatus, good: &Good) -> Self {
        Self {
            kind,
            status,
            collected_at: (status == SourceStatus::Stale).then_some(good.at.wall),
            backend_state: good.fetched.backend_state,
            interfaces: (!good.fetched.interfaces.is_empty())
                .then(|| good.fetched.interfaces.clone()),
            total: Some(good.total),
            peers: Some(good.fetched.peers.clone()),
        }
    }
}

struct Good {
    at: Moment,
    fetched: Fetched,
    total: usize,
}

/// Remembers the path of every peer, so a path change gets its time.
#[derive(Default)]
struct PathTracker {
    seen: HashMap<String, (PathKind, Option<OffsetDateTime>)>,
}

impl PathTracker {
    /// Stamps `path_since` on every peer whose path differs from the previous read, and forgets
    /// peers that are gone. The first sight of a peer is not a change.
    fn apply(&mut self, peers: &mut [Peer], now: OffsetDateTime) {
        let mut current = HashMap::with_capacity(peers.len());
        for peer in peers.iter_mut() {
            let since = match self.seen.get(&peer.peer_id) {
                Some((path, since)) if *path == peer.path => *since,
                Some(_) => Some(now),
                None => None,
            };
            peer.path_since = since;
            current.insert(peer.peer_id.clone(), (peer.path, since));
        }
        self.seen = current;
    }
}

/// One source with the state that outlives a single read.
pub(crate) struct Adapter {
    source: Box<dyn Source>,
    tracker: PathTracker,
    good: Option<Good>,
}

impl Adapter {
    pub(crate) fn new(source: Box<dyn Source>) -> Self {
        Self {
            source,
            tracker: PathTracker::default(),
            good: None,
        }
    }

    /// Reads the source and builds its report. A failed read keeps the last good result as
    /// `stale` for at most `retain`.
    pub(crate) fn report(
        &mut self,
        settings: &VpnSettings,
        moment: Moment,
        retain: Duration,
    ) -> AdapterReport {
        let kind = self.source.kind();
        match self.source.fetch(settings, moment) {
            Ok(mut fetched) => {
                fetched.peers.sort_by(|a, b| a.peer_id.cmp(&b.peer_id));
                let total = fetched.peers.len();
                fetched.peers.truncate(MAX_PEERS);
                self.tracker.apply(&mut fetched.peers, moment.wall);
                let good = Good {
                    at: moment,
                    fetched,
                    total,
                };
                let report = AdapterReport::with_data(kind, SourceStatus::Ok, &good);
                self.good = Some(good);
                report
            }
            Err(SourceStatus::Unknown) => self.stale_or_unknown(kind, moment, retain),
            Err(status) => {
                self.good = None;
                AdapterReport::without_data(kind, status)
            }
        }
    }

    fn stale_or_unknown(
        &mut self,
        kind: AdapterKind,
        moment: Moment,
        retain: Duration,
    ) -> AdapterReport {
        match &self.good {
            Some(good) if moment.mono.saturating_duration_since(good.at.mono) <= retain => {
                AdapterReport::with_data(kind, SourceStatus::Stale, good)
            }
            _ => {
                self.good = None;
                AdapterReport::without_data(kind, SourceStatus::Unknown)
            }
        }
    }
}

/// How long a stale result stays usable for a given cadence.
pub(crate) fn retain_window(interval: Duration) -> Duration {
    (interval * STALE_RETAIN_INTERVALS).max(STALE_RETAIN_FLOOR)
}

/// The first existing file of `candidates`.
pub(crate) fn locate(candidates: &[PathBuf]) -> Option<&Path> {
    candidates
        .iter()
        .map(PathBuf::as_path)
        .find(|path| path.is_file())
}

#[derive(Serialize)]
struct Report<'a> {
    version: u8,
    adapters: &'a [AdapterReport],
}

/// Renders the adapter reports as the section value.
pub(crate) fn render(adapters: &[AdapterReport]) -> Option<Value> {
    serde_json::to_value(Report {
        version: SECTION_VERSION,
        adapters,
    })
    .ok()
}

/// Reports WireGuard and Tailscale peers while the policy grants `vpnInventory`.
pub(crate) struct MeshVpn {
    policy: Arc<PolicyHandle>,
    adapters: Vec<Adapter>,
}

impl MeshVpn {
    /// A provider with both adapters, following the live policy and `[vpn]` settings.
    pub(crate) fn new(policy: Arc<PolicyHandle>) -> Self {
        Self::with_sources(
            policy,
            vec![Box::new(WireGuard::system()), Box::new(Tailscale::system())],
        )
    }

    pub(crate) fn with_sources(policy: Arc<PolicyHandle>, sources: Vec<Box<dyn Source>>) -> Self {
        Self {
            policy,
            adapters: sources.into_iter().map(Adapter::new).collect(),
        }
    }
}

fn enabled(settings: &VpnSettings, kind: AdapterKind) -> bool {
    match kind {
        AdapterKind::Wireguard => settings.wireguard,
        AdapterKind::Tailscale => settings.tailscale,
    }
}

impl SectionProvider for MeshVpn {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Medium
    }

    fn delivery(&self) -> Delivery {
        Delivery::OnChange {
            ignore: &[],
            refresh: REFRESH,
        }
    }

    fn grant(&self) -> Grant {
        let vpn = self.policy.network().vpn;
        Grant::of(self.policy.allows(Capability::VpnInventory) && (vpn.wireguard || vpn.tailscale))
    }

    /// Returns `None` while `vpnInventory` is not granted or no adapter is enabled.
    fn collect(&mut self, context: &Context) -> Option<Value> {
        if !self.policy.allows(Capability::VpnInventory) {
            return None;
        }
        let settings = self.policy.network().vpn;
        let moment = Moment::now();
        let retain = retain_window(context.interval);
        let reports: Vec<AdapterReport> = self
            .adapters
            .iter_mut()
            .filter(|adapter| enabled(&settings, adapter.source.kind()))
            .map(|adapter| adapter.report(&settings, moment, retain))
            .collect();
        if reports.is_empty() {
            return None;
        }
        render(&reports)
    }
}

/// A peer with the fields every source can fill, the rest left empty.
pub(crate) fn blank_peer(peer_id: String) -> Peer {
    Peer {
        peer_id,
        name: None,
        interface: None,
        online: None,
        path: PathKind::Unknown,
        relay: None,
        path_since: None,
        handshake: Handshake::Never,
        last_handshake_at: None,
        rtt_ms: None,
        rtt_at: None,
    }
}

/// The identifier of a peer: the hash of its stable identity, never the identity itself.
pub(crate) fn peer_id(identity: &str) -> String {
    short_hash(identity.as_bytes(), PEER_ID_BYTES)
}

/// A display name or interface name with control characters removed and a length bound.
pub(crate) fn clean_name(input: &str) -> Option<String> {
    let cleaned = bounded_text(input, MAX_NAME_CHARS);
    (!cleaned.is_empty()).then_some(cleaned)
}

pub(crate) fn clean_interface(input: &str) -> String {
    bounded_text(input, MAX_INTERFACE_CHARS)
}
