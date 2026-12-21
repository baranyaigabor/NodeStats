use super::*;
use crate::hardware::{
    SourceState,
    power_devices::model::{DeviceSource, PowerDevice},
};

fn battery(health: Option<f64>, cycles: Option<u32>) -> PowerDevice {
    let mut device = PowerDevice::new(
        "iokit:AppleSmartBattery",
        DeviceKind::Battery,
        DeviceSource::Iokit,
    );
    device.name = Some("Internal battery".into());
    device.health_percent = health;
    device.cycle_count = cycles;
    device
}

fn reading(devices: Vec<PowerDevice>) -> BatteryReading {
    BatteryReading {
        devices,
        mains_online: None,
        state: SourceState::ok(),
    }
}

#[test]
fn a_healthy_battery_is_ok_and_names_its_cycles() {
    let check = check_reading(&reading(vec![battery(Some(92.0), Some(210))]));
    assert_eq!(check.verdict(), Verdict::Ok);
    let json = serde_json::to_value(&check).unwrap();
    assert_eq!(json["value"], 92.0);
    assert_eq!(
        json["items"][0]["reason"],
        "92% of the design capacity after 210 cycles."
    );
}

#[test]
fn the_documented_boundaries_decide_warning_and_critical() {
    assert_eq!(
        check_reading(&reading(vec![battery(Some(79.0), None)])).verdict(),
        Verdict::Warning
    );
    assert_eq!(
        check_reading(&reading(vec![battery(Some(59.0), None)])).verdict(),
        Verdict::Critical
    );
}

#[test]
fn the_weakest_of_several_batteries_decides() {
    let check = check_reading(&reading(vec![
        battery(Some(95.0), None),
        battery(Some(55.0), None),
    ]));
    assert_eq!(check.verdict(), Verdict::Critical);
    assert_eq!(check.items().len(), 2);
}

#[test]
fn a_machine_without_a_battery_is_unavailable_with_the_reader_reason() {
    let reading = BatteryReading::none("this Mac has no battery");
    let check = check_reading(&reading);
    assert_eq!(check.verdict(), Verdict::Unavailable);
    assert_eq!(check.reason(), Some("this Mac has no battery"));
}

#[test]
fn a_battery_without_capacity_figures_never_passes() {
    let check = check_reading(&reading(vec![battery(None, Some(100))]));
    assert_eq!(check.verdict(), Verdict::Unavailable);
    assert_eq!(check.items().len(), 1);
}

#[test]
fn a_ups_is_not_a_battery_of_this_machine() {
    let mut ups = PowerDevice::new("nut:rack", DeviceKind::Ups, DeviceSource::Nut);
    ups.health_percent = Some(10.0);
    let check = check_reading(&reading(vec![ups]));
    assert_eq!(check.verdict(), Verdict::Unavailable);
}
