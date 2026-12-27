use super::*;
use crate::hardware::SourceStatus;
use crate::hardware::power_devices::model::{PowerSourceKind, power_source};
use std::fs;
use tempfile::TempDir;

fn tree(files: &[(&str, &str)]) -> TempDir {
    let dir = tempfile::tempdir().unwrap();
    for (path, content) in files {
        let target = dir.path().join(path);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(target, content).unwrap();
    }
    dir
}

const CHARGING_LAPTOP: &[(&str, &str)] = &[
    ("AC/type", "Mains\n"),
    ("AC/online", "1\n"),
    ("BAT0/type", "Battery\n"),
    ("BAT0/present", "1\n"),
    ("BAT0/status", "Charging\n"),
    ("BAT0/capacity", "62\n"),
    ("BAT0/cycle_count", "212\n"),
    ("BAT0/technology", "Li-ion\n"),
    ("BAT0/manufacturer", "SMP\n"),
    ("BAT0/model_name", "5B10W13930\n"),
    ("BAT0/serial_number", "FAKE-BAT-001\n"),
    ("BAT0/temp", "312\n"),
    ("BAT0/manufacture_year", "2021\n"),
    ("BAT0/manufacture_month", "2\n"),
    ("BAT0/manufacture_day", "9\n"),
    ("BAT0/energy_full_design", "57000000\n"),
    ("BAT0/energy_full", "51300000\n"),
    ("BAT0/energy_now", "31806000\n"),
    ("BAT0/power_now", "24500000\n"),
    ("BAT0/voltage_now", "12100000\n"),
];

#[test]
fn a_charging_battery_reports_energy_rate_and_health() {
    let dir = tree(CHARGING_LAPTOP);
    let reading = read(dir.path());
    assert_eq!(reading.state.status, SourceStatus::Ok);
    assert_eq!(reading.mains_online, Some(true));
    let [battery] = reading.devices.as_slice() else {
        panic!("one battery expected");
    };
    assert_eq!(battery.id, "sysfs:BAT0");
    assert_eq!(battery.kind, DeviceKind::Battery);
    assert_eq!(battery.state, Some(ChargeState::Charging));
    assert_eq!(battery.percent, Some(62.0));
    assert_eq!(battery.cycle_count, Some(212));
    assert_eq!(battery.design_wh, Some(57.0));
    assert_eq!(battery.full_charge_wh, Some(51.3));
    assert_eq!(battery.current_wh, Some(31.806));
    assert_eq!(battery.health_percent, Some(90.0));
    assert_eq!(battery.capacity_basis, Some(CapacityBasis::Reported));
    assert_eq!(battery.charge_rate_w, Some(24.5));
    assert_eq!(battery.voltage_v, Some(12.1));
    assert_eq!(battery.time_to_full_minutes, Some(48));
    assert_eq!(battery.time_to_empty_minutes, None);
    assert_eq!(battery.manufacturer.as_deref(), Some("SMP"));
    assert_eq!(battery.model.as_deref(), Some("5B10W13930"));
    assert_eq!(battery.serial_number.as_deref(), Some("FAKE-BAT-001"));
    let json = serde_json::to_value(battery).unwrap();
    assert_eq!(json["serialNumber"], "FAKE-BAT-001");
    assert_eq!(json["temperatureC"], 31.2);
    assert_eq!(json["manufactureDate"], "2021-02-09");
}

#[test]
fn a_kernel_temperature_in_tenths_of_a_degree_and_a_manufacture_date_are_read() {
    let dir = tree(&[
        ("BAT0/type", "Battery\n"),
        ("BAT0/present", "1\n"),
        ("BAT0/status", "Discharging\n"),
        ("BAT0/temp", "312\n"),
        ("BAT0/serial_number", "  FAKE-BAT-002  \n"),
        ("BAT0/manufacture_year", "2020\n"),
        ("BAT0/manufacture_month", "2\n"),
        ("BAT0/manufacture_day", "29\n"),
    ]);
    let battery = read(dir.path()).devices.into_iter().next().unwrap();
    assert_eq!(battery.temperature_c, Some(31.2));
    assert_eq!(battery.serial_number.as_deref(), Some("FAKE-BAT-002"));
    assert_eq!(battery.manufacture_date.as_deref(), Some("2020-02-29"));
}

