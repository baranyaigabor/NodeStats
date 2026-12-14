use super::*;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    thread::JoinHandle,
};

const TOKEN: &str = "nsenr_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const NODE_ID: &str = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

fn credential(fill: char) -> String {
    format!("ns_{}", fill.to_string().repeat(CREDENTIAL_BODY_LENGTH))
}

struct Reply {
    status: u16,
    headers: Vec<(&'static str, &'static str)>,
    body: String,
}

fn created(token: &str) -> Reply {
    Reply {
        status: 201,
        headers: Vec::new(),
        body: json!({ "nodeId": NODE_ID, "token": token }).to_string(),
    }
}

fn failed(status: u16) -> Reply {
    Reply {
        status,
        headers: Vec::new(),
        body: json!({ "statusCode": status, "message": "rejected" }).to_string(),
    }
}

struct Server {
    origin: String,
    requests: JoinHandle<Vec<Value>>,
}

fn read_request(stream: &mut std::net::TcpStream) -> Value {
    let mut reader = BufReader::new(stream);
    let mut length = 0;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        if line == "\r\n" || line.is_empty() {
            break;
        }
        if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse().unwrap();
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    serde_json::from_slice(&body).unwrap()
}

fn serve(replies: Vec<Reply>) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let requests = std::thread::spawn(move || {
        let mut seen = Vec::new();
        for reply in replies {
            let (mut stream, _) = listener.accept().unwrap();
            seen.push(read_request(&mut stream));
            let extra: String = reply
                .headers
                .iter()
                .map(|(name, value)| format!("{name}: {value}\r\n"))
                .collect();
            write!(
                stream,
                "HTTP/1.1 {} Reply\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra}Connection: close\r\n\r\n{}",
                reply.status,
                reply.body.len(),
                reply.body
            )
            .unwrap();
        }
        seen
    });
    Server { origin, requests }
}

fn unreachable_origin() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    format!("http://{}", listener.local_addr().unwrap())
}

fn request(server: &str) -> Request {
    Request {
        token: TOKEN.to_owned(),
        server: server.to_owned(),
        name: Some("Build server".to_owned()),
        workload: None,
        force: false,
    }
}

fn enroll_with(dir: &Path, request: &Request) -> Result<Outcome> {
    enroll_host(dir, &agent_http(), None, request)
}

fn stored(dir: &Path) -> serde_json::Value {
    serde_json::from_slice(&fs::read(dir.join(IDENTITY_FILE)).unwrap()).unwrap()
}

#[test]
fn redeems_the_token_and_stores_the_credential() {
    let state = tempfile::tempdir().unwrap();
    let server = serve(vec![created(&credential('a'))]);
    let outcome = enroll_with(state.path(), &request(&server.origin)).unwrap();
    assert!(matches!(outcome, Outcome::Enrolled(_)));
    let identity = stored(state.path());
    assert_eq!(identity["token"], credential('a'));
    assert_eq!(identity["nodeId"], NODE_ID);
    assert_eq!(identity["server"], server.origin);
    let seen = server.requests.join().unwrap();
    assert_eq!(seen[0]["token"], TOKEN);
    assert_eq!(seen[0]["identity"]["name"], "Build server");
    assert_eq!(seen[0]["identity"]["platform"], platform_name());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(state.path().join(IDENTITY_FILE))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0, "the credential must stay private");
    }
}

#[test]
fn running_again_keeps_the_identity_and_never_contacts_the_server() {
    let state = tempfile::tempdir().unwrap();
    let server = serve(vec![created(&credential('a'))]);
    enroll_with(state.path(), &request(&server.origin)).unwrap();
    let before = fs::read(state.path().join(IDENTITY_FILE)).unwrap();
    let outcome = enroll_with(state.path(), &request(&server.origin)).unwrap();
    assert!(matches!(outcome, Outcome::Kept(_)));
    assert_eq!(fs::read(state.path().join(IDENTITY_FILE)).unwrap(), before);
    assert_eq!(server.requests.join().unwrap().len(), 1);
}

#[test]
fn a_kept_identity_does_not_need_a_reachable_server_or_a_free_lock() {
    let state = tempfile::tempdir().unwrap();
    let origin = unreachable_origin();
    let identity = Identity {
        server: origin.clone(),
        node_id: NODE_ID.to_owned(),
        token: credential('b'),
    };
    write_private(&state.path().join(IDENTITY_FILE), &identity)
        .unwrap()
        .persist(state.path().join(IDENTITY_FILE))
        .unwrap();
    let _running_agent = lock_state(state.path()).unwrap();
    let outcome = enroll_with(state.path(), &request(&origin)).unwrap();
    assert!(matches!(outcome, Outcome::Kept(_)));
}

#[test]
fn force_replaces_the_credential() {
    let state = tempfile::tempdir().unwrap();
    let server = serve(vec![created(&credential('a')), created(&credential('c'))]);
    enroll_with(state.path(), &request(&server.origin)).unwrap();
    let forced = Request {
        force: true,
        ..request(&server.origin)
    };
    let outcome = enroll_with(state.path(), &forced).unwrap();
    assert!(matches!(outcome, Outcome::Enrolled(_)));
    assert_eq!(stored(state.path())["token"], credential('c'));
    assert_eq!(server.requests.join().unwrap().len(), 2);
}

