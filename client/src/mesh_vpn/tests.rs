use super::*;
use crate::{
    config::CONFIG_FILE,
    network_config::VpnSettings,
    policy::{self, EntryPoint, Flags},
};
use serde_json::json;
use std::{collections::VecDeque, fs, sync::Mutex};
use tailscale::{Tailscale, parse_pong, parse_status};
use wireguard::{WireGuard, classify_failure, parse_dump, to_fetched};

const NOW: OffsetDateTime = match OffsetDateTime::from_unix_timestamp(1_797_249_600) {
    Ok(moment) => moment,
    Err(_) => panic!("valid epoch"),
};
const PRIVATE_KEY: &str = "PRIVATEKEYNEVERLEAVES0123456789012345678901=";
const PEER_KEY: &str = "PEERPUBLICKEY0000000000000000000000000000001=";
const OTHER_PEER_KEY: &str = "PEERPUBLICKEY0000000000000000000000000000002=";
const PRESHARED_KEY: &str = "PRESHAREDSECRETNEVERLEAVES012345678901234567=";
const ENDPOINT: &str = "203.0.113.77:51820";

fn dump(fresh_epoch: i64, stale_epoch: i64) -> String {
    format!(
        "wg0\t{PRIVATE_KEY}\tSERVERPUBLICKEY\t51820\toff\n\
         wg0\t{PEER_KEY}\t{PRESHARED_KEY}\t{ENDPOINT}\t10.0.0.2/32\t{fresh_epoch}\t1000\t2000\t25\n\
         wg0\t{OTHER_PEER_KEY}\t(none)\t(none)\t10.0.0.3/32\t{stale_epoch}\t0\t0\toff\n\
         wg1\t{PRIVATE_KEY}\tSERVER2\t51821\toff\n\
         junk line\n"
    )
}

fn fresh_epoch() -> i64 {
    NOW.unix_timestamp() - 30
}

#[test]
fn the_dump_parser_separates_interfaces_and_peers_and_skips_unknown_lines() {
    let parsed = parse_dump(&dump(fresh_epoch(), 0));
    assert_eq!(parsed.interfaces, ["wg0", "wg1"]);
    assert_eq!(parsed.peers.len(), 2);
    assert!(parsed.peers[0].has_endpoint);
    assert!(!parsed.peers[1].has_endpoint);
    assert_eq!(parsed.peers[1].handshake_epoch, 0);
}

#[test]
fn handshake_freshness_is_fresh_stale_or_never_and_offline_peers_stay_listed() {
    let old = NOW.unix_timestamp() - 3_600;
    let fetched = to_fetched(&parse_dump(&dump(fresh_epoch(), old)), NOW);
    let by_handshake: Vec<_> = fetched.peers.iter().map(|peer| peer.handshake).collect();
    assert_eq!(by_handshake, [Handshake::Fresh, Handshake::Stale]);
    let never = to_fetched(&parse_dump(&dump(fresh_epoch(), 0)), NOW);
    assert_eq!(never.peers[1].handshake, Handshake::Never);
    assert_eq!(never.peers[1].last_handshake_at, None);
    assert_eq!(
        fetched.interfaces,
        [
            Interface {
                name: "wg0".into(),
                peer_count: 2
            },
            Interface {
                name: "wg1".into(),
                peer_count: 0
            },
        ]
    );
}

#[test]
fn no_key_endpoint_or_secret_ever_reaches_the_report() {
    let fetched = to_fetched(&parse_dump(&dump(fresh_epoch(), 0)), NOW);
    let report = AdapterReport::with_data(
        AdapterKind::Wireguard,
        SourceStatus::Ok,
        &Good {
            at: Moment {
                wall: NOW,
                mono: Instant::now(),
            },
            total: 2,
            fetched,
        },
    );
    let text = serde_json::to_string(&report).unwrap();
    for secret in [
        PRIVATE_KEY,
        PEER_KEY,
        OTHER_PEER_KEY,
        PRESHARED_KEY,
        "203.0.113",
        "SERVERPUBLICKEY",
        "10.0.0.",
    ] {
        assert!(!text.contains(secret), "{secret} leaked: {text}");
    }
    assert!(text.contains(&peer_id(PEER_KEY)));
    assert_eq!(peer_id(PEER_KEY).len(), 24);
    assert_ne!(peer_id(PEER_KEY), peer_id(OTHER_PEER_KEY));
}

