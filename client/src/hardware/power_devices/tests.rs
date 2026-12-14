use super::*;
use crate::hardware::golden;
use crate::{
    policy::{self, EntryPoint, Flags},
    scheduler::Context,
};
use model::{CapacityBasis, ChargeState, DeviceKind, DeviceSource, UpsDetails};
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

    golden::assert_matches(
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

    golden::assert_matches("power-stale-ups", &serde_json::to_value(payload).unwrap());
}

#[test]
fn the_golden_payload_of_a_machine_without_power_hardware_is_stable() {
    let payload = PowerPayload::assemble(BatteryReading::none("no battery"), no_ups(), now());

    golden::assert_matches("power-none", &serde_json::to_value(payload).unwrap());
}
