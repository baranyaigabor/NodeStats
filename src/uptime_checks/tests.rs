mod support;

use super::{
    guard::{Guard, REFUSAL_TEXT, is_private},
    probe::Prober,
    runner::Runner,
    state::{CheckState, Health, Outcome, TlsInfo},
    tls::not_after,
    *,
};
use crate::{
    config::CONFIG_FILE,
    network_config::{CheckKind, RejectedCheck, Target, UptimeCheck},
    policy::{self, EntryPoint, Flags},
};
use rcgen::{CertificateParams, KeyPair, date_time_ymd};
use serde_json::json;
use std::{
    fs,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    sync::Arc,
    thread,
    time::{Duration, Instant},
};
use support::{LOOPBACK, Reply, authority, closed_port, self_signed, serve, trusted_ca_as_server};
use url::Url;

fn at(seconds: i64) -> OffsetDateTime {
    OffsetDateTime::from_unix_timestamp(seconds).unwrap()
}

fn http_check(url: &str) -> UptimeCheck {
    UptimeCheck {
        name: "probe".into(),
        kind: CheckKind::Http,
        target: Target::Url(Url::parse(url).unwrap()),
        interval: Duration::from_secs(10),
        timeout: Duration::from_secs(5),
        expect_status: None,
        allow_private: false,
        failure_threshold: 2,
    }
}

fn tcp_check(port: u16) -> UptimeCheck {
    UptimeCheck {
        kind: CheckKind::Tcp,
        target: Target::Socket {
            host: "127.0.0.1".into(),
            port,
        },
        ..http_check("http://127.0.0.1/")
    }
}

fn plain_prober() -> Prober {
    Prober::with_roots(authority().roots()).unwrap()
}

fn router() -> support::Handler {
    Arc::new(|path: &str| match path {
        "/ok" => Reply::status(200),
        "/error" => Reply::status(500),
        "/missing" => Reply::status(404),
        "/hop" => Reply::redirect("/ok"),
        "/loop" => Reply::redirect("/loop"),
        "/slow" => Reply::slow(Duration::from_secs(4)),
        _ => Reply::status(204),
    })
}

#[test]
fn a_plain_http_check_is_up_on_success_statuses_and_down_otherwise() {
    let server = serve(None, router());
    let base = format!("http://{}", server.address);
    let prober = plain_prober();
    let up = prober.probe(&http_check(&format!("{base}/ok")));
    assert_eq!(
        (up.ok, up.http_status, up.error.as_deref()),
        (true, Some(200), None)
    );
    assert!(up.latency.is_some());
    assert!(up.tls.is_none());
    let down = prober.probe(&http_check(&format!("{base}/error")));
    assert_eq!((down.ok, down.http_status), (false, Some(500)));
    assert_eq!(down.error.as_deref(), Some("unexpected HTTP status 500"));
    assert!(down.latency.is_some());
}

#[test]
fn an_expected_status_replaces_the_default_range() {
    let server = serve(None, router());
    let base = format!("http://{}", server.address);
    let prober = plain_prober();
    let mut expecting_404 = http_check(&format!("{base}/missing"));
    expecting_404.expect_status = Some(404);
    assert!(prober.probe(&expecting_404).ok);
    let mut expecting_200 = http_check(&format!("{base}/ok"));
    expecting_200.expect_status = Some(204);
    let outcome = prober.probe(&expecting_200);
    assert_eq!(
        (outcome.ok, outcome.error.as_deref()),
        (false, Some("unexpected HTTP status 200"))
    );
}

#[test]
fn redirects_to_the_same_host_are_followed_and_loops_end() {
    let server = serve(None, router());
    let base = format!("http://{}", server.address);
    let prober = plain_prober();
    let followed = prober.probe(&http_check(&format!("{base}/hop")));
    assert_eq!((followed.ok, followed.http_status), (true, Some(200)));
    let looping = prober.probe(&http_check(&format!("{base}/loop")));
    assert!(!looping.ok);
    assert_eq!(looping.error.as_deref(), Some("too many redirects"));
}