#[test]
fn wireguard_failures_are_classified_from_the_tool_error() {
    assert_eq!(
        classify_failure("Unable to access interface: Operation not permitted"),
        SourceStatus::Denied
    );
    assert_eq!(
        classify_failure("Unable to access interface: Protocol not supported"),
        SourceStatus::Unsupported
    );
    assert_eq!(classify_failure("something odd"), SourceStatus::Unknown);
}

const TAILSCALE_STATUS: &str = r#"{
  "Version": "1.76.1",
  "BackendState": "Running",
  "AuthURL": "https://login.tailscale.com/a/secretauth",
  "Self": {"ID": "nSELF", "HostName": "this-box", "UserID": 100, "TailscaleIPs": ["100.64.0.1"]},
  "CurrentTailnet": {"Name": "alice@example.com"},
  "User": {"100": {"LoginName": "alice@example.com", "DisplayName": "Alice"}},
  "Peer": {
    "nodekey:aaaa": {"ID": "nDIRECT", "PublicKey": "nodekey:aaaa", "HostName": "laptop", "DNSName": "laptop.tail1234.ts.net.", "UserID": 100, "TailscaleIPs": ["100.64.0.2", "fd7a::2"], "Relay": "fra", "CurAddr": "198.51.100.9:41641", "Online": true, "Active": true, "LastHandshake": "2026-12-14T11:59:40Z"},
    "nodekey:bbbb": {"ID": "nRELAYED", "HostName": "phone", "TailscaleIPs": ["100.64.0.3"], "Relay": "ams", "CurAddr": "", "Online": true, "Active": true, "LastHandshake": "2026-12-14T11:50:00Z"},
    "nodekey:cccc": {"ID": "nOFFLINE", "HostName": "old\u0007box", "TailscaleIPs": ["100.64.0.4"], "Relay": "", "CurAddr": "", "Online": false, "Active": false, "LastHandshake": "0001-01-01T00:00:00Z", "LastSeen": "2026-12-01T00:00:00Z"},
    "nodekey:dddd": {"HostName": "keyonly", "PublicKey": "nodekey:dddd", "Online": true},
    "nodekey:eeee": {"HostName": "anonymous"}
  }
}"#;

fn status_peers() -> Vec<tailscale::StatusPeer> {
    parse_status(TAILSCALE_STATUS, NOW).unwrap().peers
}

fn peer_named(peers: &[tailscale::StatusPeer], name: &str) -> Peer {
    peers
        .iter()
        .find(|entry| entry.peer.name.as_deref() == Some(name))
        .unwrap()
        .peer
        .clone()
}

#[test]
fn tailscale_status_gives_direct_derp_and_offline_peers() {
    let status = parse_status(TAILSCALE_STATUS, NOW).unwrap();
    assert_eq!(status.backend_state, BackendState::Running);
    assert_eq!(status.peers.len(), 4);
    let direct = peer_named(&status.peers, "laptop");
    assert_eq!(
        (direct.path, direct.online, direct.handshake),
        (PathKind::Direct, Some(true), Handshake::Fresh)
    );
    assert_eq!(direct.relay, None);
    let relayed = peer_named(&status.peers, "phone");
    assert_eq!(
        (relayed.path, relayed.relay.as_deref()),
        (PathKind::Derp, Some("ams"))
    );
    assert_eq!(relayed.handshake, Handshake::Stale);
    let offline = peer_named(&status.peers, "oldbox");
    assert_eq!(
        (offline.online, offline.path, offline.handshake),
        (Some(false), PathKind::Unknown, Handshake::Never)
    );
    assert_eq!(offline.last_handshake_at, None);
}

