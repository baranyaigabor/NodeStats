use super::*;
use crate::hardware::golden::assert_golden;
use crate::{
    policy::{self, EntryPoint, Flags},
    scheduler::Context,
};
use model::{
    CapacityBasis, ChargeState, DeviceKind, DeviceSource, UpsDetails, manufacture_date,
    plausible_temperature_c, serial_number,
};
use serde_json::json;
use std::{fs, time::Duration};

fn battery(id: &str, state: ChargeState) -> PowerDevice {
    let mut device = PowerDevice::new(id, DeviceKind::Battery, DeviceSource::Sysfs);
    device.state = Some(state);
    device
}

fn ups(id: &str) -> PowerDevice {
    PowerDevice::new(id, DeviceKind::Ups, DeviceSource::Nut)
}

fn reading(devices: Vec<PowerDevice>) -> BatteryReading {
    BatteryReading {
        devices,
        mains_online: None,
        state: SourceState::ok(),
    }
}

fn no_ups() -> NutReading {
    NutReading {
        devices: Vec::new(),
        state: SourceState::unsupported("NUT is not configured"),
    }
}

fn now() -> OffsetDateTime {
    OffsetDateTime::UNIX_EPOCH
}

#[test]
fn batteries_come_before_ups_devices_and_each_group_is_ordered() {
    let payload = PowerPayload::assemble(
        reading(vec![
            battery("sysfs:BAT1", ChargeState::Charging),
            battery("sysfs:BAT0", ChargeState::Discharging),
        ]),
        NutReading {
            devices: vec![ups("nut:rack"), ups("nut:desk")],
            state: SourceState::ok(),
        },
        now(),
    );
    let ids: Vec<_> = payload.devices.iter().map(|d| d.id.as_str()).collect();
    assert_eq!(ids, ["sysfs:BAT0", "sysfs:BAT1", "nut:desk", "nut:rack"]);
}

#[test]
fn a_battery_carries_the_collection_time_and_a_ups_keeps_its_own() {
    let polled = now() + Duration::from_secs(5);
    let mut cached = ups("nut:rack");
    cached.collected_at = Some(polled);
    let payload = PowerPayload::assemble(
        reading(vec![battery("sysfs:BAT0", ChargeState::Full)]),
        NutReading {
            devices: vec![cached],
            state: SourceState::ok(),
        },
        now(),
    );
    assert_eq!(payload.devices[0].collected_at, Some(now()));
    assert_eq!(payload.devices[1].collected_at, Some(polled));
}

#[test]
fn the_power_source_follows_the_batteries_and_ignores_a_ups() {
    let on_battery = PowerPayload::assemble(
        reading(vec![battery("b", ChargeState::Discharging)]),
        NutReading {
            devices: vec![ups("u")],
            state: SourceState::ok(),
        },
        now(),
    );
    assert_eq!(on_battery.power_source, Some(PowerSourceKind::Battery));
    let desktop = PowerPayload::assemble(BatteryReading::none("none"), no_ups(), now());
    assert_eq!(desktop.power_source, None);
}

#[test]
fn a_machine_without_power_hardware_reports_two_unsupported_sources() {
    let payload = PowerPayload::assemble(BatteryReading::none("no battery"), no_ups(), now());
    let value = serde_json::to_value(&payload).unwrap();
    assert_eq!(
        value,
        json!({
            "devices": [],
            "sources": {
                "battery": {"status": "unsupported", "reason": "no battery"},
                "ups": {"status": "unsupported", "reason": "NUT is not configured"}
            }
        })
    );
}

#[test]
fn the_payload_leaves_out_the_fields_the_registry_owns() {
    let payload = PowerPayload::assemble(BatteryReading::none("none"), no_ups(), now());
    let value = serde_json::to_value(payload).unwrap();
    for key in crate::sections::METADATA_KEYS {
        assert!(value.get(key).is_none(), "{key}");
    }
}

#[test]
fn the_provider_is_a_medium_section_sent_with_every_sample() {
    let (_dir, handle) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let section = PowerSection::new(handle);
    assert_eq!(section.name(), "power");
    assert_eq!(section.tier(), Tier::Medium);
    assert_eq!(section.delivery(), Delivery::Always);
    assert!(!section.partial());
}

