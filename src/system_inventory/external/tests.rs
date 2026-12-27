use super::*;
use crate::smart::links::{Attached, Collector, Outcome};
#[cfg(unix)]
use std::{fs, path::Path};

/// The identity and volume rules do not depend on the SMART board, so these tests read the board as off. The SMART
/// states have their own tests in `smart/links.rs`.
fn assemble(scan: Scan, links: &[Link]) -> Vec<ExternalDrive> {
    super::assemble(scan, links, &Board::default())
}

fn usb_drive(serial: &str, device: &str, size: u64) -> Record {
    Record {
        device: Some(Drive::Named(device.to_owned())),
        protocol: Some(Protocol::Usb),
        model: Some("EXAMPLE-SSD-512".to_owned()),
        enclosure_serial: Some(serial.to_owned()),
        size_bytes: Some(size),
        solid_state: Some(true),
        link_speed_bps: Some(10_000_000_000),
        usb_vendor_id: Some(0x0bda),
        usb_product_id: Some(0x9210),
        ..Record::default()
    }
}

fn link(mount: &str, device: &str) -> Link {
    Link {
        prefix: format!("storage.{}", crate::metrics::id(mount)),
        label: mount.to_owned(),
        drive: Drive::Named(device.to_owned()),
    }
}

fn mount(point: &str, file_system: &str, read_only: bool) -> Mount {
    Mount {
        point: point.to_owned(),
        file_system: Some(file_system.to_owned()),
        read_only: Some(read_only),
        encrypted: None,
    }
}

#[test]
fn only_buses_that_are_outside_the_machine_are_external() {
    assert_eq!(
        protocol_from_bus("USB", Some("External")),
        Some(Protocol::Usb)
    );
    assert_eq!(
        protocol_from_bus("Thunderbolt", None),
        Some(Protocol::Thunderbolt)
    );
    assert_eq!(
        protocol_from_bus("Secure Digital", Some("Internal")),
        Some(Protocol::Sd)
    );
    assert_eq!(
        protocol_from_bus("PCI-Express", Some("External")),
        Some(Protocol::Other)
    );
    assert_eq!(protocol_from_bus("Apple Fabric", Some("Internal")), None);
    assert_eq!(protocol_from_bus("PCI-Express", Some("Internal")), None);
    assert_eq!(protocol_from_bus("Virtual Interface", Some("File")), None);
    assert_eq!(protocol_from_bus("USB", Some("File")), None);
}

#[test]
fn a_drive_keeps_its_identity_when_it_comes_back_on_another_device_name() {
    let first = assemble(
        Scan {
            mounts: vec![mount("/Volumes/Archive", "apfs", false)],
            records: vec![usb_drive("000000000001", "disk7", 512_000_000_000)],
        },
        &[link("/Volumes/Archive", "disk7")],
    );
    let replugged = assemble(
        Scan {
            mounts: vec![mount("/Volumes/Archive", "apfs", false)],
            records: vec![usb_drive("000000000001", "disk9", 512_000_000_000)],
        },
        &[link("/Volumes/Archive", "disk9")],
    );
    assert!(first[0].id.is_some());
    assert_eq!(first[0].id, replugged[0].id);
}

#[test]
fn a_placeholder_serial_does_not_make_two_drives_one() {
    let different_models = assemble(
        Scan {
            mounts: Vec::new(),
            records: vec![
                usb_drive("000000000001", "disk5", 480_000_000_000),
                Record {
                    model: Some("EXAMPLE-SSD-480".to_owned()),
                    ..usb_drive("000000000001", "disk6", 512_000_000_000)
                },
            ],
        },
        &[],
    );
    assert_eq!(different_models.len(), 2);
    assert_ne!(different_models[0].id, different_models[1].id);
}