#[test]
fn an_unrealistic_temperature_an_empty_serial_and_an_impossible_date_stay_absent() {
    let dir = tree(&[
        ("BAT0/type", "Battery\n"),
        ("BAT0/present", "1\n"),
        ("BAT0/status", "Discharging\n"),
        ("BAT0/temp", "1500\n"),
        ("BAT0/serial_number", "   \n"),
        ("BAT0/manufacture_year", "2021\n"),
        ("BAT0/manufacture_month", "2\n"),
        ("BAT0/manufacture_day", "30\n"),
    ]);
    let battery = read(dir.path()).devices.into_iter().next().unwrap();
    assert_eq!(battery.temperature_c, None);
    assert_eq!(battery.serial_number, None);
    assert_eq!(battery.manufacture_date, None);
    let json = serde_json::to_value(&battery).unwrap();
    assert!(json.get("temperatureC").is_none());
    assert!(json.get("serialNumber").is_none());
    assert!(json.get("manufactureDate").is_none());
}

#[test]
fn a_manufacture_date_needs_all_three_parts() {
    let dir = tree(&[
        ("BAT0/type", "Battery\n"),
        ("BAT0/present", "1\n"),
        ("BAT0/status", "Discharging\n"),
        ("BAT0/manufacture_year", "2021\n"),
        ("BAT0/manufacture_month", "2\n"),
    ]);
    let battery = read(dir.path()).devices.into_iter().next().unwrap();
    assert_eq!(battery.manufacture_date, None);
}

#[test]
fn the_discharge_rate_is_negative_and_drives_the_time_to_empty() {
    let dir = tree(&[
        ("BAT0/type", "Battery"),
        ("BAT0/status", "Discharging"),
        ("BAT0/capacity", "50"),
        ("BAT0/energy_full", "40000000"),
        ("BAT0/energy_now", "20000000"),
        ("BAT0/power_now", "10000000"),
    ]);
    let battery = &read(dir.path()).devices[0];
    assert_eq!(battery.charge_rate_w, Some(-10.0));
    assert_eq!(battery.time_to_empty_minutes, Some(120));
    assert_eq!(battery.time_to_full_minutes, None);
}

#[test]
fn a_reported_time_to_empty_wins_over_the_estimate() {
    let dir = tree(&[
        ("BAT0/type", "Battery"),
        ("BAT0/status", "Discharging"),
        ("BAT0/energy_full", "40000000"),
        ("BAT0/energy_now", "20000000"),
        ("BAT0/power_now", "10000000"),
        ("BAT0/time_to_empty_now", "5400"),
    ]);
    assert_eq!(read(dir.path()).devices[0].time_to_empty_minutes, Some(90));
}

#[test]
fn several_batteries_are_listed_in_name_order_with_the_mains_state() {
    let dir = tree(&[
        ("AC/type", "Mains"),
        ("AC/online", "0"),
        ("BAT1/type", "Battery"),
        ("BAT1/status", "Not charging"),
        ("BAT1/capacity", "80"),
        ("BAT0/type", "Battery"),
        ("BAT0/status", "Discharging"),
        ("BAT0/capacity", "35"),
    ]);
    let reading = read(dir.path());
    let ids: Vec<_> = reading.devices.iter().map(|d| d.id.as_str()).collect();
    assert_eq!(ids, ["sysfs:BAT0", "sysfs:BAT1"]);
    assert_eq!(reading.mains_online, Some(false));
    assert_eq!(reading.devices[1].state, Some(ChargeState::NotCharging));
    assert_eq!(
        power_source(&reading.devices, reading.mains_online),
        Some(PowerSourceKind::Battery)
    );
}

#[test]
fn a_driver_that_reports_only_charge_is_converted_and_marked_as_an_estimate() {
    let dir = tree(&[
        ("BAT0/type", "Battery"),
        ("BAT0/status", "Full"),
        ("BAT0/charge_full_design", "5000000"),
        ("BAT0/charge_full", "4500000"),
        ("BAT0/charge_now", "4500000"),
        ("BAT0/voltage_min_design", "11400000"),
    ]);
    let battery = &read(dir.path()).devices[0];
    assert_eq!(battery.design_wh, Some(57.0));
    assert_eq!(battery.full_charge_wh, Some(51.3));
    assert_eq!(battery.capacity_basis, Some(CapacityBasis::VoltageEstimate));
    assert_eq!(battery.health_percent, Some(90.0));
}

#[test]
fn missing_fields_stay_absent_and_never_become_zero() {
    let dir = tree(&[
        ("BAT0/type", "Battery"),
        ("BAT0/status", "Discharging"),
        ("BAT0/capacity", "71"),
    ]);
    let battery = &read(dir.path()).devices[0];
    assert_eq!(battery.percent, Some(71.0));
    assert_eq!(battery.cycle_count, None);
    assert_eq!(battery.design_wh, None);
    assert_eq!(battery.full_charge_wh, None);
    assert_eq!(battery.charge_rate_w, None);
    assert_eq!(battery.health_percent, None);
    assert_eq!(battery.capacity_basis, None);
    let json = serde_json::to_value(battery).unwrap();
    for field in ["cycleCount", "designWh", "chargeRateW", "healthPercent"] {
        assert!(json.get(field).is_none(), "{field}");
    }
}