#[test]
fn the_peer_id_is_hashed_and_a_peer_without_any_identity_is_dropped() {
    let peers = status_peers();
    assert!(
        peers
            .iter()
            .any(|entry| entry.peer.peer_id == peer_id("nDIRECT"))
    );
    assert!(
        peers
            .iter()
            .any(|entry| entry.peer.peer_id == peer_id("nodekey:dddd"))
    );
    assert!(
        peers
            .iter()
            .all(|entry| entry.peer.name.as_deref() != Some("anonymous"))
    );
}

#[test]
fn nothing_personal_or_secret_is_kept_from_the_status_document() {
    let fetched = Fetched {
        peers: status_peers().into_iter().map(|entry| entry.peer).collect(),
        interfaces: Vec::new(),
        backend_state: Some(BackendState::Running),
    };
    let report = AdapterReport::with_data(
        AdapterKind::Tailscale,
        SourceStatus::Ok,
        &Good {
            at: Moment {
                wall: NOW,
                mono: Instant::now(),
            },
            total: 4,
            fetched,
        },
    );
    let text = serde_json::to_string(&report).unwrap();
    for forbidden in [
        "alice",
        "secretauth",
        "tail1234",
        "198.51.100",
        "100.64.0",
        "nodekey:",
        "login.tailscale",
        "fd7a",
    ] {
        assert!(!text.contains(forbidden), "{forbidden} leaked: {text}");
    }
}

