use super::*;
use crate::hardware::{
    SourceStatus,
    power_devices::nut::{fake_upsd::*, protocol},
};

const POLLED_AT: OffsetDateTime = OffsetDateTime::UNIX_EPOCH;

fn variables(fixture: &str) -> BTreeMap<String, String> {
    let body: Vec<String> = fixture.lines().map(str::to_owned).collect();
    protocol::parse_variables("rack", &body)
}

#[test]
fn an_online_ups_maps_every_field() {
    let device = device("rack", &variables(RACK_ONLINE), POLLED_AT);
    assert_eq!(device.id, "nut:rack");
    assert_eq!(device.kind, DeviceKind::Ups);
    assert_eq!(device.source, DeviceSource::Nut);
    assert_eq!(device.status, SourceStatus::Ok);
    assert_eq!(device.collected_at, Some(POLLED_AT));
    assert_eq!(device.percent, Some(100.0));
    assert_eq!(device.voltage_v, Some(27.3));
    assert_eq!(device.state, Some(ChargeState::Full));
    assert_eq!(device.ac_online, Some(true));
    assert_eq!(
        device.manufacturer.as_deref(),
        Some("American Power Conversion")
    );
    assert_eq!(device.model.as_deref(), Some("Smart-UPS 1500 \"RM\""));
    assert_eq!(device.technology.as_deref(), Some("PbAc"));
    assert_eq!(device.time_to_empty_minutes, None);
    let ups = device.ups.unwrap();
    assert_eq!(ups.runtime_seconds, Some(2160));
    assert_eq!(ups.load_percent, Some(18.0));
    assert_eq!(ups.input_voltage_v, Some(230.1));
    assert_eq!(ups.output_voltage_v, Some(230.1));
    assert_eq!(ups.status_flags, ["OL"]);
    assert_eq!(ups.missed_polls, None);
}

#[test]
fn a_ups_on_battery_reports_the_remaining_runtime_and_a_real_zero_input() {
    let device = device("rack", &variables(RACK_ON_BATTERY), POLLED_AT);
    assert_eq!(device.state, Some(ChargeState::Discharging));
    assert_eq!(device.ac_online, Some(false));
    assert_eq!(device.time_to_empty_minutes, Some(14));
    let ups = device.ups.unwrap();
    assert_eq!(ups.input_voltage_v, Some(0.0), "a real zero stays a number");
    assert_eq!(ups.status_flags, ["OB", "DISCHRG"]);
}

#[test]
fn garbled_numbers_are_left_out_and_flags_are_kept() {
    let device = device("rack", &variables(RACK_CHARGING_LOW), POLLED_AT);
    assert_eq!(device.state, Some(ChargeState::Charging));
    assert_eq!(device.percent, Some(8.0));
    assert_eq!(device.voltage_v, None);
    let ups = device.ups.unwrap();
    assert_eq!(ups.load_percent, None);
    assert_eq!(ups.input_voltage_v, None);
    assert_eq!(ups.status_flags, ["OL", "CHRG", "LB", "RB"]);
}

#[test]
fn a_device_without_variables_is_unknown_not_zero() {
    let device = device("bare", &BTreeMap::new(), POLLED_AT);
    assert_eq!(device.state, Some(ChargeState::Unknown));
    assert_eq!(device.percent, None);
    assert_eq!(device.ac_online, None);
    let ups = device.ups.unwrap();
    assert_eq!(ups.runtime_seconds, None);
    assert!(ups.status_flags.is_empty());
}

#[test]
fn out_of_range_values_and_bad_flags_are_dropped() {
    let mut raw = BTreeMap::new();
    raw.insert("battery.charge".to_owned(), "140".to_owned());
    raw.insert("ups.load".to_owned(), "NaN".to_owned());
    raw.insert("battery.runtime".to_owned(), "-5".to_owned());
    raw.insert(
        "ups.status".to_owned(),
        "OL ol TOOLONGFLAG1 OL BYPASS".to_owned(),
    );
    let device = device("x", &raw, POLLED_AT);
    assert_eq!(device.percent, None);
    let ups = device.ups.unwrap();
    assert_eq!(ups.load_percent, None);
    assert_eq!(ups.runtime_seconds, None);
    assert_eq!(ups.status_flags, ["OL", "BYPASS"]);
}
