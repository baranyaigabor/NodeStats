use super::*;
use ring::{
    digest::{SHA256, digest},
    signature::{Ed25519KeyPair, KeyPair},
};
use serde_json::json;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader},
    net::TcpListener,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
};

const NOW: u64 = 1_800_000_000;
const CURRENT: &str = "0.2.5";
const RELEASE: &str = "0.3.0";
const BINARY_FILE: &str = "nodestats-agent-0.3.0-linux-x64";
const BODY: &[u8] = b"#!/bin/sh\nexit 0\n";

fn hex_string(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn signer(seed: u8) -> Ed25519KeyPair {
    Ed25519KeyPair::from_seed_unchecked(&[seed; 32]).unwrap()
}

fn public_key(pair: &Ed25519KeyPair) -> [u8; 32] {
    pair.public_key().as_ref().try_into().unwrap()
}

fn signed_feed(pair: &Ed25519KeyPair, version: &str, platform: &str, body: &[u8]) -> Vec<u8> {
    let payload = json!({
        "schema": 1,
        "cli": {"version": version, "artifacts": {platform: {
            "file": format!("nodestats-agent-{version}-{platform}"),
            "size": body.len(),
            "sha256": hex_string(digest(&SHA256, body).as_ref()),
        }}}
    })
    .to_string();
    serde_json::to_vec(&json!({
        "payload": payload,
        "signature": hex_string(pair.sign(payload.as_bytes()).as_ref()),
    }))
    .unwrap()
}

enum Route {
    Body(Vec<u8>),
    Status(u16),
    Truncated(Vec<u8>, usize),
}

struct Server {
    origin: String,
    requests: Arc<Mutex<Vec<String>>>,
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl Server {
    fn start(routes: HashMap<String, Route>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let worker = {
            let (requests, stop) = (Arc::clone(&requests), Arc::clone(&stop));
            thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    let Ok((mut stream, _)) = listener.accept() else {
                        thread::sleep(Duration::from_millis(5));
                        continue;
                    };
                    stream.set_nonblocking(false).unwrap();
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut first = String::new();
                    reader.read_line(&mut first).unwrap();
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                            break;
                        }
                    }
                    let path = first.split_whitespace().nth(1).unwrap_or("").to_owned();
                    requests.lock().unwrap().push(path.clone());
                    let (status, body, sent) = match routes.get(&path) {
                        Some(Route::Body(body)) => (200, body.as_slice(), body.len()),
                        Some(Route::Truncated(body, sent)) => (200, body.as_slice(), *sent),
                        Some(Route::Status(code)) => (*code, [].as_slice(), 0),
                        None => (404, [].as_slice(), 0),
                    };
                    let _ = write!(
                        stream,
                        "HTTP/1.1 {status} Reply\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(&body[..sent]);
                }
            })
        };
        Self {
            origin,
            requests,
            stop,
            worker: Some(worker),
        }
    }

    fn paths(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn closed_origin() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    format!("http://{}", listener.local_addr().unwrap())
}

fn route(entries: Vec<(&str, Route)>) -> HashMap<String, Route> {
    entries
        .into_iter()
        .map(|(path, route)| (format!("/downloads/{path}"), route))
        .collect()
}

struct Store {
    _root: tempfile::TempDir,
    directory: PathBuf,
}

