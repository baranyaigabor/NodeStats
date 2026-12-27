//! Tests of the network speed test. The measurements run against local servers of `server.rs`, never against the
//! internet: the public list is replaced by a local list through the configuration. The phase limits are shortened
//! through [`Timing`], never through the standard values.

mod server;

use super::{
    engine::{self, Inputs, Timing},
    http,
    live::LiveFile,
    settings::{LIST_URL, NetworkConfig},
    wire::{EndedBy, Provider, Sample, TransferPhase},
};
use crate::benchmark::{
    Cancel, Store, VolumeSpace,
    model::{Limits, RunMode, RunStatus, Settings},
    runner::{RunError, Runner},
};
use rustls::{
    RootCertStore,
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
};
use server::{Behaviour, LIST_PATH, Server, start, start_tls};
use std::{
    fs,
    path::Path,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

/// Timing of the tests: the same rules as the specification at a fraction of the length.
fn quick() -> Timing {
    Timing {
        phase: Duration::from_millis(1500),
        budget: Duration::from_secs(12),
        warmup: Duration::from_millis(200),
        stable_from: Duration::from_secs(10),
        stable_every: Duration::from_millis(500),
        scale_at: Duration::from_millis(300),
        sample_every: Duration::from_millis(100),
        live_every: Duration::from_millis(200),
        loaded_ping_every: Duration::from_millis(250),
        ping_gap: Duration::from_millis(5),
        ping_discard: 2,
        ping_count: 12,
        preflight: Duration::from_millis(50),
        probe: Duration::from_secs(1),
    }
}

const MIB: u64 = 1024 * 1024;
/// More than the fastest local line moves in a shortened phase, so a test that is about time never ends by data.
const NO_LIMIT: u64 = 1 << 40;

fn config(list_url: String, max_phase_bytes: u64, roots: RootCertStore) -> NetworkConfig {
    NetworkConfig {
        max_phase_bytes,
        apple_url: None,
        list_url,
        roots,
    }
}

fn run_in(dir: &Path, config: &NetworkConfig, timing: Timing, cancel: &Cancel) -> engine::Outcome {
    let live = LiveFile::new(dir);
    engine::run(Inputs {
        run_id: "test-run",
        started_at: String::from("2026-12-25T10:00:00Z"),
        requested_bytes: None,
        config,
        timing,
        cancel,
        channel: None,
        live: &live,
    })
}

fn run(config: &NetworkConfig, timing: Timing, cancel: &Cancel) -> engine::Outcome {
    let dir = tempfile::tempdir().unwrap();
    run_in(dir.path(), config, timing, cancel)
}

/// One entry of the list, for a local server with the paths the list uses.
fn entry(server: &Server, name: &str, sponsor: &str) -> String {
    format!(
        r#"{{"name":"{name}","server":"{}/","dlURL":"garbage.php","ulURL":"empty.php","pingURL":"empty.php","sponsorName":"{sponsor}"}}"#,
        server.url()
    )
}

fn list_of(entries: &[String]) -> String {
    format!("[{}]", entries.join(","))
}

/// A local server that serves `body` as its list.
fn list_server(body: &str) -> Server {
    start(Behaviour {
        list: Some(body.to_owned()),
        ..Behaviour::default()
    })
}

/// A local list that names the given servers, in this order.
fn list_naming(servers: &[(&Server, &str, &str)]) -> Server {
    let entries: Vec<String> = servers
        .iter()
        .map(|(server, name, sponsor)| entry(server, name, sponsor))
        .collect();
    list_server(&list_of(&entries))
}

/// The bytes that the samples of a phase stand for: every speed times the time since the sample before it.
fn sampled_bytes(samples: &[Sample], phase: TransferPhase) -> f64 {
    let mut before = 0;
    samples
        .iter()
        .filter(|sample| sample.phase == phase)
        .map(|sample| {
            let seconds = (sample.at_ms - before) as f64 / 1000.0;
            before = sample.at_ms;
            sample.mbps * 1_000_000.0 / 8.0 * seconds
        })
        .sum()
}

#[test]
fn a_run_completes_with_every_phase_on_the_paths_of_the_list() {
    let server = start(Behaviour {
        endless: true,
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let config = config(list.list_url(), 64 * MIB, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(
        outcome.status,
        RunStatus::Completed,
        "{:?}",
        outcome.report.error
    );
    let report = outcome.report;
    assert_eq!(report.server_name.as_deref(), Some("Local"));
    assert_eq!(report.host, "127.0.0.1");
    assert!(report.skipped.is_empty());
    let ping = report.ping.expect("a ping");
    assert!(ping.unloaded_ms >= 0.0 && ping.jitter_ms >= 0.0);
    assert!(report.download.expect("a download").bytes > 0);
    assert!(report.upload.expect("an upload").bytes > 0);
    assert!(!report.samples.is_empty());

    let paths = server.paths();
    assert!(paths.contains(&String::from("GET /empty.php")), "{paths:?}");
    assert!(
        paths.contains(&String::from("GET /garbage.php?ckSize=100")),
        "{paths:?}"
    );
    assert!(
        paths.contains(&String::from("POST /empty.php")),
        "{paths:?}"
    );
    assert!(list.paths().contains(&format!("GET {LIST_PATH}")));
}

#[test]
fn the_nearest_server_of_the_list_is_measured_and_the_others_are_not_downloaded_from() {
    let alpha = start(Behaviour {
        endless: true,
        ..Behaviour::default()
    });
    let bravo = start(Behaviour {
        endless: true,
        ping_delay: Duration::from_millis(30),
        ..Behaviour::default()
    });
    let charlie = start(Behaviour {
        endless: true,
        ping_delay: Duration::from_millis(60),
        ..Behaviour::default()
    });
    // The list names the far servers first: the choice is by the probe, not by the order of the list.
    let list = list_naming(&[
        (&charlie, "Charlie", "Sponsor C"),
        (&bravo, "Bravo", "Sponsor B"),
        (&alpha, "Alpha", "Sponsor A"),
    ]);
    let config = config(list.list_url(), 64 * MIB, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(
        outcome.status,
        RunStatus::Completed,
        "{:?}",
        outcome.report.error
    );
    assert_eq!(
        outcome.report.server_name.as_deref(),
        Some("Alpha (Sponsor A)")
    );
    assert!(alpha.downloads() > 0);
    assert_eq!(bravo.downloads(), 0, "only the nearest server is measured");
    assert_eq!(charlie.downloads(), 0);
}

#[test]
fn a_nearer_server_that_fails_in_its_ping_phase_is_left_for_the_next_nearest() {
    // Two probe pings succeed, the ping phase that follows answers HTTP 500.
    let alpha = start(Behaviour {
        endless: true,
        ping_fail_after: Some((2, 500)),
        ..Behaviour::default()
    });
    let bravo = start(Behaviour {
        endless: true,
        ping_delay: Duration::from_millis(30),
        ..Behaviour::default()
    });
    let list = list_naming(&[
        (&alpha, "Alpha", "Sponsor A"),
        (&bravo, "Bravo", "Sponsor B"),
    ]);
    let config = config(list.list_url(), 64 * MIB, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(
        outcome.status,
        RunStatus::Completed,
        "{:?}",
        outcome.report.error
    );
    let report = outcome.report;
    assert_eq!(report.server_name.as_deref(), Some("Bravo (Sponsor B)"));
    assert_eq!(report.skipped.len(), 1);
    assert_eq!(report.skipped[0].server, "Alpha (Sponsor A)");
    assert!(
        report.skipped[0].reason.contains("500"),
        "{:?}",
        report.skipped
    );
    assert!(report.download.is_some() && report.upload.is_some());
}

/// The settings of a run that tries `apple` first and then the servers of `list`.
fn with_apple(apple: &Server, list: &Server) -> NetworkConfig {
    NetworkConfig {
        apple_url: Some(apple.url()),
        ..config(list.list_url(), 64 * MIB, RootCertStore::empty())
    }
}

#[test]
fn apple_is_measured_first_and_the_list_is_not_even_read() {
    let apple = start(Behaviour {
        endless: true,
        ..Behaviour::default()
    });
    let list = list_naming(&[]);
    let outcome = run(&with_apple(&apple, &list), quick(), &Cancel::default());
    assert_eq!(
        outcome.status,
        RunStatus::Completed,
        "{:?}",
        outcome.report.error
    );
    let report = outcome.report;
    assert_eq!(report.provider, Some(Provider::Apple));
    assert_eq!(report.server_name, None);
    assert!(report.skipped.is_empty());
    assert!(report.download.is_some() && report.upload.is_some());
    assert!(list.paths().is_empty(), "{:?}", list.paths());
    for path in ["/api/v1/gm/small", "/api/v1/gm/large", "/api/v1/gm/slurp"] {
        assert!(
            apple.paths().iter().any(|seen| seen.ends_with(path)),
            "{path}"
        );
    }
}

#[test]
fn librespeed_takes_over_when_apple_limits_or_breaks_and_no_figure_is_mixed() {
    for behaviour in [
        Behaviour {
            all_status: Some(429),
            ..Behaviour::default()
        },
        Behaviour {
            cut_after: Some(300_000),
            ..Behaviour::default()
        },
    ] {
        let apple = start(behaviour);
        let alpha = start(Behaviour {
            endless: true,
            ..Behaviour::default()
        });
        let list = list_naming(&[(&alpha, "Alpha", "Sponsor A")]);
        let outcome = run(&with_apple(&apple, &list), quick(), &Cancel::default());
        assert_eq!(
            outcome.status,
            RunStatus::Completed,
            "{:?}",
            outcome.report.error
        );
        let report = outcome.report;
        assert_eq!(report.provider, Some(Provider::Librespeed));
        assert_eq!(report.server_name.as_deref(), Some("Alpha (Sponsor A)"));
        assert_eq!(report.skipped.len(), 1);
        assert_eq!(report.skipped[0].server, "Apple");
        assert!(alpha.downloads() > 0);
    }
}

#[test]
fn when_apple_and_the_list_both_fail_the_error_names_both() {
    let apple = start(Behaviour {
        all_status: Some(503),
        ..Behaviour::default()
    });
    let list = start(Behaviour::default());
    let outcome = run(&with_apple(&apple, &list), quick(), &Cancel::default());
    assert_eq!(outcome.status, RunStatus::Failed);
    assert_eq!(outcome.report.provider, None);
    let error = outcome.report.error.unwrap();
    assert!(
        error.contains("Apple: ") && error.contains("503"),
        "{error}"
    );
    assert!(
        error.contains("LibreSpeed: ") && error.contains("404"),
        "{error}"
    );
}

#[test]
fn a_429_during_the_download_falls_back_and_keeps_no_figure_of_the_refused_server() {
    let alpha = start(Behaviour {
        down_status: Some(429),
        ..Behaviour::default()
    });
    let bravo = start(Behaviour {
        endless: true,
        ping_delay: Duration::from_millis(30),
        ..Behaviour::default()
    });
    let list = list_naming(&[(&alpha, "Alpha", ""), (&bravo, "Bravo", "")]);
    let config = config(list.list_url(), 64 * MIB, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(
        outcome.status,
        RunStatus::Completed,
        "{:?}",
        outcome.report.error
    );
    let report = outcome.report;
    assert_eq!(report.server_name.as_deref(), Some("Bravo"));
    assert!(
        report.skipped[0].reason.contains("429"),
        "{:?}",
        report.skipped
    );
    assert!(bravo.downloads() > 0);
}

#[test]
fn a_break_in_the_middle_of_a_download_falls_back_without_mixing_figures() {
    let alpha = start(Behaviour {
        endless: true,
        cut_after: Some(100_000),
        ..Behaviour::default()
    });
    let bravo = start(Behaviour {
        endless: true,
        ping_delay: Duration::from_millis(30),
        ..Behaviour::default()
    });
    let list = list_naming(&[(&alpha, "Alpha", ""), (&bravo, "Bravo", "")]);
    let limit = 2 * MIB;
    let config = config(list.list_url(), limit, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(
        outcome.status,
        RunStatus::Completed,
        "{:?}",
        outcome.report.error
    );
    let report = outcome.report;
    assert_eq!(report.server_name.as_deref(), Some("Bravo"));
    assert!(
        report.skipped[0].reason.contains("lost"),
        "{:?}",
        report.skipped
    );
    let download = report.download.expect("a download");
    assert_eq!(download.ended_by, EndedBy::Bytes);
    assert_eq!(
        download.bytes, limit,
        "only the bytes of the measured server count"
    );
    let sampled = sampled_bytes(&report.samples, TransferPhase::Download);
    assert!(
        (sampled - download.bytes as f64).abs() < download.bytes as f64 * 0.05,
        "{sampled} against {}",
        download.bytes
    );
}

#[test]
fn when_every_server_fails_each_short_reason_is_named_and_at_most_three_are_tried() {
    let alpha = start(Behaviour {
        down_status: Some(429),
        ..Behaviour::default()
    });
    let bravo = start(Behaviour {
        down_status: Some(500),
        ping_delay: Duration::from_millis(20),
        ..Behaviour::default()
    });
    let charlie = start(Behaviour {
        down_status: Some(503),
        ping_delay: Duration::from_millis(40),
        ..Behaviour::default()
    });
    let delta = start(Behaviour {
        endless: true,
        ping_delay: Duration::from_millis(60),
        ..Behaviour::default()
    });
    let list = list_naming(&[
        (&alpha, "Alpha", ""),
        (&bravo, "Bravo", ""),
        (&charlie, "Charlie", ""),
        (&delta, "Delta", ""),
    ]);
    let config = config(list.list_url(), 64 * MIB, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(outcome.status, RunStatus::Failed);
    let report = outcome.report;
    let error = report.error.unwrap_or_default();
    for expected in [
        "Alpha", "Bravo", "Charlie", "HTTP 429", "HTTP 500", "HTTP 503",
    ] {
        assert!(error.contains(expected), "{expected} missing from {error}");
    }
    assert_eq!(report.skipped.len(), 3);
    assert!(report.ping.is_none() && report.download.is_none());
    assert!(report.host.is_empty());
    assert_eq!(delta.downloads(), 0, "the fourth server is never attempted");
}

#[test]
fn a_429_on_the_list_says_when_to_come_back() {
    let list = start(Behaviour {
        all_status: Some(429),
        ..Behaviour::default()
    });
    let config = config(list.list_url(), 64 * MIB, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(outcome.status, RunStatus::Failed);
    let error = outcome.report.error.unwrap_or_default();
    assert!(error.contains("Try again in 60 minutes"), "{error}");
    assert!(error.contains("429"), "{error}");
}

#[test]
fn a_list_that_cannot_be_read_is_a_failed_run_with_the_reason() {
    let list = start(Behaviour {
        all_status: Some(500),
        ..Behaviour::default()
    });
    let config = config(list.list_url(), 64 * MIB, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(outcome.status, RunStatus::Failed);
    assert!(
        outcome
            .report
            .error
            .unwrap_or_default()
            .contains("HTTP 500")
    );
}

#[test]
fn a_server_list_over_256_kib_is_refused() {
    let list = list_server(&format!("[{}]", " ".repeat(300 * 1024)));
    let config = config(list.list_url(), 64 * MIB, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(outcome.status, RunStatus::Failed);
    assert!(outcome.report.error.unwrap_or_default().contains("256 KiB"));
}

#[test]
fn a_private_address_in_the_list_is_never_connected_and_the_others_are_used() {
    let healthy = start(Behaviour {
        endless: true,
        ..Behaviour::default()
    });
    let body = list_of(&[
        String::from(
            r#"{"name":"Home","server":"https://10.20.30.40/","dlURL":"garbage.php","ulURL":"empty.php","pingURL":"empty.php"}"#,
        ),
        entry(&healthy, "Local", ""),
    ]);
    let list = list_server(&body);
    let config = config(list.list_url(), 64 * MIB, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(
        outcome.status,
        RunStatus::Completed,
        "{:?}",
        outcome.report.error
    );
    assert_eq!(outcome.report.server_name.as_deref(), Some("Local"));
    assert!(
        outcome.report.skipped.is_empty(),
        "the refused entry is never tried, so it is not skipped either"
    );
}

#[test]
fn a_list_address_in_a_private_network_is_refused_before_anything_is_sent() {
    let config = config(
        String::from("https://10.20.30.40/backend-servers/servers.php"),
        64 * MIB,
        RootCertStore::empty(),
    );
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(outcome.status, RunStatus::Failed);
    let error = outcome.report.error.unwrap_or_default();
    assert!(error.contains("not allowed"), "{error}");
}

#[test]
fn a_cancel_stops_the_run_and_never_falls_back_to_another_server() {
    let alpha = start(Behaviour {
        endless: true,
        ..Behaviour::default()
    });
    let bravo = start(Behaviour {
        endless: true,
        ping_delay: Duration::from_millis(30),
        ..Behaviour::default()
    });
    let list = list_naming(&[(&alpha, "Alpha", ""), (&bravo, "Bravo", "")]);
    let config = config(list.list_url(), NO_LIMIT, RootCertStore::empty());
    let cancel = Cancel::default();
    let status = thread::scope(|scope| {
        let worker = scope.spawn(|| run(&config, quick(), &cancel).status);
        thread::sleep(Duration::from_millis(600));
        cancel.cancel();
        worker.join().unwrap()
    });
    assert_eq!(status, RunStatus::Cancelled);
    assert!(alpha.downloads() > 0);
    assert_eq!(bravo.downloads(), 0, "a stop by the user never falls back");
}

#[test]
fn a_cancel_closes_the_traffic_within_200_milliseconds() {
    let server = start(Behaviour {
        endless: true,
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let config = config(list.list_url(), NO_LIMIT, RootCertStore::empty());
    let cancel = Cancel::default();
    let timing = Timing {
        phase: Duration::from_secs(10),
        budget: Duration::from_secs(25),
        ..quick()
    };
    let cancelled_at = Mutex::new(None);
    let returned_at = Mutex::new(None);
    let status = thread::scope(|scope| {
        let worker = scope.spawn(|| {
            let outcome = run(&config, timing, &cancel);
            *returned_at.lock().unwrap() = Some(Instant::now());
            outcome.status
        });
        thread::sleep(Duration::from_millis(600));
        *cancelled_at.lock().unwrap() = Some(Instant::now());
        cancel.cancel();
        worker.join().unwrap()
    });
    let stopped = returned_at.lock().unwrap().unwrap();
    let asked = cancelled_at.lock().unwrap().unwrap();
    let took = stopped.saturating_duration_since(asked);
    eprintln!("cancel closed the traffic in {} ms", took.as_millis());
    assert_eq!(status, RunStatus::Cancelled);
    assert!(
        took < Duration::from_millis(200),
        "the cancel took {} ms",
        took.as_millis()
    );
}

#[test]
fn the_time_budget_stops_the_run_and_never_falls_back_to_another_server() {
    let alpha = start(Behaviour {
        endless: true,
        ..Behaviour::default()
    });
    let bravo = start(Behaviour {
        endless: true,
        ping_delay: Duration::from_millis(30),
        ..Behaviour::default()
    });
    let list = list_naming(&[(&alpha, "Alpha", ""), (&bravo, "Bravo", "")]);
    let config = config(list.list_url(), NO_LIMIT, RootCertStore::empty());
    let timing = Timing {
        budget: Duration::from_millis(1200),
        probe: Duration::from_millis(300),
        ..quick()
    };
    let outcome = run(&config, timing, &Cancel::default());
    assert_eq!(outcome.status, RunStatus::Failed);
    assert!(
        outcome
            .report
            .error
            .unwrap_or_default()
            .contains("time budget")
    );
    assert_eq!(bravo.downloads(), 0, "the budget never falls back");
}

#[test]
fn eight_streams_run_on_a_fast_local_line() {
    let server = start(Behaviour {
        endless: true,
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let config = config(list.list_url(), NO_LIMIT, RootCertStore::empty());
    let timing = Timing {
        phase: Duration::from_secs(2),
        ..quick()
    };
    let outcome = run(&config, timing, &Cancel::default());
    assert_eq!(
        outcome.status,
        RunStatus::Completed,
        "{:?}",
        outcome.report.error
    );
    assert_eq!(outcome.report.download.expect("a download").streams, 8);
}

#[test]
fn a_download_object_that_ends_is_asked_again_on_the_same_stream() {
    let server = start(Behaviour {
        object_bytes: Some(1_000_000),
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let config = config(list.list_url(), 64 * MIB, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(
        outcome.status,
        RunStatus::Completed,
        "{:?}",
        outcome.report.error
    );
    assert!(
        server.downloads() > 4,
        "{} downloads for four streams",
        server.downloads()
    );
}

#[test]
fn a_phase_limit_by_bytes_is_exact() {
    let server = start(Behaviour {
        endless: true,
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let limit = 512 * 1024;
    let config = config(list.list_url(), limit, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(
        outcome.status,
        RunStatus::Completed,
        "{:?}",
        outcome.report.error
    );
    let download = outcome.report.download.expect("a download");
    assert_eq!(download.ended_by, EndedBy::Bytes);
    assert_eq!(download.bytes, limit, "the counter never passes the limit");
    assert!(outcome.report.upload.expect("an upload").bytes <= limit);
}

#[test]
fn a_limit_that_is_no_multiple_of_the_request_size_completes() {
    let server = start(Behaviour {
        endless: true,
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let limit = 37_000_001;
    let config = config(list.list_url(), limit, RootCertStore::empty());
    let timing = Timing {
        phase: Duration::from_secs(5),
        ..quick()
    };
    let outcome = run(&config, timing, &Cancel::default());
    assert_eq!(
        outcome.status,
        RunStatus::Completed,
        "{:?}",
        outcome.report.error
    );
    assert_eq!(outcome.report.download.expect("a download").bytes, limit);
}

#[test]
fn a_stable_speed_ends_the_phase_early() {
    // 1 MB/s per stream is steady; four streams make about 32 Mbps, which is below the scaling point.
    let server = start(Behaviour {
        steady: Some(1_000_000),
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let config = config(list.list_url(), NO_LIMIT, RootCertStore::empty());
    let timing = Timing {
        phase: Duration::from_secs(9),
        stable_from: Duration::from_millis(500),
        // Longer samples leave less room for the jitter of a busy test machine.
        sample_every: Duration::from_millis(200),
        budget: Duration::from_secs(20),
        ..quick()
    };
    let outcome = run(&config, timing, &Cancel::default());
    let download = outcome.report.download.expect("a download");
    assert_eq!(
        download.ended_by,
        EndedBy::Stable,
        "{:?}",
        outcome.report.error
    );
    assert!(
        (download.mbps - 32.0).abs() < 4.0,
        "four streams of 8 Mbps give {} Mbps",
        download.mbps
    );
}

#[test]
fn a_sample_is_the_speed_since_the_sample_before_it() {
    // Averages since the start of the phase would add up to far more than the bytes that moved.
    let server = start(Behaviour {
        pause: Duration::from_millis(20),
        endless: true,
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let config = config(list.list_url(), NO_LIMIT, RootCertStore::empty());
    let report = run(&config, quick(), &Cancel::default()).report;
    let down = report.download.expect("a download").bytes as f64;
    let sampled = sampled_bytes(&report.samples, TransferPhase::Download);
    assert!(
        (sampled - down).abs() < down * 0.05,
        "{sampled} against {down}"
    );
    let up = report.upload.expect("an upload").bytes as f64;
    let sampled = sampled_bytes(&report.samples, TransferPhase::Upload);
    assert!(
        sampled > 0.0 && sampled < up * 1.05,
        "{sampled} against {up}"
    );
}

#[test]
fn a_stop_is_seen_before_a_request_is_written() {
    let server = start(Behaviour::default());
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], server.port));
    let mut connection = http::Connection::open(
        address,
        "127.0.0.1",
        "127.0.0.1",
        None,
        http::CONNECT_TIMEOUT,
        &|| false,
    )
    .unwrap();
    let result = connection.request(
        "POST",
        "/empty.php",
        &[],
        http::Payload::Repeat {
            block: &[0; 1024],
            len: NO_LIMIT,
        },
        &|| true,
    );
    assert_eq!(result.unwrap_err(), http::Error::Aborted);
}

#[test]
fn a_slow_server_ends_the_phase_by_time() {
    let server = start(Behaviour {
        pause: Duration::from_millis(20),
        endless: true,
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let config = config(list.list_url(), NO_LIMIT, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(
        outcome.report.download.expect("a download").ended_by,
        EndedBy::Time
    );
}

#[test]
fn a_status_of_the_ping_fails_the_attempt_and_drops_its_figures() {
    // The probe pings pass, so the server is measured, and the ping phase that follows answers HTTP 429.
    let server = start(Behaviour {
        ping_fail_after: Some((2, 429)),
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let config = config(list.list_url(), 1 << 20, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(outcome.status, RunStatus::Failed);
    let error = outcome.report.error.unwrap_or_default();
    assert!(error.contains("429") && error.contains("Local"), "{error}");
    assert!(outcome.report.ping.is_none() && outcome.report.download.is_none());
}

#[test]
fn a_status_of_a_download_fails_the_attempt_and_drops_its_ping() {
    let server = start(Behaviour {
        down_status: Some(500),
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let config = config(list.list_url(), 1 << 20, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(outcome.status, RunStatus::Failed);
    assert!(outcome.report.error.unwrap_or_default().contains("500"));
    assert!(
        outcome.report.ping.is_none(),
        "a failed attempt is thrown away as a whole"
    );
    assert!(outcome.report.download.is_none());
}

#[test]
fn a_connection_cut_in_the_middle_fails_the_attempt_as_lost() {
    let server = start(Behaviour {
        cut_after: Some(100_000),
        endless: true,
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let config = config(list.list_url(), NO_LIMIT, RootCertStore::empty());
    let outcome = run(&config, quick(), &Cancel::default());
    assert_eq!(outcome.status, RunStatus::Failed);
    assert!(outcome.report.error.unwrap_or_default().contains("lost"));
}

#[test]
fn a_run_over_tls_trusts_only_the_certificate_it_is_given() {
    let certified = rcgen::generate_simple_self_signed(vec![String::from("127.0.0.1")])
        .expect("a test certificate");
    let certificate: CertificateDer<'static> = certified.cert.der().clone();
    let key = PrivateKeyDer::from(PrivatePkcs8KeyDer::from(certified.key_pair.serialize_der()));
    let server_config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .expect("the protocol versions")
    .with_no_client_auth()
    .with_single_cert(vec![certificate.clone()], key)
    .expect("the certificate");
    let server = start_tls(
        Behaviour {
            endless: true,
            ..Behaviour::default()
        },
        Arc::new(server_config),
    );
    let list = list_server(&list_of(&[format!(
        r#"{{"name":"Secure","server":"https://127.0.0.1:{}/","dlURL":"garbage.php","ulURL":"empty.php","pingURL":"empty.php"}}"#,
        server.port
    )]));
    let mut roots = RootCertStore::empty();
    roots.add(certificate).expect("the root");
    let trusted = config(list.list_url(), 1 << 20, roots);
    let outcome = run(&trusted, quick(), &Cancel::default());
    assert_eq!(
        outcome.status,
        RunStatus::Completed,
        "{:?}",
        outcome.report.error
    );

    let untrusted = config(list.list_url(), 1 << 20, RootCertStore::empty());
    let refused = run(&untrusted, quick(), &Cancel::default());
    assert_eq!(refused.status, RunStatus::Failed);
    assert!(
        refused
            .report
            .error
            .unwrap_or_default()
            .contains("No listed server answered")
    );
}

#[test]
fn a_second_network_run_is_refused_as_busy_while_one_holds_the_lock() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path());
    let _held = store.lock().unwrap().expect("the first lock");
    let limits = Limits::for_host(4, 8 << 30);
    let cancel = Cancel::default();
    let settings = Settings::network(&limits, None);
    let result = Runner::new(&store, &VolumeSpace, limits).run("second", settings, &cancel);
    assert!(matches!(result, Err(RunError::Busy)));
}

#[test]
fn the_live_record_is_gone_after_a_run() {
    let server = start(Behaviour::default());
    let list = list_naming(&[(&server, "Local", "")]);
    let config = config(list.list_url(), 1 << 20, RootCertStore::empty());
    let dir = tempfile::tempdir().unwrap();
    let _ = run_in(dir.path(), &config, quick(), &Cancel::default());
    assert!(!dir.path().join(super::live::LIVE_FILE).exists());
}

#[test]
fn the_public_list_is_the_librespeed_list_of_the_specification() {
    assert_eq!(
        LIST_URL,
        "https://librespeed.org/backend-servers/servers.php"
    );
}

/// A result stored by the agent before the providers existed. Its values are invented.
const OLD_RESULT: &str = r#"{
    "version": 1,
    "runId": "old-net-1",
    "testVersion": "net-internet-1",
    "status": "completed",
    "startedAt": "2026-01-01T10:00:00Z",
    "finishedAt": "2026-01-01T10:00:25Z",
    "host": {"os": "macos", "arch": "aarch64", "logicalCores": 8},
    "settings": {
        "mode": "network",
        "cases": [],
        "cpuIterations": 150000000,
        "threads": 8,
        "memoryBytes": 134217728,
        "diskBytes": 134217728,
        "blockBytes": 1048576,
        "randomReads": 2048,
        "networkTarget": "internet"
    },
    "cases": [],
    "network": {
        "target": "internet",
        "host": "speed.example.test",
        "ping": {"unloadedMs": 12.5, "jitterMs": 1.25},
        "download": {"mbps": 940.0, "bytes": 123456789, "durationMs": 10000, "streams": 4, "endedBy": "time"},
        "samples": [],
        "backgroundLoadWarning": false
    }
}"#;

#[test]
fn a_stored_result_of_the_earlier_test_stays_readable_in_the_history() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path());
    let results = dir.path().join("benchmark").join("results");
    fs::create_dir_all(&results).unwrap();
    fs::write(results.join("old-net-1.json"), OLD_RESULT).unwrap();

    let report = store
        .load("old-net-1")
        .expect("the old result stays readable");
    assert_eq!(report.test_version, "net-internet-1");
    assert_eq!(report.settings.mode, RunMode::Network);
    let network = report.network.clone().expect("the network part");
    assert_eq!(
        network.server_name, None,
        "no server name in the old result"
    );
    assert!(network.skipped.is_empty());
    assert_eq!(network.download.expect("a download").mbps, 940.0);

    let saved = serde_json::to_value(&report).unwrap();
    assert!(
        saved["settings"].get("networkTarget").is_none(),
        "the target is no setting any more"
    );
    assert!(saved["network"].get("target").is_none());
}

#[test]
fn a_run_that_completes_keeps_at_most_260_samples() {
    let server = start(Behaviour {
        endless: true,
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let config = config(list.list_url(), 64 * MIB, RootCertStore::empty());
    let report = run(&config, quick(), &Cancel::default()).report;
    assert!(report.samples.len() <= 260, "{}", report.samples.len());
}

/// Measures the resident memory a run adds, against the local server. Run it in a release build:
/// `cargo test --release network::tests::measures_the_resident_memory -- --ignored --nocapture`.
#[test]
#[ignore = "a measurement, not a check"]
fn measures_the_resident_memory_of_a_run() {
    let server = start(Behaviour {
        endless: true,
        ..Behaviour::default()
    });
    let list = list_naming(&[(&server, "Local", "")]);
    let config = config(list.list_url(), NO_LIMIT, RootCertStore::empty());
    let timing = Timing {
        phase: Duration::from_secs(4),
        budget: Duration::from_secs(12),
        ..quick()
    };
    let resident = || {
        let mut system = sysinfo::System::new();
        let pid = sysinfo::Pid::from_u32(std::process::id());
        system.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[pid]), true);
        system.process(pid).map_or(0, |process| process.memory())
    };
    let before = resident();
    let outcome = run(&config, timing, &Cancel::default());
    eprintln!(
        "resident memory before the run {before} bytes, peak during the run {:?} bytes, status {:?}",
        outcome.report.peak_rss_bytes, outcome.status
    );
}
