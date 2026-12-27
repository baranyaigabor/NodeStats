use super::*;

#[test]
fn a_drive_is_opened_by_its_own_device_name() {
    assert_eq!(
        device_path(&Drive::Named("disk4".to_owned())).as_deref(),
        Some("/dev/disk4")
    );
    assert_eq!(device_path(&Drive::Number(2)).as_deref(), Some("/dev/pd2"));
    assert_eq!(device_path(&Drive::Several), None);
}

#[test]
fn a_directory_that_is_no_mount_point_is_matched_to_no_drive() {
    let directory = tempfile::tempdir().unwrap();
    assert_eq!(drive_behind(directory.path()), Err(Reason::UnmappedVolume));
}

#[test]
fn an_enclosure_is_named_from_what_it_states() {
    let text = |value: &str| Some(value.to_owned());
    assert_eq!(
        enclosure_name(text("Example "), text("Enclosure")).as_deref(),
        Some("Example Enclosure")
    );
    assert_eq!(enclosure_name(None, text("  ")), None);
}

#[cfg(unix)]
mod with_a_fake_smartctl {
    use super::*;
    use std::{fs, os::unix::fs::PermissionsExt, process::Command};

    /// A tool that answers `--attributes` with a temperature alone, as `smartctl` does, and `--xall` with no health.
    fn probe(directory: &Path) -> SystemProbe {
        let program = directory.join("smartctl");
        let script = "#!/bin/sh\ncase \"$1\" in\n\
            --attributes) printf '%s' '{\"temperature\":{\"current\":47}}';;\n\
            *) printf '%s' '{\"model_name\":\"Example\"}';;\n\
            esac\n";
        fs::write(&program, script).unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        // A process another test starts at the same moment can still hold the file open for writing.
        while Command::new(&program)
            .output()
            .is_err_and(|error| error.kind() == std::io::ErrorKind::ExecutableFileBusy)
        {
            std::thread::sleep(Duration::from_millis(5));
        }
        SystemProbe {
            smart: Some(SmartAccess {
                program,
                device: "/dev/example".to_owned(),
                kind: None,
            }),
        }
    }

    #[test]
    fn the_temperature_is_read_from_a_report_that_carries_no_health_verdict() {
        let directory = tempfile::tempdir().unwrap();
        let mut probe = probe(directory.path());
        assert_eq!(probe.temperature(), Some(47.0));
        let access = probe.smart.as_ref().unwrap();
        assert_eq!(read_details(access), Err(Reason::NotReported));
    }
}

#[cfg(unix)]
mod sysfs {
    use super::super::linux;
    use super::*;
    use std::{fs, os::unix::fs::symlink};

    fn write(root: &Path, path: &str, text: &str) {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn link(root: &Path, target: &str, path: &str) {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::create_dir_all(root.join(target)).unwrap();
        symlink(root.join(target), path).unwrap();
    }

    fn facts(root: &Path, name: &str) -> PlatformFacts {
        let mut facts = PlatformFacts::default();
        linux::add(root, &mut facts, name);
        facts
    }

    #[test]
    fn an_nvme_drive_reports_its_pcie_link() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let pci = "sys/devices/pci0000:00/0000:00:1d.0";
        write(root, "sys/class/block/nvme0n1/size", "2000409264\n");
        write(root, "sys/class/block/nvme0n1/queue/rotational", "0\n");
        link(
            root,
            &format!("{pci}/nvme/nvme0"),
            "sys/class/block/nvme0n1/device",
        );
        write(root, &format!("{pci}/nvme/nvme0/model"), "Example NVMe\n");
        write(root, &format!("{pci}/nvme/nvme0/firmware_rev"), "EX10\n");
        write(
            root,
            &format!("{pci}/current_link_speed"),
            "16.0 GT/s PCIe\n",
        );
        write(root, &format!("{pci}/current_link_width"), "4\n");
        let facts = facts(root, "nvme0n1");
        assert_eq!(facts.bus, Some(Bus::Nvme));
        assert_eq!(facts.capacity_bytes, Some(2_000_409_264 * 512));
        assert_eq!(facts.model.as_deref(), Some("Example NVMe"));
        assert_eq!(facts.firmware.as_deref(), Some("EX10"));
        assert_eq!(facts.solid_state, Some(true));
        assert_eq!(facts.pcie_gigatransfers_per_second, Some(16.0));
        assert_eq!(facts.pcie_lanes, Some(4));
    }

