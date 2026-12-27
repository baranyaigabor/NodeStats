use super::*;
use serde_json::json;

fn read(report: Value) -> Described {
    assemble(
        &PlatformFacts::default(),
        &SmartRead::Report(Box::new(report)),
    )
}

fn nvme() -> Value {
    json!({
        "device": {"protocol": "NVMe"},
        "model_name": "Example NVMe 1TB",
        "serial_number": "EXAMPLE-SERIAL-1",
        "firmware_version": "EX10",
        "user_capacity": {"bytes": 1_000_204_886_016_u64},
        "smart_status": {"passed": true},
        "temperature": {"current": 41},
        "power_on_time": {"hours": 120},
        "power_cycle_count": 33,
        "nvme_power_states": [
            {"non_operational_state": false, "max_power": {"value": 650, "units_per_watt": 100}},
            {"non_operational_state": false, "max_power": {"value": 410, "units_per_watt": 100}},
            {"non_operational_state": true, "max_power": {"value": 9000, "units_per_watt": 100}},
        ],
        "nvme_smart_health_information_log": {
            "percentage_used": 3,
            "data_units_read": 2,
            "data_units_written": 3,
            "unsafe_shutdowns": 4,
            "media_errors": 0,
        },
    })
}

fn sata() -> Value {
    json!({
        "device": {"protocol": "ATA"},
        "model_name": "Example SATA SSD",
        "firmware_version": "S1",
        "rotation_rate": 0,
        "logical_block_size": 512,
        "interface_speed": {"current": {"string": "6.0 Gb/s"}},
        "smart_status": {"passed": true},
        "ata_smart_attributes": {"table": [
            {"id": 5, "name": "Reallocated_Sector_Ct", "raw": {"value": 0, "string": "0"}},
            {"id": 197, "name": "Current_Pending_Sector", "raw": {"value": 2, "string": "2"}},
            {"id": 241, "name": "Total_LBAs_Written", "raw": {"value": 1000, "string": "1000"}},
            {"id": 242, "name": "Total_LBAs_Read", "raw": {"value": 3000, "string": "3000"}},
        ]},
        "ata_device_statistics": {"pages": [{"table": [
            {"name": "Logical Sectors Written", "value": 2048},
            {"name": "Logical Sectors Read", "value": 4096},
            {"name": "Percentage Used Endurance Indicator", "value": 12},
        ]}]},
    })
}

#[test]
fn an_nvme_drive_reports_health_lifetime_and_rated_power_without_its_serial() {
    let described = read(nvme());
    let drive = &described.drive;
    assert_eq!(drive.model.as_deref(), Some("Example NVMe 1TB"));
    assert_eq!(drive.capacity_bytes, Some(1_000_204_886_016));
    assert_eq!(drive.health_percent, Some(97.0));
    assert_eq!(drive.smart, Some(SmartVerdict::Passed));
    assert_eq!(drive.kind, Some(DriveKind::Ssd));
    assert_eq!(drive.lifetime_read_bytes, Some(1_024_000));
    assert_eq!(drive.lifetime_written_bytes, Some(1_536_000));
    assert_eq!(drive.power_on_hours, Some(120));
    assert_eq!(drive.power_cycles, Some(33));
    assert_eq!(drive.unsafe_shutdowns, Some(4));
    assert_eq!(drive.media_errors, Some(0));
    assert_eq!(drive.connection.bus, Some(Bus::Nvme));
    assert_eq!(drive.missing["reallocatedSectors"], Reason::NotApplicable);
    assert_eq!(drive.missing["ratedEnduranceBytes"], Reason::NotReported);
    assert_eq!(described.temperature, Ok(41.0));
    assert_eq!(described.nvme_max_watts, Ok(6.5));
    let text = serde_json::to_string(drive).unwrap();
    assert!(!text.contains("EXAMPLE-SERIAL"), "{text}");
}

#[test]
fn a_worn_out_drive_has_no_negative_health_and_a_zero_power_rating_is_unknown() {
    let mut report = nvme();
    report["nvme_smart_health_information_log"]["percentage_used"] = json!(150);
    report["nvme_power_states"] = json!([{"max_power": {"value": 0, "units_per_watt": 100}}]);
    let described = read(report);
    assert_eq!(described.drive.health_percent, Some(0.0));
    assert_eq!(described.nvme_max_watts, Err(Reason::NotReported));
}

