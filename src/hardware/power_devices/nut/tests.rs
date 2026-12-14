use super::*;
use crate::hardware::SourceStatus;
use fake_upsd::{Answer, FakeUpsd, RACK_ONLINE, rack_server};

const QUICK: Timeouts = Timeouts {
    connect: Duration::from_millis(500),
    io: Duration::from_millis(300),
    total: Duration::from_secs(2),
};

fn poller() -> NutPoller {
    NutPoller::with_limits(QUICK, Duration::ZERO)
}

fn settings(port: u16) -> NutSettings {
    NutSettings {
        host: "127.0.0.1".into(),
        port: Some(port),
        ups: Some("rack".into()),
    }
}

#[test]
fn without_settings_nothing_is_contacted() {
    let reading = poller().refresh(None);
    assert!(reading.devices.is_empty());
    assert_eq!(reading.state.status, SourceStatus::Unsupported);
}

#[test]
fn invalid_settings_never_open_a_connection() {
    let invalid = NutSettings {
        host: "bad host".into(),
        port: None,
        ups: None,
    };
    let reading = poller().refresh(Some(&invalid));
    assert!(reading.devices.is_empty());
    assert_eq!(reading.state.status, SourceStatus::Unknown);
}

#[test]
fn a_poll_reports_the_ups_and_the_cache_expires_when_the_server_goes_away() {
    let server = FakeUpsd::spawn(1, rack_server(RACK_ONLINE));
    let settings = settings(server.port);
    let mut poller = poller();
    let fresh = poller.refresh(Some(&settings));
    assert_eq!(fresh.state, SourceState::ok());
    assert_eq!(fresh.devices.len(), 1);
    assert_eq!(fresh.devices[0].status, SourceStatus::Ok);
    drop(server);

    for missed in 1..cache::STALE_AFTER_MISSED_POLLS {
        let reading = poller.refresh(Some(&settings));
        assert_eq!(reading.devices[0].status, SourceStatus::Ok, "{missed}");
        assert_eq!(reading.state.status, SourceStatus::Unknown);
    }
    let stale = poller.refresh(Some(&settings));
    assert_eq!(stale.devices[0].status, SourceStatus::Stale);
    assert!(stale.devices[0].collected_at.is_some());
    for _ in cache::STALE_AFTER_MISSED_POLLS..cache::DROP_AFTER_MISSED_POLLS {
        poller.refresh(Some(&settings));
    }
    assert!(poller.refresh(Some(&settings)).devices.is_empty());
}

#[test]
fn a_reply_inside_the_minimum_gap_is_served_from_the_cache() {
    let server = FakeUpsd::spawn(1, rack_server(RACK_ONLINE));
    let mut poller = NutPoller::with_limits(QUICK, Duration::from_secs(60));
    let settings = settings(server.port);
    poller.refresh(Some(&settings));
    let again = poller.refresh(Some(&settings));
    assert_eq!(again.devices.len(), 1);
    assert_eq!(server.requests(), ["LIST VAR rack", "LOGOUT"]);
}

#[test]
fn removing_the_settings_clears_the_cache() {
    let server = FakeUpsd::spawn(1, rack_server(RACK_ONLINE));
    let mut poller = poller();
    assert_eq!(
        poller.refresh(Some(&settings(server.port))).devices.len(),
        1
    );
    assert!(poller.refresh(None).devices.is_empty());
    drop(server);
}

#[test]
fn a_server_that_denies_access_is_reported_as_denied() {
    let server = FakeUpsd::spawn(1, |_| Answer::Text("ERR ACCESS-DENIED\n".into()));
    let reading = poller().refresh(Some(&settings(server.port)));
    assert!(reading.devices.is_empty());
    assert_eq!(reading.state.status, SourceStatus::Denied);
    drop(server);
}

#[test]
fn every_error_maps_to_a_readable_state() {
    for (error, status) in [
        (NutError::AccessDenied, SourceStatus::Denied),
        (NutError::DataStale, SourceStatus::Unknown),
        (NutError::Server("X".into()), SourceStatus::Unknown),
        (NutError::Connect("x".into()), SourceStatus::Unknown),
        (NutError::Io("x".into()), SourceStatus::Unknown),
        (NutError::Protocol("x".into()), SourceStatus::Unknown),
    ] {
        let state = state_of(&error);
        assert_eq!(state.status, status);
        assert!(state.reason.is_some());
    }
}