#[test]
fn two_identical_enclosures_both_stay_listed_with_different_ids() {
    let drives = assemble(
        Scan {
            mounts: vec![
                mount("/Volumes/A", "exfat", false),
                mount("/Volumes/B", "exfat", false),
            ],
            records: vec![
                usb_drive("000000000001", "disk5", 512_000_000_000),
                usb_drive("000000000001", "disk6", 512_000_000_000),
            ],
        },
        &[link("/Volumes/A", "disk5"), link("/Volumes/B", "disk6")],
    );
    assert_eq!(drives.len(), 2);
    let ids: Vec<&String> = drives
        .iter()
        .filter_map(|drive| drive.id.as_ref())
        .collect();
    assert_eq!(ids.len(), 2);
    assert_ne!(ids[0], ids[1]);
    assert_eq!(
        drives[0].volumes[0].mount_point.as_deref(),
        Some("/Volumes/A")
    );
    assert_eq!(
        drives[1].volumes[0].mount_point.as_deref(),
        Some("/Volumes/B")
    );
}

#[test]
fn a_drive_without_any_serial_is_listed_without_an_identity() {
    let drives = assemble(
        Scan {
            mounts: Vec::new(),
            records: vec![Record {
                enclosure_serial: None,
                drive_serial: None,
                ..usb_drive("", "disk8", 1_000)
            }],
        },
        &[],
    );
    assert_eq!(drives.len(), 1);
    assert_eq!(drives[0].id, None);
    assert_eq!(drives[0].protocol, Some(Protocol::Usb));
}

#[test]
fn no_raw_serial_leaves_the_machine_and_the_volumes_join_their_drive() {
    let mounts = vec![
        mount("/Volumes/Archive", "apfs", false),
        mount("/Volumes/Backup 2", "apfs", true),
        mount("/mnt/share", "smbfs", false),
    ];
    let links = vec![
        link("/Volumes/Archive", "disk7"),
        link("/Volumes/Backup 2", "disk5"),
    ];
    let drives = assemble(
        Scan {
            mounts,
            records: vec![usb_drive("SECRET-SERIAL-0001", "disk7", 512_000_000_000)],
        },
        &links,
    );
    let text = serde_json::to_string(&drives).unwrap();
    assert!(!text.contains("SECRET-SERIAL-0001"));
    assert!(!text.contains("disk7"));
    let volume = &drives[0].volumes[0];
    assert_eq!(volume.key, crate::metrics::id("/Volumes/Archive"));
    assert_eq!(volume.file_system.as_deref(), Some("apfs"));
    assert_eq!(volume.read_only, Some(false));
    assert_eq!(
        drives[0].volumes.len(),
        1,
        "the volume of another drive is not attached"
    );
    assert_eq!(drives[0].usb_vendor_id.as_deref(), Some("0bda"));
    assert_eq!(drives[0].usb_product_id.as_deref(), Some("9210"));
}

#[test]
fn a_drive_with_no_volume_or_a_removed_one_reads_without_one() {
    let drives = assemble(
        Scan {
            mounts: Vec::new(),
            records: vec![usb_drive("000000000001", "disk5", 480_000_000_000)],
        },
        &[link("/Volumes/Backup 2", "disk5")],
    );
    assert!(drives[0].volumes.is_empty());
    let json = serde_json::to_value(&drives[0]).unwrap();
    assert!(
        json.get("volumes").is_none(),
        "an empty volume list is left out"
    );
}

#[test]
fn the_list_is_bounded_and_keeps_a_fixed_order() {
    let records: Vec<Record> = (0..MAX_EXTERNAL_DRIVES + 5)
        .map(|index| {
            usb_drive(
                &format!("S{index:04}"),
                &format!("disk{index}"),
                1_000 + index as u64,
            )
        })
        .collect();
    let forward = assemble(
        Scan {
            mounts: Vec::new(),
            records: records.clone(),
        },
        &[],
    );
    let mut reversed_records = records;
    reversed_records.reverse();
    let backward = assemble(
        Scan {
            mounts: Vec::new(),
            records: reversed_records,
        },
        &[],
    );
    assert_eq!(forward.len(), MAX_EXTERNAL_DRIVES);
    assert_eq!(forward, backward);
}