    #[test]
    fn a_usb_drive_reports_its_speed_and_the_current_it_asked_for() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let usb = "sys/devices/pci0000:00/usb4/4-1";
        link(
            root,
            &format!("{usb}/4-1:1.0/host6/target6/6:0:0:0"),
            "sys/class/block/sdb/device",
        );
        write(root, &format!("{usb}/idVendor"), "0bda\n");
        write(root, &format!("{usb}/speed"), "10000\n");
        write(root, &format!("{usb}/bMaxPower"), "896mA\n");
        let facts = facts(root, "sdb");
        assert_eq!(facts.bus, Some(Bus::Usb));
        assert_eq!(facts.link_bits_per_second, Some(10_000_000_000));
        assert_eq!(facts.usb_requested_milliamps, Some(896));
    }

    #[test]
    fn a_sata_drive_reports_the_negotiated_speed_of_its_port() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        link(
            root,
            "sys/devices/pci0000:00/ata3/host2/target2/2:0:0:0",
            "sys/class/block/sda/device",
        );
        write(root, "sys/class/ata_link/link3/sata_spd", "6.0 Gbps\n");
        let facts = facts(root, "sda");
        assert_eq!(facts.bus, Some(Bus::Sata));
        assert_eq!(facts.sata_speed.as_deref(), Some("6.0 Gbps"));
    }

    #[test]
    fn a_btrfs_over_several_drives_names_no_single_one() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        for device in ["sda2", "sdb1"] {
            write(
                root,
                &format!("sys/fs/btrfs/example-uuid/devices/{device}"),
                "",
            );
        }
        write(root, "sys/fs/btrfs/other-uuid/devices/nvme0n1p3", "");
        assert!(linux::spans_btrfs_drives(root, "sda"));
        assert!(linux::spans_btrfs_drives(root, "sdb"));
        assert!(!linux::spans_btrfs_drives(root, "nvme0n1"));
        assert!(!linux::spans_btrfs_drives(root, "sd"));
    }

    #[test]
    fn the_machine_power_comes_from_a_meter_or_a_discharging_battery() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        assert_eq!(linux::machine_watts(root), None);
        let supply = "sys/class/power_supply/BAT0";
        write(root, &format!("{supply}/type"), "Battery\n");
        write(root, &format!("{supply}/status"), "Charging\n");
        write(root, &format!("{supply}/power_now"), "15000000\n");
        assert_eq!(linux::machine_watts(root), None, "charging is not the draw");
        write(root, &format!("{supply}/status"), "Discharging\n");
        assert_eq!(linux::machine_watts(root), Some(15.0));
        write(root, "sys/class/hwmon/hwmon2/name", "power_meter\n");
        write(root, "sys/class/hwmon/hwmon2/power1_average", "42000000\n");
        assert_eq!(linux::machine_watts(root), Some(42.0));
    }
}

#[cfg(target_os = "macos")]
mod registry {
    use super::super::macos::add_from;
    use super::*;
    use plist::{Dictionary, Value};

    fn dictionary(entries: &[(&str, Value)]) -> Dictionary {
        entries
            .iter()
            .map(|(key, value)| ((*key).to_owned(), value.clone()))
            .collect()
    }

    fn protocol(interconnect: &str, location: &str) -> Value {
        Value::Dictionary(dictionary(&[
            ("Physical Interconnect", interconnect.into()),
            ("Physical Interconnect Location", location.into()),
        ]))
    }

    #[test]
    fn an_external_pci_express_drive_is_thunderbolt_and_reports_its_link() {
        let chain = [
            dictionary(&[("Size", 1_000_204_886_016_u64.into())]),
            dictionary(&[
                (
                    "Protocol Characteristics",
                    protocol("PCI-Express", "External"),
                ),
                (
                    "Device Characteristics",
                    Value::Dictionary(dictionary(&[
                        ("Product Name", "Example NVMe".into()),
                        ("Medium Type", "Solid State".into()),
                    ])),
                ),
            ]),
            // 8 GT/s and four lanes.
            dictionary(&[("IOPCIExpressLinkStatus", 0x1043_u64.into())]),
        ];
        let mut facts = PlatformFacts::default();
        add_from(&mut facts, &chain).unwrap();
        assert_eq!(facts.bus, Some(Bus::Thunderbolt));
        assert_eq!(facts.model.as_deref(), Some("Example NVMe"));
        assert_eq!(facts.capacity_bytes, Some(1_000_204_886_016));
        assert_eq!(facts.solid_state, Some(true));
        assert_eq!(facts.pcie_gigatransfers_per_second, Some(8.0));
        assert_eq!(facts.pcie_lanes, Some(4));
    }

    #[test]
    fn a_usb_drive_keeps_its_port_allocation_and_no_pci_link_of_the_controller() {
        let chain = [
            dictionary(&[("Protocol Characteristics", protocol("USB", "External"))]),
            dictionary(&[("UsbPowerSinkAllocation", 896_u64.into())]),
            dictionary(&[("IOPCIExpressLinkStatus", 0x1043_u64.into())]),
        ];
        let mut facts = PlatformFacts::default();
        add_from(&mut facts, &chain).unwrap();
        assert_eq!(facts.bus, Some(Bus::Usb));
        assert_eq!(facts.usb_requested_milliamps, Some(896));
        assert_eq!(facts.pcie_lanes, None);
    }

    #[test]
    fn a_disk_image_is_no_drive() {
        let chain = [dictionary(&[(
            "Protocol Characteristics",
            protocol("Virtual Interface", "File"),
        )])];
        let mut facts = PlatformFacts::default();
        assert_eq!(add_from(&mut facts, &chain), Err(Reason::UnmappedVolume));
    }
}