#[test]
fn collecting_on_this_machine_yields_a_bounded_object_with_both_sources() {
    let (_dir, handle) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let mut section = PowerSection::new(handle);
    let value = section
        .collect(&Context {
            interval: Duration::from_secs(10),
        })
        .unwrap();
    assert!(value["devices"].is_array());
    assert_eq!(value["sources"]["ups"]["status"], "unsupported");
    assert!(value["sources"]["battery"]["status"].is_string());
    assert!(serde_json::to_vec(&value).unwrap().len() < crate::sections::MAX_SECTION_BYTES);
}

#[test]
fn removing_the_nut_table_from_the_config_stops_the_polling() {
    let (dir, handle) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let config = dir.path().join(crate::config::CONFIG_FILE);
    fs::write(&config, "[nut]\nhost = \"bad host\"\n").unwrap();
    handle.fresh();
    let mut section = PowerSection::new(handle.clone());
    let context = Context {
        interval: Duration::from_secs(10),
    };
    let configured = section.collect(&context).unwrap();
    assert_eq!(configured["sources"]["ups"]["status"], "unknown");

    fs::write(&config, "read_only = false\n").unwrap();
    handle.fresh();
    let removed = section.collect(&context).unwrap();
    assert_eq!(removed["sources"]["ups"]["status"], "unsupported");
}

fn laptop_battery() -> PowerDevice {
    let mut device = PowerDevice::new("sysfs:BAT0", DeviceKind::Battery, DeviceSource::Sysfs);
    device.name = Some("BAT0".into());
    device.manufacturer = Some("SMP".into());
    device.model = Some("L19M4PF1".into());
    device.technology = Some("Li-poly".into());
    device.serial_number = Some("FAKE-BAT-001".into());
    device.manufacture_date = Some("2021-02-09".into());
    device.temperature_c = Some(31.2);
    device.state = Some(ChargeState::Discharging);
    device.ac_online = Some(false);
    device.percent = Some(64.0);
    device.cycle_count = Some(212);
    device.design_wh = Some(57.0);
    device.full_charge_wh = Some(52.3);
    device.current_wh = Some(33.5);
    device.health_percent = Some(91.8);
    device.capacity_basis = Some(CapacityBasis::Reported);
    device.charge_rate_w = Some(-11.4);
    device.voltage_v = Some(11.8);
    device.time_to_empty_minutes = Some(176);
    device
}

fn rack_ups(status: SourceState, missed_polls: u32) -> PowerDevice {
    let mut device = ups("nut:rack").with_state(status);
    device.name = Some("rack".into());
    device.manufacturer = Some("APC".into());
    device.model = Some("Smart-UPS 1500".into());
    device.state = Some(ChargeState::Full);
    device.percent = Some(100.0);
    device.collected_at = Some(now());
    device.ups = Some(UpsDetails {
        runtime_seconds: Some(1860),
        load_percent: Some(23.0),
        input_voltage_v: Some(229.5),
        output_voltage_v: Some(230.0),
        status_flags: vec!["OL".into()],
        missed_polls: Some(missed_polls),
    });
    device
}

#[test]
fn the_golden_payload_of_a_laptop_on_battery_with_a_ups_is_stable() {
    let batteries = BatteryReading {
        devices: vec![laptop_battery()],
        mains_online: Some(false),
        state: SourceState::ok(),
    };
    let ups = NutReading {
        devices: vec![rack_ups(SourceState::ok(), 0)],
        state: SourceState::ok(),
    };

    let payload = PowerPayload::assemble(batteries, ups, now());

    assert_golden!(
        "power-laptop-and-ups",
        &serde_json::to_value(payload).unwrap(),
    );
}

#[test]
fn the_golden_payload_of_a_ups_that_stopped_answering_is_stable() {
    let stale = SourceState::because(
        crate::hardware::SourceStatus::Stale,
        "the UPS did not answer for 3 polls",
    );
    let ups = NutReading {
        devices: vec![rack_ups(stale, 3)],
        state: SourceState::ok(),
    };

    let payload = PowerPayload::assemble(BatteryReading::none("no battery"), ups, now());

    assert_golden!("power-stale-ups", &serde_json::to_value(payload).unwrap());
}

#[test]
fn the_golden_payload_of_a_machine_without_power_hardware_is_stable() {
    let payload = PowerPayload::assemble(BatteryReading::none("no battery"), no_ups(), now());

    assert_golden!("power-none", &serde_json::to_value(payload).unwrap());
}

