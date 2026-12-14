use super::*;
use crate::hardware::power_devices::model::{DeviceKind, DeviceSource, UpsDetails};

fn device(ups: &str) -> PowerDevice {
    let mut device = PowerDevice::new(format!("nut:{ups}"), DeviceKind::Ups, DeviceSource::Nut);
    device.ups = Some(UpsDetails::default());
    device
}

fn good(ups: &str) -> Polled {
    Polled {
        ups: ups.into(),
        outcome: Ok(device(ups)),
    }
}

fn failed(ups: &str) -> Polled {
    Polled {
        ups: ups.into(),
        outcome: Err(SourceState::unknown("the UPS driver delivers no data")),
    }
}

fn unreachable_state() -> SourceState {
    SourceState::unknown("cannot connect")
}

#[test]
fn a_new_cache_is_unknown_and_empty() {
    let cache = UpsCache::new();
    assert!(cache.devices().is_empty());
    assert_eq!(cache.state().status, SourceStatus::Unknown);
}

#[test]
fn a_good_poll_is_fresh() {
    let mut cache = UpsCache::new();
    cache.record_poll(vec![good("rack")]);
    assert_eq!(cache.state(), SourceState::ok());
    let devices = cache.devices();
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0].status, SourceStatus::Ok);
    assert_eq!(devices[0].reason, None);
}

#[test]
fn missed_polls_count_up_then_turn_stale_then_drop() {
    let mut cache = UpsCache::new();
    cache.record_poll(vec![good("rack")]);
    for missed in 1..DROP_AFTER_MISSED_POLLS {
        cache.record_unreachable(unreachable_state());
        let devices = cache.devices();
        assert_eq!(devices.len(), 1, "after {missed} missed polls");
        let expected = if missed >= STALE_AFTER_MISSED_POLLS {
            SourceStatus::Stale
        } else {
            SourceStatus::Ok
        };
        assert_eq!(devices[0].status, expected, "after {missed} missed polls");
        assert_eq!(devices[0].ups.as_ref().unwrap().missed_polls, Some(missed));
        assert_eq!(cache.state(), unreachable_state());
    }
    cache.record_unreachable(unreachable_state());
    assert!(cache.devices().is_empty(), "dropped after the limit");
}

#[test]
fn a_recovered_ups_is_fresh_again() {
    let mut cache = UpsCache::new();
    cache.record_poll(vec![good("rack")]);
    for _ in 0..STALE_AFTER_MISSED_POLLS {
        cache.record_unreachable(unreachable_state());
    }
    assert_eq!(cache.devices()[0].status, SourceStatus::Stale);
    cache.record_poll(vec![good("rack")]);
    let device = &cache.devices()[0];
    assert_eq!(device.status, SourceStatus::Ok);
    assert_eq!(device.reason, None);
    assert_eq!(device.ups.as_ref().unwrap().missed_polls, None);
    assert_eq!(cache.state(), SourceState::ok());
}

#[test]
fn one_failing_ups_does_not_age_the_healthy_one() {
    let mut cache = UpsCache::new();
    cache.record_poll(vec![good("rack"), good("desk")]);
    for _ in 0..STALE_AFTER_MISSED_POLLS {
        cache.record_poll(vec![good("rack"), failed("desk")]);
    }
    let devices = cache.devices();
    let status = |id: &str| devices.iter().find(|d| d.id == id).unwrap().status;
    assert_eq!(status("nut:rack"), SourceStatus::Ok);
    assert_eq!(status("nut:desk"), SourceStatus::Stale);
    assert_eq!(cache.state().status, SourceStatus::Unknown);
}

#[test]
fn a_ups_that_vanishes_from_the_list_ages_like_a_failed_one() {
    let mut cache = UpsCache::new();
    cache.record_poll(vec![good("rack"), good("desk")]);
    cache.record_poll(vec![good("rack")]);
    let devices = cache.devices();
    let desk = devices.iter().find(|d| d.id == "nut:desk").unwrap();
    assert_eq!(desk.ups.as_ref().unwrap().missed_polls, Some(1));
    assert_eq!(cache.state(), SourceState::ok());
}

#[test]
fn a_failure_without_a_cached_reading_creates_no_device() {
    let mut cache = UpsCache::new();
    cache.record_poll(vec![failed("rack")]);
    assert!(cache.devices().is_empty());
    assert_eq!(cache.state().status, SourceStatus::Unknown);
}

#[test]
fn clearing_forgets_the_readings() {
    let mut cache = UpsCache::new();
    cache.record_poll(vec![good("rack")]);
    cache.clear();
    assert!(cache.devices().is_empty());
    assert_eq!(cache.state().status, SourceStatus::Unknown);
}