#[test]
fn a_platform_that_cannot_be_asked_reads_as_unreadable() {
    let mut reader = Reader::default();
    let reading = reader.read_with(Instant::now(), || None, &Board::default());
    assert!(!reading.readable);
    assert!(reading.drives.is_empty());
}

#[test]
fn a_readable_platform_with_no_external_drive_reads_an_empty_list() {
    let mut reader = Reader::default();
    let reading = reader.read_with(Instant::now(), || Some(Scan::default()), &Board::default());
    assert!(reading.readable);
    assert!(reading.drives.is_empty());
}

#[cfg(unix)]
fn write(root: &Path, relative: &str, text: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

#[cfg(unix)]
fn link_block(root: &Path, name: &str, target: &str) {
    let path = root.join("sys/block").join(name);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(target, path).unwrap();
}

#[cfg(unix)]
#[test]
fn a_usb_disk_names_its_ids_and_bus_address_and_an_internal_disk_names_none() {
    let root = tempfile::tempdir().unwrap();
    let usb = "sys/devices/usb1/1-2";
    write(root.path(), &format!("{usb}/idVendor"), "0bda\n");
    write(root.path(), &format!("{usb}/idProduct"), "9210\n");
    write(root.path(), &format!("{usb}/busnum"), "1\n");
    write(root.path(), &format!("{usb}/devnum"), "4\n");
    let block = "sys/devices/usb1/1-2/1-2:1.0/host0/target0:0:0/0:0:0:0/block/sdb";
    write(root.path(), &format!("{block}/size"), "1000215216\n");
    link_block(
        root.path(),
        "sdb",
        "../devices/usb1/1-2/1-2:1.0/host0/target0:0:0/0:0:0:0/block/sdb",
    );
    let internal = "sys/devices/pci0000:00/nvme0/nvme0n1";
    write(root.path(), &format!("{internal}/size"), "1000215216\n");
    link_block(
        root.path(),
        "nvme0n1",
        "../devices/pci0000:00/nvme0/nvme0n1",
    );
    assert_eq!(
        linux::usb_identity(root.path(), "sdb"),
        Some(UsbDevice {
            vendor: 0x0bda,
            product: 0x9210,
            address: "1:4".to_owned(),
        })
    );
    assert_eq!(linux::usb_identity(root.path(), "nvme0n1"), None);
    assert_eq!(linux::usb_identity(root.path(), "missing"), None);
}

#[cfg(unix)]
#[test]
fn linux_usb_drive_is_read_from_sysfs_and_the_internal_disk_is_left_out() {
    let root = tempfile::tempdir().unwrap();
    let usb = "sys/devices/usb1/1-2";
    write(root.path(), &format!("{usb}/idVendor"), "0bda\n");
    write(root.path(), &format!("{usb}/idProduct"), "9210\n");
    write(root.path(), &format!("{usb}/manufacturer"), "Ugreen\n");
    write(
        root.path(),
        &format!("{usb}/product"),
        "Ugreen Storage Device\n",
    );
    write(root.path(), &format!("{usb}/serial"), "000000000001\n");
    write(root.path(), &format!("{usb}/speed"), "480\n");
    let block = "sys/devices/usb1/1-2/1-2:1.0/host0/target0:0:0/0:0:0:0/block/sdb";
    write(root.path(), &format!("{block}/size"), "1000215216\n");
    write(root.path(), &format!("{block}/removable"), "0\n");
    write(root.path(), &format!("{block}/queue/rotational"), "0\n");
    write(
        root.path(),
        &format!("{block}/queue/logical_block_size"),
        "512\n",
    );
    write(
        root.path(),
        &format!("{block}/queue/physical_block_size"),
        "4096\n",
    );
    write(
        root.path(),
        &format!("{block}/device/model"),
        "Samsung SSD\n",
    );
    write(root.path(), &format!("{block}/device/rev"), "1.00\n");
    link_block(
        root.path(),
        "sdb",
        "../devices/usb1/1-2/1-2:1.0/host0/target0:0:0/0:0:0:0/block/sdb",
    );
    let internal = "sys/devices/pci0000:00/nvme0/nvme0n1";
    write(root.path(), &format!("{internal}/size"), "1000215216\n");
    write(root.path(), &format!("{internal}/removable"), "0\n");
    link_block(
        root.path(),
        "nvme0n1",
        "../devices/pci0000:00/nvme0/nvme0n1",
    );
    write(
        root.path(),
        "proc/self/mountinfo",
        "36 35 98:0 / / rw,relatime - ext4 /dev/root rw\n\
         40 36 8:17 / /media/ext\\040drive ro,nosuid - vfat /dev/sdb1 ro\n",
    );

    let scan = linux::scan(root.path()).unwrap();
    assert_eq!(
        scan.records.len(),
        1,
        "the internal NVMe disk is not external"
    );
    let record = &scan.records[0];
    assert_eq!(record.device, Some(Drive::Named("sdb".to_owned())));
    assert_eq!(record.protocol, Some(Protocol::Usb));
    assert_eq!(record.model.as_deref(), Some("Samsung SSD"));
    assert_eq!(record.enclosure_serial.as_deref(), Some("000000000001"));
    assert_eq!(record.size_bytes, Some(1_000_215_216 * 512));
    assert_eq!(record.solid_state, Some(true));
    assert_eq!(record.logical_sector_bytes, Some(512));
    assert_eq!(record.physical_sector_bytes, Some(4096));
    assert_eq!(record.link_speed_bps, Some(480_000_000));
    assert_eq!(record.usb_vendor_id, Some(0x0bda));
    assert_eq!(record.usb_product_id, Some(0x9210));
    assert_eq!(record.firmware.as_deref(), Some("1.00"));

    let mounts = &scan.mounts;
    assert_eq!(mounts[1].point, "/media/ext drive");
    assert_eq!(mounts[1].file_system.as_deref(), Some("vfat"));
    assert_eq!(mounts[1].read_only, Some(true));
    let links = [Link {
        prefix: format!("storage.{}", crate::metrics::id("/media/ext drive")),
        label: "/media/ext drive".to_owned(),
        drive: Drive::Named("sdb".to_owned()),
    }];
    let drives = assemble(scan, &links);
    assert_eq!(drives[0].protocol, Some(Protocol::Usb));
    assert_eq!(drives[0].volumes[0].read_only, Some(true));
    assert_eq!(drives[0].volumes[0].encrypted, None);
}

#[test]
fn windows_disks_keep_usb_and_external_media_and_name_their_disk_number() {
    let output = r#"[
        {"Index":1,"Model":"EXAMPLE-SSD-480","SerialNumber":"0123_ABCD.","Size":"480000000000","InterfaceType":"USB","MediaType":"External hard disk media","FirmwareRevision":"1.00","BytesPerSector":512},
        {"Index":0,"Model":"INTERNAL","SerialNumber":"SERIAL0","Size":500000000000,"InterfaceType":"SCSI","MediaType":"Fixed hard disk media","FirmwareRevision":"2","BytesPerSector":512}
    ]"#;
    let records = windows::parse(output).unwrap();
    assert_eq!(records.len(), 1);
    let record = &records[0];
    assert_eq!(record.device, Some(Drive::Number(1)));
    assert_eq!(record.protocol, Some(Protocol::Usb));
    assert_eq!(record.drive_serial.as_deref(), Some("0123_ABCD"));
    assert_eq!(record.size_bytes, Some(480_000_000_000));
    assert_eq!(record.logical_sector_bytes, Some(512));
    assert_eq!(
        record.link_speed_bps, None,
        "the query states no link speed"
    );
    assert_eq!(record.solid_state, None, "the query states no SSD flag");
    assert!(windows::parse("not json").is_none());
    let one = r#"{"Index":2,"Model":"SD","SerialNumber":null,"Size":32000000000,"InterfaceType":"USB","MediaType":"Removable media"}"#;
    assert_eq!(windows::parse(one).unwrap()[0].drive_serial, None);
}