#[test]
fn manufacture_dates_must_be_real_calendar_dates_between_1990_and_2100() {
    assert_eq!(
        manufacture_date(2021.0, 2.0, 9.0).as_deref(),
        Some("2021-02-09")
    );
    assert_eq!(
        manufacture_date(2000.0, 2.0, 29.0).as_deref(),
        Some("2000-02-29")
    );
    assert_eq!(
        manufacture_date(2024.0, 2.0, 29.0).as_deref(),
        Some("2024-02-29")
    );
    assert_eq!(
        manufacture_date(2100.0, 12.0, 31.0).as_deref(),
        Some("2100-12-31")
    );
    assert_eq!(manufacture_date(2023.0, 2.0, 29.0), None);
    assert_eq!(manufacture_date(2100.0, 2.0, 29.0), None);
    assert_eq!(manufacture_date(2021.0, 4.0, 31.0), None);
    assert_eq!(manufacture_date(2021.0, 13.0, 1.0), None);
    assert_eq!(manufacture_date(2021.0, 0.0, 1.0), None);
    assert_eq!(manufacture_date(2021.0, 1.0, 0.0), None);
    assert_eq!(manufacture_date(1989.0, 12.0, 31.0), None);
    assert_eq!(manufacture_date(2101.0, 1.0, 1.0), None);
    assert_eq!(manufacture_date(2021.5, 1.0, 1.0), None);
    assert_eq!(manufacture_date(f64::NAN, 1.0, 1.0), None);
}

#[test]
fn battery_temperatures_outside_minus_20_to_100_celsius_are_dropped() {
    assert_eq!(plausible_temperature_c(-20.0), Some(-20.0));
    assert_eq!(plausible_temperature_c(100.0), Some(100.0));
    assert_eq!(plausible_temperature_c(31.26), Some(31.3));
    assert_eq!(plausible_temperature_c(-20.1), None);
    assert_eq!(plausible_temperature_c(100.1), None);
    assert_eq!(plausible_temperature_c(f64::NAN), None);
}

#[test]
fn serial_numbers_are_trimmed_bounded_and_never_blank() {
    assert_eq!(
        serial_number("  FAKE-BAT-001 ").as_deref(),
        Some("FAKE-BAT-001")
    );
    assert_eq!(serial_number(" \t ").as_deref(), None);
    assert_eq!(serial_number("FAKE\u{7}BAT").as_deref(), Some("FAKEBAT"));
    let long = serial_number(&"S".repeat(100)).unwrap();
    assert_eq!(long.chars().count(), 64);
}

/// A battery of the test fixtures with a name, a health and a cycle count, from the given source.
fn named_battery(name: &str, source: DeviceSource) -> PowerDevice {
    let mut device = PowerDevice::new(format!("test:{name}"), DeviceKind::Battery, source);
    device.name = Some(name.into());
    device.health_percent = Some(91.5);
    device.cycle_count = Some(212);
    device
}

#[test]
fn health_and_cycles_are_keyed_per_battery_by_a_token_of_its_name() {
    let metrics = battery_metrics(&[named_battery("BAT-TEST-A", DeviceSource::Sysfs)]);
    let token = crate::metrics::id("BAT-TEST-A");
    let health = metrics
        .iter()
        .find(|metric| metric.key == format!("battery.health.{token}"))
        .expect("health metric");
    assert_eq!(health.unit, "%");
    assert_eq!(health.group, "system");
    assert_eq!(health.scope, "battery");
    assert_eq!(health.value, Some(91.5));
    let cycles = metrics
        .iter()
        .find(|metric| metric.key == format!("battery.cycles.{token}"))
        .expect("cycle metric");
    assert_eq!(cycles.unit, "cycles");
    assert_eq!(cycles.value, Some(212.0));
    assert_eq!(
        metrics.len(),
        2,
        "a sysfs battery adds no charge, the fast sensors report it"
    );
}

#[test]
fn the_serial_number_and_the_identifier_never_reach_a_key_or_a_label() {
    let mut device = named_battery("BAT-TEST-B", DeviceSource::Wmi);
    device.serial_number = Some("SN-FAKE-7781".into());
    device.manufacturer = Some("Example Power Co".into());
    for metric in battery_metrics(&[device]) {
        assert!(!metric.key.contains("SN-FAKE"), "{}", metric.key);
        assert!(!metric.label.contains("SN-FAKE"), "{}", metric.label);
        assert!(
            !metric.key.contains("test:"),
            "the device identifier stays out of keys"
        );
    }
}

