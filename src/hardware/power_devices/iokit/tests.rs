use super::*;
use crate::hardware::SourceStatus;

const REAL_MAC: &str = include_str!("fixtures/m5-pro-heavy-load-on-adapter.plist");

fn dictionaries(xml: &str) -> Vec<Dictionary> {
    Value::from_reader_xml(xml.as_bytes())
        .unwrap()
        .into_array()
        .unwrap()
        .into_iter()
        .filter_map(Value::into_dictionary)
        .collect()
}

fn dictionary(entries: &[(&str, Value)]) -> Dictionary {
    let mut dictionary = Dictionary::new();
    for (key, value) in entries {
        dictionary.insert((*key).into(), value.clone());
    }
    dictionary
}

fn int(value: i64) -> Value {
    Value::Integer(value.into())
}

fn on_adapter(extra: &[(&str, Value)]) -> Vec<Dictionary> {
    let mut entries = vec![
        ("ExternalConnected", Value::Boolean(true)),
        ("Voltage", int(12_000)),
        ("CurrentCapacity", int(50)),
        ("MaxCapacity", int(100)),
    ];
    entries.extend_from_slice(extra);
    vec![dictionary(&entries)]
}

#[test]
fn a_real_apple_silicon_capture_follows_the_measured_current_not_the_charger_flag() {
    let reading = from_dictionaries(&dictionaries(REAL_MAC));
    assert_eq!(reading.state.status, SourceStatus::Ok);
    assert_eq!(reading.mains_online, Some(true));
    let [battery] = reading.devices.as_slice() else {
        panic!("one battery expected");
    };
    assert_eq!(battery.id, "iokit:AppleSmartBattery");
    assert_eq!(battery.source, DeviceSource::Iokit);
    assert_eq!(battery.state, Some(ChargeState::Discharging));
    assert_eq!(battery.ac_online, Some(true));
    assert_eq!(battery.percent, Some(70.0));
    assert_eq!(battery.cycle_count, Some(110));
    assert_eq!(battery.voltage_v, Some(11.918));
    assert_eq!(battery.charge_rate_w, Some(-23.157));
    assert_eq!(battery.design_wh, Some(102.245));
    assert_eq!(battery.full_charge_wh, Some(100.528));
    assert_eq!(battery.current_wh, Some(67.241));
    assert_eq!(battery.health_percent, Some(98.3));
    assert_eq!(battery.capacity_basis, Some(CapacityBasis::VoltageEstimate));
    assert_eq!(battery.time_to_empty_minutes, Some(302));
    assert_eq!(battery.time_to_full_minutes, None);
}

#[test]
fn an_unsigned_wrapped_current_from_the_native_registry_is_negative() {
    let wrapped = Value::Integer(18_446_744_073_709_550_471u64.into());
    let reading = from_dictionaries(&on_adapter(&[("InstantAmperage", wrapped)]));
    let battery = &reading.devices[0];
    assert_eq!(battery.state, Some(ChargeState::Discharging));
    assert_eq!(battery.charge_rate_w, Some(-13.74));
}

#[test]
fn a_charging_battery_with_top_level_milliamp_hour_capacities() {
    let reading = from_dictionaries(&on_adapter(&[
        ("InstantAmperage", int(1_500)),
        ("DesignCapacity", int(6_000)),
        ("AppleRawMaxCapacity", int(5_400)),
        ("AppleRawCurrentCapacity", int(2_700)),
        ("AvgTimeToFull", int(90)),
        ("AvgTimeToEmpty", int(65_535)),
        ("CycleCount", int(0)),
    ]));
    let battery = &reading.devices[0];
    assert_eq!(battery.state, Some(ChargeState::Charging));
    assert_eq!(battery.charge_rate_w, Some(18.0));
    assert_eq!(battery.design_wh, Some(72.0));
    assert_eq!(battery.full_charge_wh, Some(64.8));
    assert_eq!(battery.current_wh, Some(32.4));
    assert_eq!(battery.health_percent, Some(90.0));
    assert_eq!(battery.time_to_full_minutes, Some(90));
    assert_eq!(battery.time_to_empty_minutes, None);
    assert_eq!(battery.cycle_count, Some(0), "a real zero stays a number");
}

#[test]
fn an_idle_battery_on_an_adapter_is_full_or_not_charging() {
    let full = from_dictionaries(&on_adapter(&[
        ("InstantAmperage", int(3)),
        ("FullyCharged", Value::Boolean(true)),
    ]));
    assert_eq!(full.devices[0].state, Some(ChargeState::Full));
    assert_eq!(full.devices[0].charge_rate_w, Some(0.036));
    let held = from_dictionaries(&on_adapter(&[("InstantAmperage", int(0))]));
    assert_eq!(held.devices[0].state, Some(ChargeState::NotCharging));
}

#[test]
fn without_a_current_the_flags_decide_and_the_rate_stays_absent() {
    let charging = from_dictionaries(&on_adapter(&[("IsCharging", Value::Boolean(true))]));
    assert_eq!(charging.devices[0].state, Some(ChargeState::Charging));
    assert_eq!(charging.devices[0].charge_rate_w, None);

    let unplugged = from_dictionaries(&[dictionary(&[
        ("ExternalConnected", Value::Boolean(false)),
        ("CurrentCapacity", int(40)),
        ("MaxCapacity", int(100)),
    ])]);
    assert_eq!(unplugged.devices[0].state, Some(ChargeState::Discharging));
    assert_eq!(unplugged.mains_online, Some(false));
}