/// Reads the drives of the machine it runs on and prints what the agent would send. Run by hand with
/// `cargo test -- --ignored --nocapture the_real_external_drives_are_printed`.
#[test]
#[ignore = "reads the hardware of the machine that runs it"]
fn the_real_external_drives_are_printed() {
    let reading = Reader::default().read(Instant::now());
    eprintln!(
        "EXTERNAL_DRIVES_JSON {}",
        serde_json::to_string_pretty(&reading.drives).unwrap()
    );
    assert!(reading.readable || cfg!(not(any(target_os = "macos", target_os = "linux", windows))));
}

#[test]
fn the_real_machine_can_be_read_without_error() {
    let reading = Reader::default().read(Instant::now());
    assert!(reading.readable || cfg!(not(any(target_os = "macos", target_os = "linux", windows))));
    for drive in &reading.drives {
        assert!(drive.volumes.len() <= MAX_VOLUMES);
        assert!(drive.id.as_ref().is_none_or(|id| id.len() == 24));
    }
}

#[test]
fn a_costly_scan_is_repeated_only_after_the_spacing() {
    let scans = std::cell::Cell::new(0);
    let scan = || {
        scans.set(scans.get() + 1);
        Some(Scan::default())
    };
    let spacing = std::time::Duration::from_secs(60);
    let start = Instant::now();
    let mut reader = Reader::default();
    reader.read_spaced(start, spacing, scan, &Board::default());
    reader.read_spaced(start + spacing / 2, spacing, scan, &Board::default());
    assert_eq!(scans.get(), 1);
    reader.read_spaced(start + spacing, spacing, scan, &Board::default());
    assert_eq!(scans.get(), 2);
}