#[test]
fn a_measured_zero_cycle_count_and_zero_rate_are_kept() {
    let dir = tree(&[
        ("BAT0/type", "Battery"),
        ("BAT0/status", "Full"),
        ("BAT0/cycle_count", "0"),
        ("BAT0/power_now", "0"),
    ]);
    let battery = &read(dir.path()).devices[0];
    assert_eq!(battery.cycle_count, Some(0));
    assert_eq!(battery.charge_rate_w, Some(0.0));
}

#[test]
fn a_current_and_voltage_pair_replaces_a_missing_power_reading() {
    let dir = tree(&[
        ("BAT0/type", "Battery"),
        ("BAT0/status", "Discharging"),
        ("BAT0/current_now", "-1500000"),
        ("BAT0/voltage_now", "12000000"),
    ]);
    assert_eq!(read(dir.path()).devices[0].charge_rate_w, Some(-18.0));
}

#[test]
fn a_machine_without_a_battery_reports_unsupported_and_keeps_the_mains_state() {
    let dir = tree(&[("ACAD/type", "Mains"), ("ACAD/online", "1")]);
    let reading = read(dir.path());
    assert!(reading.devices.is_empty());
    assert_eq!(reading.state.status, SourceStatus::Unsupported);
    assert_eq!(reading.mains_online, Some(true));
}

#[test]
fn a_missing_class_directory_is_unsupported() {
    let dir = tempfile::tempdir().unwrap();
    let reading = read(&dir.path().join("absent"));
    assert_eq!(reading.state.status, SourceStatus::Unsupported);
    assert!(reading.devices.is_empty());
}

#[test]
fn an_empty_battery_bay_is_not_a_device() {
    let dir = tree(&[("BAT1/type", "Battery"), ("BAT1/present", "0")]);
    assert!(read(dir.path()).devices.is_empty());
}

#[test]
fn a_kernel_ups_is_a_ups_device() {
    let dir = tree(&[
        ("ups0/type", "UPS"),
        ("ups0/status", "Discharging"),
        ("ups0/capacity", "88"),
    ]);
    let device = &read(dir.path()).devices[0];
    assert_eq!(device.kind, DeviceKind::Ups);
    assert_eq!(device.source, DeviceSource::Sysfs);
}

#[test]
fn out_of_range_values_are_dropped() {
    let dir = tree(&[
        ("BAT0/type", "Battery"),
        ("BAT0/status", "Charging"),
        ("BAT0/capacity", "180"),
        ("BAT0/cycle_count", "-1"),
    ]);
    let battery = &read(dir.path()).devices[0];
    assert_eq!(battery.percent, None);
    assert_eq!(battery.cycle_count, None);
}

#[cfg(unix)]
mod permissions {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn running_as_root() -> bool {
        unsafe { libc::geteuid() == 0 }
    }

    #[test]
    fn a_refused_attribute_marks_the_device_as_partially_readable() {
        if running_as_root() {
            return;
        }
        let dir = tree(&[
            ("BAT0/type", "Battery"),
            ("BAT0/status", "Discharging"),
            ("BAT0/capacity", "40"),
            ("BAT0/cycle_count", "7"),
        ]);
        let hidden = dir.path().join("BAT0/cycle_count");
        fs::set_permissions(&hidden, fs::Permissions::from_mode(0o000)).unwrap();
        let battery = &read(dir.path()).devices[0];
        assert_eq!(battery.status, SourceStatus::Ok);
        assert!(battery.reason.as_deref().unwrap().contains("not readable"));
        assert_eq!(battery.cycle_count, None);
        assert_eq!(battery.percent, Some(40.0));
    }

    #[test]
    fn a_device_without_any_readable_attribute_is_denied() {
        if running_as_root() {
            return;
        }
        let dir = tree(&[
            ("BAT0/type", "Battery"),
            ("BAT0/status", "Discharging"),
            ("BAT0/capacity", "40"),
        ]);
        for name in ["status", "capacity"] {
            let hidden = dir.path().join("BAT0").join(name);
            fs::set_permissions(&hidden, fs::Permissions::from_mode(0o000)).unwrap();
        }
        let reading = read(dir.path());
        assert_eq!(reading.devices[0].status, SourceStatus::Denied);
        assert_eq!(reading.state.status, SourceStatus::Denied);
    }
}