#[test]
fn a_redirect_to_another_private_address_needs_a_private_target_and_the_allow_private_option() {
    let other = serve(None, router());
    let location = format!("http://{}/ok", other.address);
    let handler: support::Handler = Arc::new(move |_| Reply::redirect(location.clone()));
    let origin = serve(None, handler);
    let url = format!("http://{}/start", origin.address);
    let prober = plain_prober();
    let blocked = prober.probe(&http_check(&url));
    assert_eq!(
        (blocked.ok, blocked.error.as_deref()),
        (false, Some(REFUSAL_TEXT))
    );
    let mut allowed = http_check(&url);
    allowed.allow_private = true;
    let followed = prober.probe(&allowed);
    assert_eq!((followed.ok, followed.http_status), (true, Some(200)));
}

#[test]
fn a_slow_server_ends_in_a_bounded_failure_at_the_timeout() {
    let server = serve(None, router());
    let mut check = http_check(&format!("http://{}/slow", server.address));
    check.timeout = Duration::from_secs(1);
    let started = Instant::now();
    let outcome = plain_prober().probe(&check);
    assert!(!outcome.ok);
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(
        outcome
            .error
            .is_some_and(|text| text.chars().count() <= 160)
    );
    assert_eq!(outcome.http_status, None);
}

#[test]
fn failures_never_repeat_the_url_or_its_query_string() {
    let port = closed_port();
    let outcome = plain_prober().probe(&http_check(&format!(
        "http://127.0.0.1:{port}/path?token=SECRET#frag"
    )));
    assert!(!outcome.ok);
    let text = outcome.error.unwrap();
    assert!(text.starts_with("connection failed"), "{text}");
    assert!(!text.contains("SECRET") && !text.contains("token"));
}

const NOT_BEFORE: (i32, u8, u8) = (2024, 1, 1);

#[test]
fn a_trusted_certificate_gives_up_with_the_expiry_date() {
    let ca = authority();
    let server = serve(Some(ca.issue(NOT_BEFORE, (2099, 3, 4), LOOPBACK)), router());
    let prober = Prober::with_roots(ca.roots()).unwrap();
    let outcome = prober.probe(&http_check(&format!("https://{}/ok", server.address)));
    assert_eq!((outcome.ok, outcome.http_status), (true, Some(200)));
    let tls = outcome.tls.unwrap();
    assert_eq!(tls.error, None);
    let expected = date_time_ymd(2099, 3, 4);
    assert_eq!(
        tls.not_after.unwrap().unix_timestamp(),
        expected.unix_timestamp()
    );
}

#[test]
fn an_expired_certificate_is_down_and_still_reports_its_expiry() {
    let ca = authority();
    let server = serve(
        Some(ca.issue((2020, 1, 1), (2021, 1, 1), LOOPBACK)),
        router(),
    );
    let prober = Prober::with_roots(ca.roots()).unwrap();
    let outcome = prober.probe(&http_check(&format!("https://{}/ok", server.address)));
    assert!(!outcome.ok);
    assert_eq!(outcome.http_status, None);
    assert_eq!(
        outcome.error.as_deref(),
        Some("TLS validation failed: certificate has expired")
    );
    let tls = outcome.tls.unwrap();
    assert_eq!(tls.error.as_deref(), Some("certificate has expired"));
    assert_eq!(
        tls.not_after.unwrap().date(),
        date_time_ymd(2021, 1, 1).date()
    );
}

#[test]
fn a_self_signed_certificate_is_down_with_an_unknown_issuer() {
    let server = serve(
        Some(self_signed(NOT_BEFORE, (2099, 1, 1), LOOPBACK)),
        router(),
    );
    let outcome = plain_prober().probe(&http_check(&format!("https://{}/ok", server.address)));
    assert!(!outcome.ok);
    let tls = outcome.tls.unwrap();
    assert_eq!(
        tls.error.as_deref(),
        Some("certificate is self-signed or issued by an unknown authority")
    );
    assert!(tls.not_after.is_some());
}

#[test]
fn a_ca_certificate_presented_as_the_server_certificate_gets_a_readable_error() {
    let (identity, roots) = trusted_ca_as_server(NOT_BEFORE, (2099, 1, 1), LOOPBACK);
    let server = serve(Some(identity), router());
    let prober = Prober::with_roots(roots).unwrap();
    let outcome = prober.probe(&http_check(&format!("https://{}/ok", server.address)));
    assert!(!outcome.ok);
    let error = outcome.tls.unwrap().error.unwrap();
    assert!(error.starts_with("certificate rejected: "), "{error}");
    assert!(!error.contains("OtherError"), "{error}");
}