#[test]
fn each_identical_drive_gets_the_smart_state_of_its_own_device() {
    let board = Board {
        collector: Collector::Listed,
        devices: vec![
            Attached {
                drive: Some(Drive::Named("sdb".to_owned())),
                outcome: Outcome::Readable,
            },
            Attached {
                drive: Some(Drive::Named("sdc".to_owned())),
                outcome: Outcome::Unsupported,
            },
        ],
    };
    let drives = super::assemble(
        Scan {
            mounts: vec![
                mount("/Volumes/A", "exfat", false),
                mount("/Volumes/B", "exfat", false),
            ],
            records: vec![
                usb_drive("EXAMPLE-ENCLOSURE-1", "sdb", 512_000_000_000),
                usb_drive("EXAMPLE-ENCLOSURE-1", "sdc", 512_000_000_000),
            ],
        },
        &[link("/Volumes/A", "sdb"), link("/Volumes/B", "sdc")],
        &board,
    );
    let state_of_volume = |point: &str| {
        drives
            .iter()
            .find(|drive| drive.volumes[0].mount_point.as_deref() == Some(point))
            .and_then(|drive| drive.smart)
    };
    assert_eq!(state_of_volume("/Volumes/A"), Some(State::Readable));
    // On macOS a USB drive is told the platform reason, never smartctl's; elsewhere the connection gives no data.
    let second = if cfg!(target_os = "macos") {
        State::Unavailable {
            reason: smart::links::Reason::MacosUsb,
        }
    } else {
        State::Unavailable {
            reason: smart::links::Reason::Unsupported,
        }
    };
    assert_eq!(state_of_volume("/Volumes/B"), Some(second));
}

#[test]
fn a_switched_off_collector_marks_every_external_drive_disabled_and_the_wire_has_the_code() {
    let drives = super::assemble(
        Scan {
            mounts: vec![mount("/Volumes/A", "exfat", false)],
            records: vec![usb_drive("EXAMPLE-ENCLOSURE-1", "sdb", 512_000_000_000)],
        },
        &[link("/Volumes/A", "sdb")],
        &Board::default(),
    );
    assert_eq!(
        drives[0].smart,
        Some(State::Unavailable {
            reason: smart::links::Reason::Disabled
        })
    );
    let wire = serde_json::to_value(&drives[0]).unwrap();
    assert_eq!(
        wire["smart"],
        serde_json::json!({"status": "unavailable", "reason": "disabled"})
    );
    assert!(!wire.to_string().contains("EXAMPLE-ENCLOSURE-1"));
}