#[test]
fn an_installation_enrolled_elsewhere_is_not_silently_reused() {
    let state = tempfile::tempdir().unwrap();
    let first = serve(vec![created(&credential('a'))]);
    enroll_with(state.path(), &request(&first.origin)).unwrap();
    let error = enroll_with(state.path(), &request(&unreachable_origin()))
        .err()
        .unwrap();
    assert!(error.to_string().contains("different server"));
    assert_eq!(stored(state.path())["token"], credential('a'));
}

#[test]
fn an_unusable_token_fails_with_one_message_and_stores_nothing() {
    let state = tempfile::tempdir().unwrap();
    let server = serve(vec![failed(410)]);
    let error = enroll_with(state.path(), &request(&server.origin))
        .err()
        .unwrap();
    let message = error.to_string();
    assert!(message.contains("invalid, expired or already used"));
    assert!(!message.contains(TOKEN));
    assert!(!state.path().join(IDENTITY_FILE).exists());
}

#[test]
fn a_malformed_credential_from_the_server_is_rejected() {
    for token in ["ns_short", "", &format!("ns_{}", "G".repeat(64))] {
        let state = tempfile::tempdir().unwrap();
        let server = serve(vec![created(token)]);
        let error = enroll_with(state.path(), &request(&server.origin))
            .err()
            .unwrap();
        assert!(error.to_string().contains("invalid credential"));
        assert!(!state.path().join(IDENTITY_FILE).exists());
    }
}

#[test]
fn a_malformed_token_is_refused_before_any_request() {
    let state = tempfile::tempdir().unwrap();
    for token in [
        "",
        "nsenr_short",
        "ns_token",
        &format!("{TOKEN}x"),
        "nsenr_ AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    ] {
        let hostile = Request {
            token: token.to_owned(),
            ..request(&unreachable_origin())
        };
        let error = enroll_with(state.path(), &hostile).err().unwrap();
        assert!(error.to_string().contains("malformed"), "{token}");
    }
}

#[test]
fn a_rate_limited_attempt_is_retried_with_the_server_delay() {
    let state = tempfile::tempdir().unwrap();
    let limited = Reply {
        headers: vec![("Retry-After", "0")],
        ..failed(429)
    };
    let server = serve(vec![limited, created(&credential('d'))]);
    let outcome = enroll_with(state.path(), &request(&server.origin)).unwrap();
    assert!(matches!(outcome, Outcome::Enrolled(_)));
    assert_eq!(server.requests.join().unwrap().len(), 2);
}

#[test]
fn persistent_rate_limiting_gives_up_after_the_attempt_budget() {
    let state = tempfile::tempdir().unwrap();
    let replies = (0..MAX_RATE_LIMITED_ATTEMPTS)
        .map(|_| Reply {
            headers: vec![("Retry-After", "0")],
            ..failed(429)
        })
        .collect();
    let server = serve(replies);
    let error = enroll_with(state.path(), &request(&server.origin))
        .err()
        .unwrap();
    assert!(error.to_string().contains("limiting enrollment attempts"));
    assert_eq!(
        server.requests.join().unwrap().len() as u32,
        MAX_RATE_LIMITED_ATTEMPTS
    );
}

#[test]
fn hostile_names_travel_as_data_and_overlong_names_are_refused() {
    let hostile = "it's \"quoted\" $(touch /tmp/x) `id`; \n\u{2018}tick\u{2019} \u{1F600}";
    let state = tempfile::tempdir().unwrap();
    let server = serve(vec![created(&credential('e'))]);
    let named = Request {
        name: Some(hostile.to_owned()),
        ..request(&server.origin)
    };
    enroll_with(state.path(), &named).unwrap();
    assert_eq!(
        server.requests.join().unwrap()[0]["identity"]["name"],
        hostile.trim()
    );
    let overlong = Request {
        name: Some("x".repeat(161)),
        ..request(&unreachable_origin())
    };
    let other = tempfile::tempdir().unwrap();
    assert!(
        enroll_with(other.path(), &overlong)
            .err()
            .unwrap()
            .to_string()
            .contains("between 1 and 160")
    );
}

#[test]
fn container_enrollment_reports_the_workload() {
    let server = serve(vec![created(&credential('f'))]);
    let container = Request {
        workload: Some("shop/nodestats-client".to_owned()),
        ..request(&server.origin)
    };
    let identity = redeem_for_host(&agent_http(), &server.origin, &container, None).unwrap();
    assert_eq!(identity.token, credential('f'));
    assert_eq!(
        server.requests.join().unwrap()[0]["identity"]["workload"],
        "shop/nodestats-client"
    );
}

#[test]
fn token_and_credential_shapes_are_strict() {
    assert!(token_is_well_formed(TOKEN));
    assert!(token_is_well_formed(&format!(
        "nsenr_{}",
        "a-_Z9".repeat(8) + "abc"
    )));
    assert!(!token_is_well_formed("nsenr_"));
    assert!(!token_is_well_formed(&format!("{TOKEN}\n")));
    assert!(credential_is_well_formed(&credential('0')));
    assert!(!credential_is_well_formed(&credential('A')));
    assert!(!credential_is_well_formed(TOKEN));
    assert!(node_id_is_well_formed(NODE_ID));
    assert!(!node_id_is_well_formed("not-a-node-id"));
}