#[test]
fn a_certificate_for_another_name_is_down() {
    let ca = authority();
    let other = IpAddr::V4(Ipv4Addr::new(10, 9, 8, 7));
    let server = serve(Some(ca.issue(NOT_BEFORE, (2099, 1, 1), other)), router());
    let prober = Prober::with_roots(ca.roots()).unwrap();
    let outcome = prober.probe(&http_check(&format!("https://{}/ok", server.address)));
    assert!(!outcome.ok);
    assert_eq!(
        outcome.tls.unwrap().error.as_deref(),
        Some("certificate is not valid for the host name")
    );
}

#[test]
fn the_expiry_reader_handles_utc_and_generalized_times_and_rejects_garbage() {
    for (year, month, day) in [(2036, 3, 4), (2055, 6, 7), (2049, 12, 31), (1999, 1, 2)] {
        let key = KeyPair::generate().unwrap();
        let mut params = CertificateParams::new(vec!["example.test".to_owned()]).unwrap();
        params.not_before = date_time_ymd(1990, 1, 1);
        params.not_after = date_time_ymd(year, month, day);
        let cert = params.self_signed(&key).unwrap();
        let parsed = not_after(cert.der().as_ref()).unwrap();
        assert_eq!(
            parsed.unix_timestamp(),
            date_time_ymd(year, month, day).unix_timestamp(),
            "{year}"
        );
        assert_eq!(
            not_after(&cert.der().as_ref()[..cert.der().len() - 10]),
            None
        );
    }
    assert_eq!(not_after(&[]), None);
    assert_eq!(not_after(&[0x30, 0x84, 0xff, 0xff, 0xff, 0xff]), None);
    assert_eq!(not_after(&vec![0x30; 70_000]), None);
}