#[test]
fn missing_fields_stay_absent() {
    let reading = from_dictionaries(&[dictionary(&[("CurrentCapacity", int(40))])]);
    let battery = &reading.devices[0];
    assert_eq!(battery.cycle_count, None);
    assert_eq!(battery.design_wh, None);
    assert_eq!(battery.voltage_v, None);
    assert_eq!(battery.percent, None);
    assert_eq!(battery.capacity_basis, None);
}

#[test]
fn out_of_range_voltage_and_current_are_dropped() {
    let reading = from_dictionaries(&[dictionary(&[
        ("Voltage", int(999_999)),
        ("InstantAmperage", int(900_000)),
        ("DesignCapacity", int(6_000)),
    ])]);
    let battery = &reading.devices[0];
    assert_eq!(battery.voltage_v, None);
    assert_eq!(battery.charge_rate_w, None);
    assert_eq!(battery.design_wh, None);
}

#[test]
fn a_mac_without_a_battery_is_unsupported() {
    for entries in [
        Vec::new(),
        vec![dictionary(&[("BatteryInstalled", Value::Boolean(false))])],
    ] {
        let reading = from_dictionaries(&entries);
        assert!(reading.devices.is_empty());
        assert_eq!(reading.state.status, SourceStatus::Unsupported);
    }
}

#[test]
fn reading_the_real_registry_never_fails() {
    let reading = read();
    assert!(matches!(
        reading.state.status,
        SourceStatus::Ok | SourceStatus::Unsupported
    ));
}

fn text(value: &str) -> Value {
    Value::String(value.into())
}

fn battery_entry(extra: &[(&str, Value)]) -> Dictionary {
    let mut entries = vec![
        ("ExternalConnected", Value::Boolean(false)),
        ("Voltage", int(12_000)),
        ("CurrentCapacity", int(50)),
        ("MaxCapacity", int(100)),
    ];
    entries.extend_from_slice(extra);
    dictionary(&entries)
}

#[test]
fn model_serial_and_temperature_come_from_the_battery_entry_and_its_pack() {
    let battery = battery_entry(&[
        ("DeviceName", text("FAKE-CELL-MODEL")),
        ("Serial", text("FAKE-BAT-001")),
        ("Manufacturer", text("Acme Power")),
    ]);
    // 3000 hundredths of a degree Celsius is 30.0 °C.
    let pack = dictionary(&[("Temperature", int(3000))]);
    let reading = from_registry(&[battery], Some(&pack));
    let device = &reading.devices[0];
    assert_eq!(device.model.as_deref(), Some("FAKE-CELL-MODEL"));
    assert_eq!(device.serial_number.as_deref(), Some("FAKE-BAT-001"));
    assert_eq!(device.manufacturer.as_deref(), Some("Acme Power"));
    let temperature = device.temperature_c.expect("a plausible temperature");
    assert!((temperature - 30.0).abs() < 1e-9, "got {temperature}");
    // The Mac reader does not decode the manufacture date, so it is never guessed.
    assert_eq!(device.manufacture_date, None);
}

#[test]
fn the_battery_entry_wins_over_the_pack_and_blank_text_is_absent() {
    let battery = battery_entry(&[
        ("Serial", text("   ")),
        ("Manufacturer", text("   ")),
        (
            "BatteryData",
            Value::Dictionary(dictionary(&[("Temperature", int(3100))])),
        ),
    ]);
    let pack = dictionary(&[
        ("Temperature", int(2500)),
        ("Serial", text("FAKE-PACK-002")),
    ]);
    let reading = from_registry(&[battery], Some(&pack));
    let device = &reading.devices[0];
    // The battery's own BatteryData is read before the pack, so 3100 (31.0 °C) wins over 2500.
    let temperature = device.temperature_c.expect("a plausible temperature");
    assert!((temperature - 31.0).abs() < 1e-9, "got {temperature}");
    // A blank serial on the battery entry falls through to the pack.
    assert_eq!(device.serial_number.as_deref(), Some("FAKE-PACK-002"));
    assert_eq!(device.manufacturer, None);
}

#[test]
fn an_unrealistic_temperature_is_dropped() {
    for centi_c in [-5_000, 15_000] {
        let battery = battery_entry(&[]);
        let pack = dictionary(&[("Temperature", int(centi_c))]);
        let reading = from_registry(&[battery], Some(&pack));
        assert_eq!(reading.devices[0].temperature_c, None, "{centi_c}");
    }
}

#[test]
fn a_mac_without_the_new_keys_keeps_them_absent() {
    let reading = from_dictionaries(&on_adapter(&[]));
    let device = &reading.devices[0];
    assert_eq!(device.serial_number, None);
    assert_eq!(device.temperature_c, None);
    assert_eq!(device.manufacturer, None);
    assert_eq!(device.model, None);
}
