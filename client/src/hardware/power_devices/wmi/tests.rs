use super::*;
use crate::hardware::SourceStatus;

const DISCHARGING_LAPTOP: &str = r#"[{"instance":"ACPI\\PNP0C0A\\1_0","manufacturer":"SMP","model":"L19M4PF4","chemistry":"LiP","designMwh":57000,"fullMwh":51300,"cycleCount":212,"remainingMwh":25650,"voltageMv":11800,"chargeRateMw":0,"dischargeRateMw":12825,"charging":false,"discharging":true,"powerOnline":false}]"#;

const TWO_BATTERIES: &str = r#"[
{"instance":"ACPI\\PNP0C0A\\2_0","manufacturer":null,"model":null,"chemistry":null,"designMwh":23000,"fullMwh":22000,"cycleCount":null,"remainingMwh":22000,"voltageMv":12100,"chargeRateMw":0,"dischargeRateMw":0,"charging":false,"discharging":false,"powerOnline":true},
{"instance":"ACPI\\PNP0C0A\\1_0","manufacturer":"SMP","model":"L19M4PF4","chemistry":"LiP","designMwh":57000,"fullMwh":51300,"cycleCount":212,"remainingMwh":30780,"voltageMv":12100,"chargeRateMw":30780,"dischargeRateMw":0,"charging":true,"discharging":false,"powerOnline":true}
]"#;

#[test]
fn a_discharging_battery_has_a_negative_rate_and_derived_times() {
    let reading = parse(DISCHARGING_LAPTOP.as_bytes());
    assert_eq!(reading.state.status, SourceStatus::Ok);
    assert_eq!(reading.mains_online, Some(false));
    let [battery] = reading.devices.as_slice() else {
        panic!("one battery expected");
    };
    assert_eq!(battery.id, "wmi:ACPI_PNP0C0A_1_0");
    assert_eq!(battery.state, Some(ChargeState::Discharging));
    assert_eq!(battery.percent, Some(50.0));
    assert_eq!(battery.cycle_count, Some(212));
    assert_eq!(battery.design_wh, Some(57.0));
    assert_eq!(battery.full_charge_wh, Some(51.3));
    assert_eq!(battery.current_wh, Some(25.65));
    assert_eq!(battery.health_percent, Some(90.0));
    assert_eq!(battery.charge_rate_w, Some(-12.825));
    assert_eq!(battery.voltage_v, Some(11.8));
    assert_eq!(battery.time_to_empty_minutes, Some(120));
    assert_eq!(battery.capacity_basis, Some(CapacityBasis::Reported));
    assert_eq!(battery.manufacturer.as_deref(), Some("SMP"));
}

#[test]
fn several_batteries_keep_their_own_state_and_missing_fields_stay_absent() {
    let reading = parse(TWO_BATTERIES.as_bytes());
    let ids: Vec<_> = reading.devices.iter().map(|d| d.id.as_str()).collect();
    assert_eq!(ids, ["wmi:ACPI_PNP0C0A_1_0", "wmi:ACPI_PNP0C0A_2_0"]);
    assert_eq!(reading.mains_online, Some(true));
    let charging = &reading.devices[0];
    assert_eq!(charging.state, Some(ChargeState::Charging));
    assert_eq!(charging.charge_rate_w, Some(30.78));
    assert_eq!(charging.time_to_full_minutes, Some(40));
    let idle = &reading.devices[1];
    assert_eq!(idle.state, Some(ChargeState::Full));
    assert_eq!(idle.cycle_count, None);
    assert_eq!(idle.charge_rate_w, None);
    assert_eq!(idle.manufacturer, None);
}

#[test]
fn the_unknown_sentinel_of_wmi_is_not_a_measurement() {
    let json = r#"[{"instance":"B","designMwh":4294967295,"fullMwh":50000,"cycleCount":4294967295,"remainingMwh":25000,"voltageMv":4294967295,"chargeRateMw":0,"dischargeRateMw":4294967295,"charging":false,"discharging":true,"powerOnline":false}]"#;
    let battery = &parse(json.as_bytes()).devices[0];
    assert_eq!(battery.design_wh, None);
    assert_eq!(battery.cycle_count, None);
    assert_eq!(battery.voltage_v, None);
    assert_eq!(battery.charge_rate_w, None);
    assert_eq!(battery.time_to_empty_minutes, None);
    assert_eq!(battery.health_percent, None);
}

#[test]
fn an_empty_array_is_a_machine_without_a_battery() {
    let reading = parse(b"[]");
    assert!(reading.devices.is_empty());
    assert_eq!(reading.state.status, SourceStatus::Unsupported);
}

#[test]
fn unexpected_output_is_an_unknown_source_and_never_a_panic() {
    for garbage in [&b""[..], b"not json", b"{\"instance\":1}", b"[1,2]"] {
        let reading = parse(garbage);
        assert!(reading.devices.is_empty());
        assert_eq!(reading.state.status, SourceStatus::Unknown);
    }
}

#[test]
fn the_number_of_batteries_is_bounded() {
    let rows: Vec<String> = (0..20)
        .map(|index| {
            format!(r#"{{"instance":"B{index:02}","charging":false,"discharging":false}}"#)
        })
        .collect();
    let json = format!("[{}]", rows.join(","));
    assert_eq!(parse(json.as_bytes()).devices.len(), MAX_BATTERIES);
}