#[test]
fn a_sata_ssd_takes_lifetime_figures_from_the_device_statistics() {
    let described = read(sata());
    let drive = &described.drive;
    assert_eq!(drive.health_percent, Some(88.0));
    assert_eq!(drive.lifetime_written_bytes, Some(2048 * 512));
    assert_eq!(drive.lifetime_read_bytes, Some(4096 * 512));
    assert_eq!(drive.reallocated_sectors, Some(0));
    assert_eq!(drive.pending_sectors, Some(2));
    assert_eq!(drive.missing["uncorrectableSectors"], Reason::NotReported);
    assert_eq!(drive.missing["unsafeShutdowns"], Reason::NotReported);
    assert_eq!(drive.connection.bus, Some(Bus::Sata));
    assert_eq!(drive.connection.sata_speed.as_deref(), Some("6.0 Gb/s"));
    assert_eq!(described.nvme_max_watts, Err(Reason::NotApplicable));
}

#[test]
fn a_lifetime_attribute_is_taken_only_when_its_name_states_the_unit() {
    let mut report = sata();
    report["ata_device_statistics"] = json!(null);
    let drive = read(report.clone()).drive;
    assert_eq!(drive.lifetime_written_bytes, None);
    assert_eq!(drive.missing["lifetimeWrittenBytes"], Reason::UnitUncertain);

    for (label, unit) in [
        ("Lifetime_Writes_GiB", 1_u64 << 30),
        ("Host_Writes_32MiB", 32 << 20),
        ("Host_Writes_MiB", 1 << 20),
    ] {
        report["ata_smart_attributes"]["table"][2]["name"] = json!(label);
        assert_eq!(
            read(report.clone()).drive.lifetime_written_bytes,
            Some(1000 * unit),
            "{label}"
        );
    }
    report["ata_smart_attributes"]["table"][2]["name"] = json!("Total_Writes_GB");
    assert_eq!(read(report).drive.lifetime_written_bytes, None);
}

#[test]
fn a_hard_drive_has_no_health_percent_but_keeps_its_sector_counters() {
    let mut report = sata();
    report["rotation_rate"] = json!(7200);
    let drive = read(report).drive;
    assert_eq!(drive.kind, Some(DriveKind::Hdd));
    assert_eq!(drive.health_percent, None);
    assert_eq!(drive.missing["healthPercent"], Reason::NotApplicable);
    assert_eq!(drive.pending_sectors, Some(2));
}

#[test]
fn a_drive_without_smart_keeps_the_platform_facts_and_says_why_the_rest_is_missing() {
    let platform = PlatformFacts {
        model: Some("Example Enclosure".to_owned()),
        capacity_bytes: Some(2_000_000_000_000),
        bus: Some(Bus::Usb),
        link_bits_per_second: Some(10_000_000_000),
        usb_requested_milliamps: Some(896),
        solid_state: Some(true),
        ..PlatformFacts::default()
    };
    let described = assemble(
        &platform,
        &SmartRead::Unavailable(Reason::EnclosureHidesSmart),
    );
    let drive = &described.drive;
    assert_eq!(drive.model.as_deref(), Some("Example Enclosure"));
    assert_eq!(drive.capacity_bytes, Some(2_000_000_000_000));
    assert_eq!(
        drive.connection.usb_generation.as_deref(),
        Some("USB 3.2 Gen 2")
    );
    assert_eq!(drive.health_percent, None);
    for field in [
        "healthPercent",
        "smart",
        "lifetimeWrittenBytes",
        "powerOnHours",
    ] {
        assert_eq!(drive.missing[field], Reason::EnclosureHidesSmart, "{field}");
    }
    assert_eq!(described.temperature, Err(Reason::EnclosureHidesSmart));
    assert_eq!(described.usb_requested_milliamps, Ok(896));
}

#[test]
fn a_volume_without_one_drive_knows_nothing_and_says_so_everywhere() {
    let described = unknown(Reason::SeveralDrives);
    assert_eq!(described.drive.model, None);
    assert!(
        described
            .drive
            .missing
            .values()
            .all(|reason| *reason == Reason::SeveralDrives)
    );
    assert_eq!(described.drive.missing.len(), 16);
    assert_eq!(described.temperature, Err(Reason::SeveralDrives));
    assert_eq!(
        described.usb_requested_milliamps,
        Err(Reason::SeveralDrives)
    );
}