#[test]
fn a_missing_health_or_cycle_count_emits_nothing_and_never_a_zero() {
    let mut device = named_battery("BAT-TEST-C", DeviceSource::Sysfs);
    device.health_percent = None;
    device.cycle_count = None;
    assert!(battery_metrics(&[device]).is_empty());
}

#[test]
fn health_above_one_hundred_percent_is_reported_as_read() {
    let mut device = named_battery("BAT-TEST-D", DeviceSource::Sysfs);
    device.health_percent = Some(103.0);
    let metrics = battery_metrics(&[device]);
    assert_eq!(metrics[0].value, Some(103.0));
}

#[test]
fn windows_charge_is_emitted_under_the_battery_token_and_other_sources_are_left_alone() {
    let mut windows = named_battery("BAT0", DeviceSource::Wmi);
    windows.percent = Some(64.0);
    let token = crate::metrics::id("BAT0");
    let metrics = battery_metrics(&[windows]);
    let charge = metrics
        .iter()
        .find(|metric| metric.key == format!("system.battery.{token}"))
        .expect("Windows charge");
    assert_eq!(charge.unit, "%");
    assert_eq!(charge.value, Some(64.0));

    let mut linux = named_battery("BAT1", DeviceSource::Sysfs);
    linux.percent = Some(40.0);
    let mut mac = named_battery("AppleSmartBattery", DeviceSource::Iokit);
    mac.percent = Some(55.0);
    let others = battery_metrics(&[linux, mac]);
    assert!(
        others
            .iter()
            .all(|metric| !metric.key.starts_with("system.battery.")),
        "Linux and macOS charge comes from the fast sensors under their own keys"
    );
}

#[test]
fn ups_devices_add_no_battery_metrics() {
    let mut device = PowerDevice::new("test:ups", DeviceKind::Ups, DeviceSource::Nut);
    device.name = Some("UPS-TEST".into());
    device.health_percent = Some(80.0);
    device.cycle_count = Some(3);
    assert!(battery_metrics(&[device]).is_empty());
}

#[test]
fn battery_metric_keys_stay_out_of_the_power_family_and_the_charge_family() {
    let mut device = named_battery("BAT-TEST-E", DeviceSource::Wmi);
    device.percent = Some(70.0);
    let keys: Vec<String> = battery_metrics(&[device])
        .into_iter()
        .map(|metric| metric.key)
        .collect();
    assert_eq!(keys.len(), 3);
    for key in &keys {
        assert!(
            !key.starts_with("power."),
            "{key} would reach the power source classifier"
        );
        assert!(!key.starts_with("power"), "{key}");
    }
    let token = crate::metrics::id("BAT-TEST-E");
    assert!(keys.contains(&format!("battery.health.{token}")));
    assert!(keys.contains(&format!("battery.cycles.{token}")));
    assert!(keys.contains(&format!("system.battery.{token}")));
}

#[test]
fn the_cache_reads_the_batteries_at_most_once_a_minute() {
    use std::cell::Cell;
    let reads = Cell::new(0);
    let read = || {
        reads.set(reads.get() + 1);
        vec![named_battery("BAT-TEST-F", DeviceSource::Sysfs)]
    };
    let start = Instant::now();
    let mut cache = BatteryMetrics::default();
    let first = cache.sample(start, read);
    assert_eq!(first.len(), 2);
    cache.sample(start + Duration::from_secs(30), read);
    assert_eq!(
        reads.get(),
        1,
        "a sample within the cadence reuses the last read"
    );
    let later = cache.sample(start + Duration::from_secs(61), read);
    assert_eq!(reads.get(), 2);
    let keys = |metrics: &[Metric]| -> Vec<(String, Option<f64>)> {
        metrics
            .iter()
            .map(|metric| (metric.key.clone(), metric.value))
            .collect()
    };
    assert_eq!(keys(&later), keys(&first));
}

#[test]
fn the_battery_token_matches_the_vector_the_frontend_model_pins() {
    // The same vector is asserted by the frontend battery history model, so both sides name a battery alike.
    assert_eq!(crate::metrics::id("BAT-TEST-A"), "a4cdd489");
}