impl Store {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("updates-v1");
        Self {
            _root: root,
            directory,
        }
    }

    fn environment<'a>(&self, origin: &'a str, key: [u8; 32]) -> Environment<'a> {
        Environment {
            directory: self.directory.clone(),
            key: Some(key),
            origin,
            current: CURRENT,
            target: Some(("linux", "x64")),
            unsupported: None,
            now: NOW,
        }
    }

    fn entries(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(&self.directory)
            .map(|entries| {
                entries
                    .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                    .filter(|name| name != LOCK_FILE)
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    fn seed_cached_release(&self, pair: &Ed25519KeyPair) -> (String, Vec<u8>) {
        private_directory(&self.directory).unwrap();
        let body = b"older cached release".to_vec();
        let receipt = signed_feed(pair, "0.2.9", "linux-x64", &body);
        fs::write(
            self.directory.join("nodestats-agent-0.2.9-linux-x64"),
            &body,
        )
        .unwrap();
        fs::write(self.directory.join(FEED), &receipt).unwrap();
        ("nodestats-agent-0.2.9-linux-x64".to_owned(), receipt)
    }
}

fn run(store: &Store, origin: &str, key: [u8; 32], args: &Args) -> Execution {
    execute(&store.environment(origin, key), None, "command-1", args)
}

fn finished(execution: Execution) -> JobResult {
    match execution {
        Execution::Finished(result) => result,
        Execution::RestartRequired => panic!("the job was expected to end without a restart"),
    }
}

fn release_routes(pair: &Ed25519KeyPair) -> HashMap<String, Route> {
    route(vec![
        (
            FEED,
            Route::Body(signed_feed(pair, RELEASE, "linux-x64", BODY)),
        ),
        (BINARY_FILE, Route::Body(BODY.to_vec())),
    ])
}

#[test]
fn stages_a_verified_release_and_records_the_job() {
    let pair = signer(1);
    let server = Server::start(release_routes(&pair));
    let store = Store::new();
    let execution = run(&store, &server.origin, public_key(&pair), &Args::default());
    assert_eq!(execution, Execution::RestartRequired);
    assert_eq!(fs::read(store.directory.join(BINARY_FILE)).unwrap(), BODY);
    assert_eq!(
        fs::read(store.directory.join(FEED)).unwrap(),
        signed_feed(&pair, RELEASE, "linux-x64", BODY)
    );
    let record = read_record(&store.directory).unwrap();
    assert_eq!(record.state, State::Restarting);
    assert_eq!(
        (
            record.from.as_str(),
            record.to.as_str(),
            record.command_id.as_str()
        ),
        (CURRENT, RELEASE, "command-1")
    );
    assert_eq!(
        server.paths(),
        [
            "/downloads/nodestats-updates-v1.json",
            &format!("/downloads/{BINARY_FILE}")
        ]
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(store.directory.join(BINARY_FILE))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0);
    }
    assert!(latest(&store.directory).is_none());
    assert!(unreported(&store.directory).is_none());
}

#[test]
fn a_confirmed_startup_settles_the_job_as_succeeded_exactly_once() {
    let pair = signer(1);
    let server = Server::start(release_routes(&pair));
    let store = Store::new();
    run(&store, &server.origin, public_key(&pair), &Args::default());
    confirm(&store.directory, RELEASE, NOW + 30);
    let report = unreported(&store.directory).unwrap();
    assert_eq!(report.command_id, "command-1");
    assert_eq!(report.result.status, Status::Succeeded);
    assert_eq!(report.result.fault, None);
    assert!(report.result.message.contains("0.2.5 to 0.3.0"));
    mark_reported(&store.directory, "other-command");
    assert!(unreported(&store.directory).is_some());
    mark_reported(&store.directory, "command-1");
    assert!(unreported(&store.directory).is_none());
    assert_eq!(latest(&store.directory).unwrap().status, Status::Succeeded);
}

#[test]
fn an_older_binary_cannot_confirm_the_job() {
    let pair = signer(1);
    let server = Server::start(release_routes(&pair));
    let store = Store::new();
    run(&store, &server.origin, public_key(&pair), &Args::default());
    confirm(&store.directory, CURRENT, NOW + 30);
    assert_eq!(
        read_record(&store.directory).unwrap().state,
        State::Restarting
    );
}

#[test]
fn a_startup_that_never_finished_rolls_the_job_back() {
    let pair = signer(1);
    let server = Server::start(release_routes(&pair));
    let store = Store::new();
    run(&store, &server.origin, public_key(&pair), &Args::default());
    fs::write(store.directory.join(PENDING), BINARY_FILE).unwrap();
    fall_back(&store.directory, CURRENT, NOW + 60);
    let report = unreported(&store.directory).unwrap();
    assert_eq!(report.result.status, Status::Failed);
    assert_eq!(report.result.fault, Some(Fault::RolledBack));
    assert!(report.result.message.contains("0.2.5 is running again"));
}

#[test]
fn a_job_that_never_started_keeps_waiting_and_fails_once_stale() {
    let pair = signer(1);
    let server = Server::start(release_routes(&pair));
    let store = Store::new();
    run(&store, &server.origin, public_key(&pair), &Args::default());
    fall_back(&store.directory, CURRENT, NOW + 60);
    assert_eq!(
        read_record(&store.directory).unwrap().state,
        State::Restarting
    );
    fall_back(&store.directory, CURRENT, NOW + STALE_AFTER_SECONDS + 1);
    let result = latest(&store.directory).unwrap();
    assert_eq!(result.fault, Some(Fault::SwapFailed));
    assert_eq!(result.status, Status::Failed);
}

#[test]
fn an_explicit_retry_clears_the_marker_of_a_rolled_back_release() {
    let pair = signer(1);
    let server = Server::start(release_routes(&pair));
    let store = Store::new();
    private_directory(&store.directory).unwrap();
    fs::write(store.directory.join(PENDING), BINARY_FILE).unwrap();
    let execution = run(&store, &server.origin, public_key(&pair), &Args::default());
    assert_eq!(execution, Execution::RestartRequired);
    assert!(!store.directory.join(PENDING).exists());
}

#[test]
fn staging_replaces_the_previously_cached_release() {
    let pair = signer(1);
    let server = Server::start(release_routes(&pair));
    let store = Store::new();
    let (old_file, _) = store.seed_cached_release(&pair);
    run(&store, &server.origin, public_key(&pair), &Args::default());
    assert!(!store.directory.join(old_file).exists());
    assert!(store.directory.join(BINARY_FILE).exists());
}

fn assert_untouched(store: &Store, cached: &(String, Vec<u8>)) {
    let mut expected = vec![FEED.to_owned(), cached.0.clone()];
    expected.sort();
    assert_eq!(
        store.entries(),
        expected,
        "a failed job must leave nothing behind"
    );
    assert_eq!(fs::read(store.directory.join(FEED)).unwrap(), cached.1);
    assert_eq!(
        fs::read(store.directory.join(&cached.0)).unwrap(),
        b"older cached release"
    );
}

fn assert_failure(store: &Store, cached: &(String, Vec<u8>), result: JobResult, fault: Fault) {
    assert_eq!(result.fault, Some(fault), "{}", result.message);
    assert_eq!(result.status, fault.status());
    assert!(!result.message.is_empty());
    assert_untouched(store, cached);
}

fn failing_run(
    routes: HashMap<String, Route>,
    args: Args,
    key_seed: u8,
) -> (Store, (String, Vec<u8>), JobResult) {
    let signing = signer(1);
    let server = Server::start(routes);
    let store = Store::new();
    let cached = store.seed_cached_release(&signing);
    let result = finished(run(
        &store,
        &server.origin,
        public_key(&signer(key_seed)),
        &args,
    ));
    (store, cached, result)
}

#[test]
fn an_unreachable_feed_fails_without_touching_the_store() {
    let signing = signer(1);
    let store = Store::new();
    let cached = store.seed_cached_release(&signing);
    let result = finished(run(
        &store,
        &closed_origin(),
        public_key(&signing),
        &Args::default(),
    ));
    assert_failure(&store, &cached, result, Fault::FeedUnavailable);
}

#[test]
fn a_missing_feed_fails_without_touching_the_store() {
    let (store, cached, result) = failing_run(HashMap::new(), Args::default(), 1);
    assert_failure(&store, &cached, result, Fault::FeedUnavailable);
}

#[test]
fn a_server_error_on_the_feed_or_the_binary_fails_the_job() {
    let feed = signed_feed(&signer(1), RELEASE, "linux-x64", BODY);
    let broken_feed = route(vec![(FEED, Route::Status(500))]);
    let (store, cached, result) = failing_run(broken_feed, Args::default(), 1);
    assert_failure(&store, &cached, result, Fault::FeedUnavailable);
    let broken_binary = route(vec![
        (FEED, Route::Body(feed)),
        (BINARY_FILE, Route::Status(503)),
    ]);
    let (store, cached, result) = failing_run(broken_binary, Args::default(), 1);
    assert_failure(&store, &cached, result, Fault::DownloadInterrupted);
}

#[test]
fn a_feed_signed_with_another_key_is_refused() {
    let routes = route(vec![(
        FEED,
        Route::Body(signed_feed(&signer(9), RELEASE, "linux-x64", BODY)),
    )]);
    let (store, cached, result) = failing_run(routes, Args::default(), 1);
    assert_failure(&store, &cached, result, Fault::SignatureInvalid);
}

#[test]
fn a_tampered_feed_is_refused() {
    let mut feed: serde_json::Value =
        serde_json::from_slice(&signed_feed(&signer(1), RELEASE, "linux-x64", BODY)).unwrap();
    let payload = feed["payload"].as_str().unwrap().replace(RELEASE, "9.9.9");
    feed["payload"] = json!(payload);
    let routes = route(vec![(
        FEED,
        Route::Body(serde_json::to_vec(&feed).unwrap()),
    )]);
    let (store, cached, result) = failing_run(routes, Args::default(), 1);
    assert_failure(&store, &cached, result, Fault::SignatureInvalid);
}

#[test]
fn garbage_instead_of_a_feed_is_refused() {
    let routes = route(vec![(
        FEED,
        Route::Body(b"<html>captive portal</html>".to_vec()),
    )]);
    let (store, cached, result) = failing_run(routes, Args::default(), 1);
    assert_failure(&store, &cached, result, Fault::SignatureInvalid);
}

#[test]
fn a_feed_without_this_platform_is_refused() {
    let routes = route(vec![(
        FEED,
        Route::Body(signed_feed(&signer(1), RELEASE, "linux-arm64", BODY)),
    )]);
    let (store, cached, result) = failing_run(routes, Args::default(), 1);
    assert_failure(&store, &cached, result, Fault::FeedUnavailable);
}

#[test]
fn a_release_other_than_the_requested_one_is_refused() {
    let args = Args {
        channel: None,
        version: Some("0.4.0".into()),
    };
    let (store, cached, result) = failing_run(release_routes(&signer(1)), args, 1);
    assert!(result.message.contains("0.3.0"), "{}", result.message);
    assert_failure(&store, &cached, result, Fault::VersionUnavailable);
}

#[test]
fn the_running_release_is_reported_as_current() {
    let routes = route(vec![(
        FEED,
        Route::Body(signed_feed(&signer(1), CURRENT, "linux-x64", BODY)),
    )]);
    let (store, cached, result) = failing_run(routes, Args::default(), 1);
    assert_eq!(result.status, Status::Unavailable);
    assert_failure(&store, &cached, result, Fault::AlreadyCurrent);
}

#[test]
fn a_missing_binary_fails_the_download() {
    let routes = route(vec![(
        FEED,
        Route::Body(signed_feed(&signer(1), RELEASE, "linux-x64", BODY)),
    )]);
    let (store, cached, result) = failing_run(routes, Args::default(), 1);
    assert_failure(&store, &cached, result, Fault::DownloadInterrupted);
}

#[test]
fn a_download_that_breaks_off_is_interrupted_and_leaves_no_partial_file() {
    let routes = route(vec![
        (
            FEED,
            Route::Body(signed_feed(&signer(1), RELEASE, "linux-x64", BODY)),
        ),
        (BINARY_FILE, Route::Truncated(BODY.to_vec(), BODY.len() / 2)),
    ]);
    let (store, cached, result) = failing_run(routes, Args::default(), 1);
    assert_failure(&store, &cached, result, Fault::DownloadInterrupted);
}

#[test]
fn a_binary_with_another_hash_is_refused() {
    let mut damaged = BODY.to_vec();
    damaged[2] ^= 0xFF;
    let routes = route(vec![
        (
            FEED,
            Route::Body(signed_feed(&signer(1), RELEASE, "linux-x64", BODY)),
        ),
        (BINARY_FILE, Route::Body(damaged)),
    ]);
    let (store, cached, result) = failing_run(routes, Args::default(), 1);
    assert_failure(&store, &cached, result, Fault::HashMismatch);
}

#[test]
fn an_oversized_binary_is_refused() {
    let mut longer = BODY.to_vec();
    longer.extend_from_slice(b"appended");
    let routes = route(vec![
        (
            FEED,
            Route::Body(signed_feed(&signer(1), RELEASE, "linux-x64", BODY)),
        ),
        (BINARY_FILE, Route::Body(longer)),
    ]);
    let (store, cached, result) = failing_run(routes, Args::default(), 1);
    assert_failure(&store, &cached, result, Fault::HashMismatch);
}

#[test]
fn a_blocked_job_record_fails_the_swap_before_anything_is_staged() {
    let pair = signer(1);
    let server = Server::start(release_routes(&pair));
    let store = Store::new();
    let cached = store.seed_cached_release(&pair);
    fs::create_dir(store.directory.join(JOB_FILE)).unwrap();
    let result = finished(run(
        &store,
        &server.origin,
        public_key(&pair),
        &Args::default(),
    ));
    assert_eq!(result.fault, Some(Fault::SwapFailed));
    assert_eq!(fs::read(store.directory.join(FEED)).unwrap(), cached.1);
    assert!(store.directory.join(&cached.0).exists());
    assert!(!store.directory.join(BINARY_FILE).exists());
}

#[test]
fn a_blocked_binary_path_fails_the_swap_and_withdraws_the_job_record() {
    let pair = signer(1);
    let server = Server::start(release_routes(&pair));
    let store = Store::new();
    let cached = store.seed_cached_release(&pair);
    fs::create_dir(store.directory.join(BINARY_FILE)).unwrap();
    let result = finished(run(
        &store,
        &server.origin,
        public_key(&pair),
        &Args::default(),
    ));
    assert_eq!(result.fault, Some(Fault::SwapFailed));
    assert!(!store.directory.join(JOB_FILE).exists());
    assert_eq!(fs::read(store.directory.join(FEED)).unwrap(), cached.1);
}

#[test]
fn a_second_job_is_refused_while_one_waits_for_its_startup_check() {
    let pair = signer(1);
    let server = Server::start(release_routes(&pair));
    let store = Store::new();
    assert_eq!(
        run(&store, &server.origin, public_key(&pair), &Args::default()),
        Execution::RestartRequired
    );
    let second = finished(run(
        &store,
        &server.origin,
        public_key(&pair),
        &Args::default(),
    ));
    assert_eq!(second.fault, Some(Fault::InProgress));
    assert_eq!(second.status, Status::Unavailable);
    let mut later = store.environment(&server.origin, public_key(&pair));
    later.now = NOW + STALE_AFTER_SECONDS + 1;
    assert_eq!(
        execute(&later, None, "command-2", &Args::default()),
        Execution::RestartRequired
    );
    assert_eq!(
        read_record(&store.directory).unwrap().command_id,
        "command-2"
    );
}

fn hold_lock(store: &Store) -> File {
    private_directory(&store.directory).unwrap();
    let held = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(store.directory.join(LOCK_FILE))
        .unwrap();
    held.try_lock_exclusive().unwrap();
    held
}

#[test]
fn a_lock_that_is_released_right_away_does_not_refuse_the_job() {
    let pair = signer(1);
    let server = Server::start(release_routes(&pair));
    let store = Store::new();
    let held = hold_lock(&store);
    let releaser = thread::spawn(move || {
        thread::sleep(LOCK_RETRY_DELAY * 2);
        drop(held);
    });
    assert_eq!(
        run(&store, &server.origin, public_key(&pair), &Args::default()),
        Execution::RestartRequired
    );
    releaser.join().unwrap();
}

#[test]
fn a_lock_that_stays_held_refuses_the_job_as_in_progress() {
    let pair = signer(1);
    let server = Server::start(release_routes(&pair));
    let store = Store::new();
    let _held = hold_lock(&store);
    let result = finished(run(
        &store,
        &server.origin,
        public_key(&pair),
        &Args::default(),
    ));
    assert_eq!(result.fault, Some(Fault::InProgress));
    assert!(server.paths().is_empty());
}

#[test]
fn malformed_arguments_are_refused_before_any_request() {
    let server = Server::start(HashMap::new());
    let store = Store::new();
    let pair = signer(1);
    for args in [
        Args {
            channel: Some("Beta".into()),
            version: None,
        },
        Args {
            channel: Some("../etc".into()),
            version: None,
        },
        Args {
            channel: Some("a".repeat(33)),
            version: None,
        },
        Args {
            channel: Some(String::new()),
            version: None,
        },
        Args {
            channel: None,
            version: Some("1.2".into()),
        },
        Args {
            channel: None,
            version: Some("1.2.3-beta".into()),
        },
        Args {
            channel: None,
            version: Some("01.2.3".into()),
        },
        Args {
            channel: None,
            version: Some("https://evil.example/x".into()),
        },
    ] {
        let result = finished(run(&store, &server.origin, public_key(&pair), &args));
        assert_eq!(result.fault, Some(Fault::InvalidArguments), "{args:?}");
    }
    assert!(server.paths().is_empty());
    assert!(!store.directory.exists());
}

#[test]
fn unknown_command_arguments_are_rejected_when_parsed() {
    assert!(
        serde_json::from_value::<Args>(json!({"channel": "beta", "url": "https://evil.example"}))
            .is_err()
    );
    let parsed: Args = serde_json::from_value(json!({"version": "1.2.3"})).unwrap();
    assert_eq!(parsed.version.as_deref(), Some("1.2.3"));
}

#[test]
fn another_channel_reads_its_own_feed() {
    let pair = signer(1);
    let routes = route(vec![
        (
            "nodestats-updates-v1-beta.json",
            Route::Body(signed_feed(&pair, RELEASE, "linux-x64", BODY)),
        ),
        (BINARY_FILE, Route::Body(BODY.to_vec())),
    ]);
    let server = Server::start(routes);
    let store = Store::new();
    let args = Args {
        channel: Some("beta".into()),
        version: Some(RELEASE.into()),
    };
    assert_eq!(
        run(&store, &server.origin, public_key(&pair), &args),
        Execution::RestartRequired
    );
    assert_eq!(read_record(&store.directory).unwrap().channel, "beta");
    assert_eq!(
        server.paths()[0],
        "/downloads/nodestats-updates-v1-beta.json"
    );
}

#[test]
fn unsupported_installations_never_touch_the_network_or_the_disk() {
    let pair = signer(1);
    let server = Server::start(release_routes(&pair));
    let store = Store::new();
    for reason in [
        "Containers are updated by replacing the image",
        "The desktop app updates itself through its own updater",
    ] {
        let mut environment = store.environment(&server.origin, public_key(&pair));
        environment.unsupported = Some(reason);
        let result = finished(execute(&environment, None, "command-1", &Args::default()));
        assert_eq!(
            (result.status, result.fault),
            (Status::Unavailable, Some(Fault::Unsupported))
        );
        assert_eq!(result.message, reason);
    }
    let mut keyless = store.environment(&server.origin, public_key(&pair));
    keyless.key = None;
    assert_eq!(
        finished(execute(&keyless, None, "command-1", &Args::default())).fault,
        Some(Fault::Unsupported)
    );
    assert!(server.paths().is_empty());
    assert!(!store.directory.exists());
}

#[test]
fn only_https_or_loopback_origins_are_usable() {
    let pair = signer(1);
    let store = Store::new();
    for origin in [
        "http://updates.example",
        "ftp://updates.example",
        "https://updates.example/path",
        "not a url",
    ] {
        let result = finished(run(&store, origin, public_key(&pair), &Args::default()));
        assert_eq!(result.fault, Some(Fault::Unsupported), "{origin}");
    }
    assert!(!store.directory.exists());
}

#[test]
fn faults_map_to_the_shared_status_and_code_names() {
    for fault in Fault::ALL {
        assert!(fault.code().starts_with("update"));
        assert_eq!(Fault::from_code(fault.code()), Some(fault));
    }
    assert_eq!(Status::Succeeded.as_str(), "succeeded");
    assert_eq!(Status::Failed.as_str(), "failed");
    assert_eq!(Status::Unavailable.as_str(), "unavailable");
    assert!(unsupported_reason(false, false).is_some());
    assert!(unsupported_reason(true, true).is_some());
}

#[test]
fn messages_stay_short_and_on_a_character_boundary() {
    let long = "é".repeat(MAX_MESSAGE);
    let shortened = shorten(long);
    assert!(shortened.len() <= MAX_MESSAGE);
    assert!(shortened.chars().all(|character| character == 'é'));
}