#[test]
fn a_tcp_check_connects_or_fails_with_a_short_reason() {
    let listener = std::net::TcpListener::bind((LOOPBACK, 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let prober = plain_prober();
    let up = prober.probe(&tcp_check(port));
    assert_eq!((up.ok, up.http_status, up.error), (true, None, None));
    assert!(up.latency.is_some());
    drop(listener);
    let down = prober.probe(&tcp_check(closed_port()));
    assert!(!down.ok);
    assert!(down.error.unwrap().starts_with("connection failed"));
    assert!(down.latency.is_none());
}

#[test]
fn the_private_address_rule_covers_local_shared_and_mapped_addresses() {
    let private: [IpAddr; 9] = [
        "127.0.0.1".parse().unwrap(),
        "10.1.2.3".parse().unwrap(),
        "172.16.0.9".parse().unwrap(),
        "192.168.1.1".parse().unwrap(),
        "169.254.169.254".parse().unwrap(),
        "100.64.0.7".parse().unwrap(),
        IpAddr::V6(Ipv6Addr::LOCALHOST),
        "fd00::1".parse().unwrap(),
        "::ffff:10.0.0.1".parse().unwrap(),
    ];
    assert!(private.iter().all(|address| is_private(*address)));
    let public: [IpAddr; 3] = [
        "93.184.216.34".parse().unwrap(),
        "100.128.0.1".parse().unwrap(),
        "2606:4700::1111".parse().unwrap(),
    ];
    assert!(public.iter().all(|address| !is_private(*address)));
}

#[test]
fn the_guard_lets_the_target_through_and_stops_other_private_addresses() {
    let guard = Guard::new("127.0.0.1:9", false);
    let resolver = guard.resolver();
    assert!(ureq::Resolver::resolve(&resolver, "127.0.0.1:9").is_ok());
    assert!(ureq::Resolver::resolve(&resolver, "127.0.0.1:10").is_err());
    assert!(guard.refused());
    assert!(ureq::Resolver::resolve(&resolver, "93.184.216.34:80").is_ok());
}

fn up() -> Outcome {
    Outcome {
        ok: true,
        latency: Some(Duration::from_millis(12)),
        http_status: Some(200),
        error: None,
        tls: None,
    }
}

#[test]
fn a_check_turns_down_only_after_the_failure_threshold_and_recovers_at_once() {
    let mut state = CheckState::default();
    assert_eq!(state.health, Health::Unknown);
    state.apply(Outcome::failed("boom"), 2, at(10));
    assert_eq!(
        (state.health, state.consecutive_failures, state.changed_at),
        (Health::Unknown, 1, None)
    );
    state.apply(up(), 2, at(20));
    assert_eq!(
        (state.health, state.consecutive_failures, state.changed_at),
        (Health::Up, 0, Some(at(20)))
    );
    state.apply(Outcome::failed("boom"), 2, at(30));
    assert_eq!(
        (state.health, state.consecutive_failures, state.changed_at),
        (Health::Up, 1, Some(at(20)))
    );
    state.apply(Outcome::failed("boom"), 2, at(40));
    assert_eq!(
        (state.health, state.consecutive_failures, state.changed_at),
        (Health::Down, 2, Some(at(40)))
    );
    state.apply(Outcome::failed("boom"), 2, at(50));
    assert_eq!(
        (state.health, state.consecutive_failures, state.changed_at),
        (Health::Down, 3, Some(at(40)))
    );
    state.apply(up(), 2, at(60));
    assert_eq!(
        (state.health, state.consecutive_failures, state.changed_at),
        (Health::Up, 0, Some(at(60)))
    );
    assert_eq!(
        (state.latency_ms, state.http_status, state.error),
        (Some(12), Some(200), None)
    );
}

#[test]
fn the_certificate_expiry_survives_probes_that_never_reach_the_handshake() {
    let mut state = CheckState::default();
    let tls = TlsInfo {
        error: Some("certificate has expired".into()),
        not_after: Some(at(1_000)),
    };
    state.apply(
        Outcome {
            tls: Some(tls),
            ..Outcome::failed("TLS validation failed")
        },
        1,
        at(1),
    );
    state.apply(Outcome::failed("connection failed: refused"), 1, at(2));
    assert_eq!(
        state.tls,
        Some(TlsInfo {
            error: None,
            not_after: Some(at(1_000))
        })
    );
    state.apply(
        Outcome {
            tls: Some(TlsInfo {
                error: None,
                not_after: Some(at(2_000)),
            }),
            ..up()
        },
        1,
        at(3),
    );
    assert_eq!(state.tls.unwrap().not_after, Some(at(2_000)));
}

#[test]
fn the_section_reports_state_days_remaining_and_hides_secrets() {
    let mut check = http_check("https://user-visible.example:8443/status?token=SECRET#part");
    check.name = "site".into();
    let mut state = CheckState::default();
    let now = at(1_800_000_000);
    let tls = TlsInfo {
        error: None,
        not_after: Some(now + Duration::from_secs(10 * 86_400 + 3_600)),
    };
    state.apply(
        Outcome {
            tls: Some(tls),
            ..up()
        },
        2,
        now,
    );
    let expired = TlsInfo {
        error: Some("certificate has expired".into()),
        not_after: Some(now - Duration::from_secs(86_400 + 60)),
    };
    let mut second = CheckState::default();
    second.apply(
        Outcome {
            tls: Some(expired),
            ..Outcome::failed("TLS validation failed: certificate has expired")
        },
        1,
        now,
    );
    let mut tcp = tcp_check(25);
    tcp.name = "mail".into();
    let rejected = [RejectedCheck {
        name: "bad".into(),
        reason: "the name is used by another check".into(),
    }];
    let section = render(&[(check, state), (tcp, second)], &rejected, now).unwrap();
    let text = section.to_string();
    assert!(!text.contains("SECRET") && !text.contains("token") && !text.contains("part"));
    assert_eq!(
        section["checks"][0],
        json!({
            "name": "site", "kind": "http", "target": "https://user-visible.example:8443/status",
            "intervalSeconds": 10, "timeoutSeconds": 5, "failureThreshold": 2, "state": "up",
            "lastProbeOk": true, "consecutiveFailures": 0, "checkedAt": "2027-01-15T08:00:00Z",
            "changedAt": "2027-01-15T08:00:00Z", "latencyMs": 12, "httpStatus": 200,
            "tls": {"notAfter": "2027-01-25T09:00:00Z", "daysRemaining": 10}
        })
    );
    assert_eq!(section["checks"][1]["target"], "127.0.0.1:25");
    assert_eq!(section["checks"][1]["state"], "down");
    assert_eq!(section["checks"][1]["tls"]["daysRemaining"], -2);
    assert_eq!(
        section["rejected"],
        json!([{"name": "bad", "reason": "the name is used by another check"}])
    );
    assert_eq!(section["version"], 1);
}

fn wait_for<T>(mut probe: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(found) = probe() {
            return found;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for the runner"
        );
        thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn the_runner_probes_in_the_background_keeps_state_and_drops_removed_checks() {
    let server = serve(None, router());
    let mut check = http_check(&format!("http://{}/ok", server.address));
    check.name = "local".into();
    let mut runner = Runner::new(plain_prober());
    runner.sync(&[check.clone()]);
    let state = wait_for(|| {
        runner
            .snapshot()
            .pop()
            .filter(|(_, state)| state.checked_at.is_some())
            .map(|(_, state)| state)
    });
    assert_eq!((state.health, state.http_status), (Health::Up, Some(200)));
    runner.sync(&[check.clone()]);
    assert_eq!(runner.snapshot()[0].1.checked_at, state.checked_at);
    let mut changed = check.clone();
    changed.expect_status = Some(204);
    runner.sync(&[changed]);
    assert_eq!(runner.snapshot()[0].1.checked_at, None);
    runner.sync(&[]);
    assert!(runner.snapshot().is_empty());
}

#[test]
fn the_runner_never_runs_more_probes_at_once_than_its_cap() {
    let running = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let peak = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (running_in, peak_in) = (Arc::clone(&running), Arc::clone(&peak));
    let handler: support::Handler = Arc::new(move |_| {
        let now = running_in.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        peak_in.fetch_max(now, std::sync::atomic::Ordering::SeqCst);
        thread::sleep(Duration::from_millis(300));
        running_in.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        Reply::status(200)
    });
    let server = serve(None, handler);
    let checks: Vec<UptimeCheck> = (0..10)
        .map(|index| UptimeCheck {
            name: format!("check-{index}"),
            ..http_check(&format!("http://{}/ok", server.address))
        })
        .collect();
    let mut runner = Runner::new(plain_prober());
    runner.sync(&checks);
    wait_for(|| {
        (runner
            .snapshot()
            .iter()
            .all(|(_, state)| state.checked_at.is_some()))
        .then_some(())
    });
    assert!(peak.load(std::sync::atomic::Ordering::SeqCst) <= runner::MAX_CONCURRENT_PROBES);
}

#[test]
fn the_provider_follows_the_configuration_and_keeps_sending_an_empty_section_when_it_is_cleared() {
    let server = serve(None, router());
    let (dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let mut provider = UptimeChecks::with_prober(Arc::clone(&policy), plain_prober());
    let context = Context {
        interval: Duration::from_secs(10),
    };
    let unconfigured = provider.collect(&context).unwrap();
    assert_eq!(unconfigured["checks"], json!([]));
    assert_eq!(unconfigured["rejected"], json!([]));
    assert_eq!(unconfigured["version"], SECTION_VERSION);
    let config = format!(
        "[[uptime.check]]\nname = \"local\"\nkind = \"http\"\ntarget = \"http://{}/ok?token=SECRET\"\ninterval_s = 10\ntimeout_s = 2\n\n[[uptime.check]]\nname = \"bad\"\nkind = \"tcp\"\ntarget = \"no-port\"\n",
        server.address
    );
    fs::write(dir.path().join(CONFIG_FILE), config).unwrap();
    policy.fresh();
    let section = wait_for(|| {
        let section = provider.collect(&context)?;
        (section["checks"][0]["state"] == "up").then_some(section)
    });
    assert_eq!(section["checks"][0]["name"], "local");
    assert_eq!(section["rejected"][0]["name"], "bad");
    assert!(!section.to_string().contains("SECRET"));
    fs::write(dir.path().join(CONFIG_FILE), "").unwrap();
    policy.fresh();
    let cleared = provider.collect(&context).unwrap();
    assert_eq!(cleared["checks"], json!([]));
    assert_eq!(provider.collect(&context).unwrap()["checks"], json!([]));
}

#[test]
fn the_section_is_a_medium_on_change_section() {
    let (_dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let provider = UptimeChecks::with_prober(policy, plain_prober());
    assert_eq!(provider.name(), "uptimeChecks");
    assert_eq!(provider.tier(), Tier::Medium);
    assert_eq!(
        provider.delivery(),
        Delivery::OnChange {
            ignore: &[],
            refresh: REFRESH
        }
    );
}