#[test]
fn backend_states_map_and_a_broken_document_is_unknown() {
    for (text, expected) in [
        ("Stopped", BackendState::Stopped),
        ("NeedsLogin", BackendState::NeedsLogin),
        ("Starting", BackendState::Starting),
        ("Surprise", BackendState::Unknown),
    ] {
        let document = format!(r#"{{"BackendState": "{text}"}}"#);
        assert_eq!(
            parse_status(&document, NOW).unwrap().backend_state,
            expected
        );
    }
    assert_eq!(
        parse_status("not json", NOW).unwrap_err(),
        SourceStatus::Unknown
    );
    assert_eq!(parse_status("[1]", NOW).unwrap_err(), SourceStatus::Unknown);
}

#[test]
fn ping_output_gives_the_round_trip_and_the_path() {
    let derp = parse_pong("pong from laptop (100.64.0.2) via DERP(fra) in 31ms\n").unwrap();
    assert_eq!((derp.rtt_ms, derp.path), (31.0, PathKind::Derp));
    let direct =
        parse_pong("pong from laptop (100.64.0.2) via 198.51.100.9:41641 in 4.5ms").unwrap();
    assert_eq!((direct.rtt_ms, direct.path), (4.5, PathKind::Direct));
    let relay = parse_pong("pong from laptop (100.64.0.2) via peer-relay(1.2.3.4:5:vni:1) in 12ms")
        .unwrap();
    assert_eq!(relay.path, PathKind::Relay);
    assert_eq!(parse_pong("ping \"100.64.0.2\" timed out"), None);
    assert_eq!(parse_pong("pong from x via DERP(a) in fastms"), None);
}

type Script = Arc<Mutex<VecDeque<Result<Fetched, SourceStatus>>>>;

struct Scripted {
    kind: AdapterKind,
    results: Script,
}

impl Source for Scripted {
    fn kind(&self) -> AdapterKind {
        self.kind
    }

    fn fetch(&mut self, _settings: &VpnSettings, _moment: Moment) -> Result<Fetched, SourceStatus> {
        self.results
            .lock()
            .unwrap()
            .pop_front()
            .expect("a scripted result")
    }
}

fn peer(id: &str, path: PathKind) -> Peer {
    let mut peer = blank_peer(id.to_owned());
    peer.path = path;
    peer
}

fn fetched(peers: Vec<Peer>) -> Result<Fetched, SourceStatus> {
    Ok(Fetched {
        peers,
        interfaces: Vec::new(),
        backend_state: None,
    })
}

fn scripted_adapter(results: Vec<Result<Fetched, SourceStatus>>) -> Adapter {
    Adapter::new(Box::new(Scripted {
        kind: AdapterKind::Tailscale,
        results: Arc::new(Mutex::new(results.into())),
    }))
}

fn moment(offset_secs: u64) -> Moment {
    static BASE: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    let base = *BASE.get_or_init(Instant::now);
    Moment {
        wall: NOW + Duration::from_secs(offset_secs),
        mono: base + Duration::from_secs(offset_secs),
    }
}

const RETAIN: Duration = Duration::from_secs(100);

#[test]
fn a_failed_read_keeps_the_last_good_result_as_stale_until_the_window_ends() {
    let mut adapter = scripted_adapter(vec![
        fetched(vec![peer("a", PathKind::Direct)]),
        Err(SourceStatus::Unknown),
        Err(SourceStatus::Unknown),
        fetched(vec![peer("a", PathKind::Direct)]),
    ]);
    let settings = VpnSettings::default();
    let ok = adapter.report(&settings, moment(0), RETAIN);
    assert_eq!(ok.status, SourceStatus::Ok);
    let stale = adapter.report(&settings, moment(60), RETAIN);
    assert_eq!(stale.status, SourceStatus::Stale);
    assert_eq!(stale.collected_at, Some(NOW));
    assert_eq!(stale.peers.as_ref().unwrap().len(), 1);
    let unknown = adapter.report(&settings, moment(200), RETAIN);
    assert_eq!(unknown.status, SourceStatus::Unknown);
    assert!(unknown.peers.is_none());
    let recovered = adapter.report(&settings, moment(260), RETAIN);
    assert_eq!(recovered.status, SourceStatus::Ok);
}

#[test]
fn unsupported_and_denied_never_fall_back_to_old_data() {
    let mut adapter = scripted_adapter(vec![
        fetched(vec![peer("a", PathKind::Direct)]),
        Err(SourceStatus::Denied),
        Err(SourceStatus::Unknown),
        Err(SourceStatus::Unsupported),
    ]);
    let settings = VpnSettings::default();
    adapter.report(&settings, moment(0), RETAIN);
    let denied = adapter.report(&settings, moment(10), RETAIN);
    assert_eq!(denied.status, SourceStatus::Denied);
    assert!(denied.peers.is_none());
    assert_eq!(
        adapter.report(&settings, moment(20), RETAIN).status,
        SourceStatus::Unknown
    );
    assert_eq!(
        adapter.report(&settings, moment(30), RETAIN).status,
        SourceStatus::Unsupported
    );
}

#[test]
fn a_path_change_is_stamped_and_a_first_sight_or_steady_path_is_not() {
    let mut adapter = scripted_adapter(vec![
        fetched(vec![peer("a", PathKind::Derp)]),
        fetched(vec![peer("a", PathKind::Derp)]),
        fetched(vec![peer("a", PathKind::Direct)]),
        fetched(vec![peer("a", PathKind::Direct)]),
        fetched(vec![]),
        fetched(vec![peer("a", PathKind::Direct)]),
    ]);
    let settings = VpnSettings::default();
    let since = |report: AdapterReport| {
        report
            .peers
            .unwrap()
            .first()
            .and_then(|peer| peer.path_since)
    };
    assert_eq!(since(adapter.report(&settings, moment(0), RETAIN)), None);
    assert_eq!(since(adapter.report(&settings, moment(10), RETAIN)), None);
    assert_eq!(
        since(adapter.report(&settings, moment(20), RETAIN)),
        Some(moment(20).wall)
    );
    assert_eq!(
        since(adapter.report(&settings, moment(30), RETAIN)),
        Some(moment(20).wall)
    );
    adapter.report(&settings, moment(40), RETAIN);
    assert_eq!(since(adapter.report(&settings, moment(50), RETAIN)), None);
}

#[test]
fn peers_are_sorted_by_id_and_bounded_with_an_honest_total() {
    let peers: Vec<_> = (0..MAX_PEERS + 5)
        .rev()
        .map(|index| peer(&format!("{index:04}"), PathKind::Unknown))
        .collect();
    let mut adapter = scripted_adapter(vec![fetched(peers)]);
    let report = adapter.report(&VpnSettings::default(), moment(0), RETAIN);
    let listed = report.peers.unwrap();
    assert_eq!(listed.len(), MAX_PEERS);
    assert_eq!(report.total, Some(MAX_PEERS + 5));
    assert_eq!(listed[0].peer_id, "0000");
    assert!(
        listed
            .windows(2)
            .all(|pair| pair[0].peer_id < pair[1].peer_id)
    );
}

fn provider(
    config: &str,
    flags: Flags,
    results: Vec<Result<Fetched, SourceStatus>>,
) -> (tempfile::TempDir, Arc<PolicyHandle>, MeshVpn) {
    let (dir, policy) = policy::testing::handle(EntryPoint::Host, flags);
    fs::write(dir.path().join(CONFIG_FILE), config).unwrap();
    policy.fresh();
    let sources: Vec<Box<dyn Source>> = vec![Box::new(Scripted {
        kind: AdapterKind::Wireguard,
        results: Arc::new(Mutex::new(results.into())),
    })];
    let provider = MeshVpn::with_sources(Arc::clone(&policy), sources);
    (dir, policy, provider)
}

fn context() -> Context {
    Context {
        interval: Duration::from_secs(10),
    }
}

#[test]
fn nothing_is_read_without_the_vpn_inventory_capability() {
    let (_dir, _policy, mut provider) = provider("", Flags::default(), vec![]);
    assert_eq!(provider.grant(), Grant::Withheld);
    assert!(provider.collect(&context()).is_none());
}

#[test]
fn an_enabled_provider_reports_adapters_and_the_toggles_switch_them_off() {
    let (dir, policy, mut provider) = provider(
        "allow_vpn_inventory = true\n",
        Flags::default(),
        vec![fetched(vec![peer("a", PathKind::Direct)]), fetched(vec![])],
    );
    assert_eq!(provider.grant(), Grant::Given);
    let section = provider.collect(&context()).unwrap();
    assert_eq!(section["version"], 1);
    assert_eq!(section["adapters"][0]["kind"], "wireguard");
    assert_eq!(section["adapters"][0]["status"], "ok");
    assert_eq!(section["adapters"][0]["peers"][0]["peerId"], "a");
    fs::write(
        dir.path().join(CONFIG_FILE),
        "allow_vpn_inventory = true\n[vpn]\nwireguard = false\ntailscale = false\n",
    )
    .unwrap();
    policy.fresh();
    assert_eq!(provider.grant(), Grant::Withheld);
    assert!(provider.collect(&context()).is_none());
}

#[test]
fn the_section_is_a_medium_on_change_section() {
    let (_dir, _policy, provider) = provider("", Flags::default(), vec![]);
    assert_eq!(provider.name(), "meshVpn");
    assert_eq!(provider.tier(), Tier::Medium);
    assert_eq!(
        provider.delivery(),
        Delivery::OnChange {
            ignore: &[],
            refresh: REFRESH
        }
    );
}

#[test]
fn the_retention_window_scales_with_the_cadence_and_has_a_floor() {
    assert_eq!(retain_window(Duration::from_secs(2)), STALE_RETAIN_FLOOR);
    assert_eq!(
        retain_window(Duration::from_secs(30)),
        Duration::from_secs(300)
    );
}

#[test]
fn a_missing_client_binary_is_unsupported_for_both_adapters() {
    let missing = vec![PathBuf::from("/nonexistent/nodestats-mesh-tool")];
    let settings = VpnSettings::default();
    assert_eq!(
        WireGuard::with_candidates(missing.clone())
            .fetch(&settings, moment(0))
            .unwrap_err(),
        SourceStatus::Unsupported
    );
    assert_eq!(
        Tailscale::with_candidates(missing)
            .fetch(&settings, moment(0))
            .unwrap_err(),
        SourceStatus::Unsupported
    );
}

#[cfg(unix)]
mod scripted_tools {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn tool(dir: &tempfile::TempDir, name: &str, body: &str) -> PathBuf {
        let path = dir.path().join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[test]
    fn the_wireguard_adapter_runs_the_tool_and_parses_its_dump() {
        let dir = tempfile::tempdir().unwrap();
        let output = dump(fresh_epoch(), 0)
            .replace('\t', "\\t")
            .replace('\n', "\\n");
        let path = tool(&dir, "wg", &format!("printf '{output}'"));
        let fetched = WireGuard::with_candidates(vec![path])
            .fetch(
                &VpnSettings::default(),
                Moment {
                    wall: NOW,
                    mono: Instant::now(),
                },
            )
            .unwrap();
        assert_eq!(fetched.peers.len(), 2);
        assert_eq!(fetched.interfaces.len(), 2);
    }

    #[test]
    fn a_tool_that_is_refused_is_denied() {
        let dir = tempfile::tempdir().unwrap();
        let path = tool(
            &dir,
            "wg",
            "echo 'Unable to access interface: Operation not permitted' >&2; exit 1",
        );
        let error = WireGuard::with_candidates(vec![path])
            .fetch(&VpnSettings::default(), moment(0))
            .unwrap_err();
        assert_eq!(error, SourceStatus::Denied);
    }

    #[test]
    fn a_stalled_tool_is_killed_and_reported_unknown() {
        let dir = tempfile::tempdir().unwrap();
        let path = tool(&dir, "tailscale", "echo '{}'; exit 1");
        let error = Tailscale::with_candidates(vec![path])
            .fetch(&VpnSettings::default(), moment(0))
            .unwrap_err();
        assert_eq!(error, SourceStatus::Unknown);
    }

    #[test]
    fn scheduled_pings_add_a_round_trip_only_when_enabled_and_only_to_online_peers() {
        let dir = tempfile::tempdir().unwrap();
        let status = TAILSCALE_STATUS.replace('\'', "");
        let script = format!(
            "case \"$1\" in status) cat <<'JSON'\n{status}\nJSON\n;; ping) echo 'pong from x (100.64.0.2) via DERP(fra) in 21ms';; esac"
        );
        let path = tool(&dir, "tailscale", &script);
        let mut adapter = Tailscale::with_candidates(vec![path]);
        let off = adapter.fetch(&VpnSettings::default(), moment(0)).unwrap();
        assert!(off.peers.iter().all(|peer| peer.rtt_ms.is_none()));

        let with_ping = VpnSettings {
            ping_interval: Some(Duration::from_secs(300)),
            ..VpnSettings::default()
        };
        let first = adapter.fetch(&with_ping, moment(1)).unwrap();
        let measured: Vec<_> = first
            .peers
            .iter()
            .filter(|peer| peer.rtt_ms.is_some())
            .collect();
        assert!(!measured.is_empty());
        assert!(
            measured
                .iter()
                .all(|peer| peer.online == Some(true) && peer.rtt_at == Some(moment(1).wall))
        );
        assert!(
            first
                .peers
                .iter()
                .filter(|peer| peer.online == Some(false))
                .all(|peer| peer.rtt_ms.is_none())
        );

        let later = adapter.fetch(&with_ping, moment(100)).unwrap();
        assert!(
            later
                .peers
                .iter()
                .any(|peer| peer.rtt_at == Some(moment(1).wall))
        );
        let expired = adapter.fetch(&with_ping, moment(1_200)).unwrap();
        assert!(
            expired
                .peers
                .iter()
                .all(|peer| peer.rtt_at != Some(moment(1).wall))
        );
    }
}

#[test]
fn the_report_has_the_documented_json_shape() {
    let mut adapter = scripted_adapter(vec![Ok(Fetched {
        peers: vec![{
            let mut peer = peer("abc", PathKind::Derp);
            peer.name = Some("laptop".into());
            peer.online = Some(true);
            peer.relay = Some("fra".into());
            peer.handshake = Handshake::Fresh;
            peer.last_handshake_at = Some(NOW);
            peer
        }],
        interfaces: Vec::new(),
        backend_state: Some(BackendState::Running),
    })]);
    let report = adapter.report(&VpnSettings::default(), moment(0), RETAIN);
    let section = render(&[report]).unwrap();
    assert_eq!(
        section,
        json!({
            "version": 1,
            "adapters": [{
                "kind": "tailscale",
                "status": "ok",
                "backendState": "running",
                "total": 1,
                "peers": [{
                    "peerId": "abc",
                    "name": "laptop",
                    "online": true,
                    "path": "derp",
                    "relay": "fra",
                    "handshake": "fresh",
                    "lastHandshakeAt": "2026-12-14T12:00:00Z"
                }]
            }]
        })
    );
}
