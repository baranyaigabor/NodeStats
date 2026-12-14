use super::*;
use crate::hardware::power_devices::nut::fake_upsd::{Answer, FakeUpsd, RACK_ONLINE, rack_server};
use std::time::Duration;

const QUICK: Timeouts = Timeouts {
    connect: Duration::from_millis(500),
    io: Duration::from_millis(300),
    total: Duration::from_secs(2),
};

fn endpoint(port: u16, ups: Option<&str>) -> Endpoint {
    Endpoint {
        host: "127.0.0.1".into(),
        port,
        ups: ups.map(str::to_owned),
    }
}

#[test]
fn a_configured_ups_is_queried_directly_and_the_session_ends_with_logout() {
    let server = FakeUpsd::spawn(1, rack_server(RACK_ONLINE));
    let replies = fetch(&endpoint(server.port, Some("rack")), QUICK).unwrap();
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0].ups, "rack");
    assert_eq!(
        replies[0].variables.as_ref().unwrap()["battery.charge"],
        "100"
    );
    assert_eq!(server.requests(), ["LIST VAR rack", "LOGOUT"]);
}

#[test]
fn without_a_name_the_devices_are_discovered_and_a_stale_one_fails_alone() {
    let server = FakeUpsd::spawn(1, rack_server(RACK_ONLINE));
    let replies = fetch(&endpoint(server.port, None), QUICK).unwrap();
    assert_eq!(replies.len(), 2);
    assert!(replies[0].variables.is_ok());
    assert_eq!(replies[1].ups, "desk");
    assert_eq!(replies[1].variables, Err(NutError::DataStale));
    assert_eq!(
        server.requests(),
        ["LIST UPS", "LIST VAR rack", "LIST VAR desk", "LOGOUT"]
    );
}

#[test]
fn only_list_queries_ever_reach_the_server() {
    let server = FakeUpsd::spawn(1, rack_server(RACK_ONLINE));
    fetch(&endpoint(server.port, None), QUICK).unwrap();
    for request in server.requests() {
        assert!(
            request.starts_with("LIST ") || request == "LOGOUT",
            "{request}"
        );
    }
}

#[test]
fn a_server_that_denies_access_is_reported_per_device() {
    let server = FakeUpsd::spawn(1, |_| Answer::Text("ERR ACCESS-DENIED\n".into()));
    let replies = fetch(&endpoint(server.port, Some("rack")), QUICK).unwrap();
    assert_eq!(replies[0].variables, Err(NutError::AccessDenied));
}

#[test]
fn a_refused_connection_is_a_connect_error() {
    let port = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    };
    let error = fetch(&endpoint(port, Some("rack")), QUICK).unwrap_err();
    assert!(matches!(error, NutError::Connect(_)), "{error:?}");
}

#[test]
fn a_silent_server_runs_into_the_read_timeout() {
    let server = FakeUpsd::spawn(1, |_| Answer::Silence);
    let started = Instant::now();
    let error = fetch(&endpoint(server.port, Some("rack")), QUICK).unwrap_err();
    assert!(matches!(error, NutError::Io(_)), "{error:?}");
    assert!(started.elapsed() < Duration::from_secs(2));
    drop(server);
}

#[test]
fn a_dropped_connection_is_an_io_error() {
    let server = FakeUpsd::spawn(1, |_| Answer::Close);
    let error = fetch(&endpoint(server.port, Some("rack")), QUICK).unwrap_err();
    assert!(matches!(error, NutError::Io(_)), "{error:?}");
}

#[test]
fn a_reply_for_another_list_is_a_protocol_error() {
    let server = FakeUpsd::spawn(1, |_| {
        Answer::Text("BEGIN LIST VAR other\nEND LIST VAR other\n".into())
    });
    let error = fetch(&endpoint(server.port, Some("rack")), QUICK).unwrap_err();
    assert!(matches!(error, NutError::Protocol(_)), "{error:?}");
}

#[test]
fn an_endless_line_is_cut_off() {
    let server = FakeUpsd::spawn(1, |_| Answer::Text(format!("{}\n", "A".repeat(10_000))));
    let error = fetch(&endpoint(server.port, Some("rack")), QUICK).unwrap_err();
    assert!(matches!(error, NutError::Protocol(_)), "{error:?}");
}

#[test]
fn an_endless_list_is_cut_off() {
    let server = FakeUpsd::spawn(1, |_| {
        let mut text = String::from("BEGIN LIST VAR rack\n");
        for index in 0..(MAX_LIST_LINES + 10) {
            text.push_str(&format!("VAR rack v{index} \"1\"\n"));
        }
        text.push_str("END LIST VAR rack\n");
        Answer::Text(text)
    });
    let error = fetch(&endpoint(server.port, Some("rack")), QUICK).unwrap_err();
    assert!(matches!(error, NutError::Protocol(_)), "{error:?}");
}

#[test]
fn a_dribbling_server_cannot_exceed_the_total_time() {
    let server = FakeUpsd::spawn(1, |_| Answer::Text("BEGIN LIST VAR rack\n".into()));
    let limits = Timeouts {
        total: Duration::from_millis(600),
        ..QUICK
    };
    let started = Instant::now();
    let error = fetch(&endpoint(server.port, Some("rack")), limits).unwrap_err();
    assert!(matches!(error, NutError::Io(_)), "{error:?}");
    assert!(started.elapsed() < Duration::from_secs(2));
    drop(server);
}
