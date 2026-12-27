#[cfg(unix)]
use super::disks::{IdSource, linux};
use super::{
    containers::{
        Engine, EngineName, VersionSource, parse_containerd, parse_docker_client, parse_podman,
    },
    disks::{DiskRecord, Disks, MAX_DISKS, finish, macos, windows},
    *,
};
#[cfg(unix)]
use crate::section_wire::short_hash;
use serde_json::json;
#[cfg(unix)]
use std::os::unix::fs::symlink;
#[cfg(unix)]
use std::{fs, path::Path};

#[cfg(unix)]
fn write(root: &Path, relative: &str, text: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

#[cfg(unix)]
fn link(root: &Path, name: &str, target: &str) {
    let path = root.join("dev/disk/by-id").join(name);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    symlink(target, path).unwrap();
}

#[cfg(unix)]
fn block(root: &Path, name: &str, sectors: u64) {
    write(
        root,
        &format!("sys/block/{name}/size"),
        &format!("{sectors}\n"),
    );
}

#[cfg(unix)]
fn linux_tree() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for ignored in ["loop0", "dm-0", "sr0", "md0", "zram0", "nvme0c0n1", "ram0"] {
        block(root, ignored, 2_048);
    }
    block(root, "nvme0n1", 1_000_215_216);
    write(
        root,
        "sys/block/nvme0n1/device/model",
        "Samsung SSD 970 EVO 500GB \n",
    );
    write(root, "sys/block/nvme0n1/device/serial", "S466NX0M123456 \n");
    write(root, "sys/block/nvme0n1/wwid", "eui.0025385b21404a32\n");
    block(root, "vda", 41_943_040);
    write(root, "sys/block/vda/serial", "virtio-disk-7\n");
    block(root, "sdb", 468_862_128);
    write(root, "sys/block/sdb/device/model", "Samsung SSD 860 \n");
    link(root, "ata-Samsung_SSD_860_S3Z9NB0K765432", "../../sdb");
    link(
        root,
        "ata-Samsung_SSD_860_S3Z9NB0K765432-part1",
        "../../sdb1",
    );
    block(root, "sdc", 1_953_525_168);
    write(root, "sys/block/sdc/device/model", "WDC WD10EZEX\n");
    link(root, "wwn-0x50014ee2b5a1c3d4", "../../sdc");
    block(root, "sdd", 1_000);
    block(root, "sde", 0);
    dir
}

#[cfg(unix)]
#[test]
fn physical_disks_are_read_from_a_sysfs_tree_and_virtual_devices_are_skipped() {
    let tree = linux_tree();
    let records = linux::read(tree.path());
    let sizes: Vec<_> = records
        .iter()
        .map(|record| record.size_bytes.unwrap())
        .collect();
    assert_eq!(records.len(), 5);
    assert_eq!(sizes.iter().filter(|size| **size == 0).count(), 0);
    let nvme = records
        .iter()
        .find(|record| record.model.as_deref() == Some("Samsung SSD 970 EVO 500GB"))
        .unwrap();
    assert_eq!(
        (nvme.serial.as_deref(), nvme.wwn.as_deref(), nvme.size_bytes),
        (
            Some("S466NX0M123456"),
            Some("eui.0025385b21404a32"),
            Some(1_000_215_216 * 512)
        )
    );
    let virtio = records
        .iter()
        .find(|record| record.serial.as_deref() == Some("virtio-disk-7"))
        .unwrap();
    assert_eq!(virtio.model, None);
    let sata = records
        .iter()
        .find(|record| record.model.as_deref() == Some("Samsung SSD 860"))
        .unwrap();
    assert_eq!(sata.serial.as_deref(), Some("S3Z9NB0K765432"));
    let wwn_only = records
        .iter()
        .find(|record| record.model.as_deref() == Some("WDC WD10EZEX"))
        .unwrap();
    assert_eq!(
        (wwn_only.serial.as_deref(), wwn_only.wwn.as_deref()),
        (None, Some("0x50014ee2b5a1c3d4"))
    );
}

#[cfg(unix)]
#[test]
fn disk_identities_are_hashes_and_device_names_never_appear() {
    let tree = linux_tree();
    let disks = finish(linux::read(tree.path()));
    let text = serde_json::to_string(&disks).unwrap();
    for forbidden in [
        "sda",
        "sdb",
        "sdc",
        "sdd",
        "nvme0n1",
        "vda",
        "/dev",
        "S466NX0M123456",
        "S3Z9NB0K765432",
        "50014ee2b5a1c3d4",
    ] {
        assert!(!text.contains(forbidden), "{forbidden} leaked: {text}");
    }
    let sata = disks
        .iter()
        .find(|disk| disk.model.as_deref() == Some("Samsung SSD 860"))
        .unwrap();
    assert_eq!(
        sata.id.as_deref(),
        Some(short_hash(b"Samsung SSD 860\0S3Z9NB0K765432", 12).as_str())
    );
    assert_eq!(sata.id_source, Some(IdSource::Serial));
    let wwn = disks
        .iter()
        .find(|disk| disk.model.as_deref() == Some("WDC WD10EZEX"))
        .unwrap();
    assert_eq!(wwn.id_source, Some(IdSource::Wwn));
    assert_eq!(wwn.id.as_deref().map(str::len), Some(24));
    let unknown = disks.iter().find(|disk| disk.id.is_none()).unwrap();
    assert_eq!(
        (unknown.id_source, unknown.size_bytes),
        (None, Some(1_000 * 512))
    );
}

#[test]
fn disks_come_out_in_a_fixed_order_without_duplicates_and_within_the_bound() {
    let record = |serial: &str| DiskRecord {
        model: Some("M".into()),
        serial: Some(serial.into()),
        wwn: None,
        size_bytes: Some(1),
    };
    let forward = finish(vec![record("a"), record("b"), record("c"), record("a")]);
    let backward = finish(vec![record("c"), record("a"), record("b")]);
    assert_eq!(forward.len(), 3);
    assert_eq!(forward, backward);
    let many: Vec<_> = (0..MAX_DISKS + 10)
        .map(|index| record(&index.to_string()))
        .collect();
    assert_eq!(finish(many).len(), MAX_DISKS);
}

#[test]
fn macos_profiler_output_gives_disks_with_serials_only() {
    let output = r#"{"SPNVMeDataType":[{"_items":[{"_name":"APPLE SSD AP1024Z","device_model":"APPLE SSD AP1024Z","device_serial":"0000example0serial","size_in_bytes":1000555581440,"volumes":[{"_name":"Macintosh HD","size_in_bytes":994610155520}]}],"_name":"Apple SSD Controller"}],"SPSerialATADataType":[]}"#;
    let records = macos::parse(output).unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(
        (
            records[0].model.as_deref(),
            records[0].serial.as_deref(),
            records[0].size_bytes
        ),
        (
            Some("APPLE SSD AP1024Z"),
            Some("0000example0serial"),
            Some(1_000_555_581_440)
        )
    );
    assert!(macos::parse("garbage").is_none());
}

#[test]
fn windows_disk_query_handles_one_disk_and_many() {
    let one = r#"{"Model":"Samsung SSD 970 EVO 500GB","SerialNumber":"0025_385B_2140_4A32.","Size":500105249280}"#;
    let records = windows::parse(one).unwrap();
    assert_eq!(
        (records[0].serial.as_deref(), records[0].size_bytes),
        (Some("0025_385B_2140_4A32"), Some(500_105_249_280))
    );
    let many = r#"[{"Model":"A","SerialNumber":"  1234  ","Size":"1000"},{"Model":"B","SerialNumber":null,"Size":2000}]"#;
    let records = windows::parse(many).unwrap();
    assert_eq!(records.len(), 2);
    assert_eq!(
        (
            records[0].serial.as_deref(),
            records[0].size_bytes,
            records[1].serial.clone()
        ),
        (Some("1234"), Some(1000), None)
    );
    assert!(windows::parse("not json").is_none());
    assert_eq!(windows::parse("[]").unwrap().len(), 0);
}

#[test]
fn engine_versions_are_parsed_from_their_version_output() {
    assert_eq!(
        parse_docker_client("Docker version 27.3.1, build ce12230\n").as_deref(),
        Some("27.3.1")
    );
    assert_eq!(
        parse_podman("podman version 4.9.3\n").as_deref(),
        Some("4.9.3")
    );
    assert_eq!(
        parse_containerd(
            "containerd containerd.io 1.7.24 88bf19b2105c8b17560993bee28a01ddc2f97182\n"
        )
        .as_deref(),
        Some("1.7.24")
    );
    assert_eq!(parse_containerd("containerd github.com/containerd/containerd v1.6.8 9cd3357b7fd7218e4aec3eae239db1f68a5a6ec6").as_deref(), Some("1.6.8"));
    assert_eq!(parse_docker_client("command not found"), None);
    assert_eq!(parse_podman("podman version"), None);
}

#[cfg(unix)]
#[test]
fn installed_engines_are_found_and_a_broken_one_is_listed_as_uncollected() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let script = |name: &str, body: &str| {
        let path = dir.path().join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    };
    script(
        "docker",
        "case \"$1\" in version) echo 'Cannot connect to the Docker daemon' >&2; exit 1;; --version) echo 'Docker version 27.3.1, build ce12230';; esac",
    );
    script("podman", "echo garbage; exit 1");
    let (engines, failed) = containers::read(&[dir.path().to_path_buf()]);
    assert_eq!(
        engines,
        vec![Engine {
            name: EngineName::Docker,
            version: "27.3.1".into(),
            source: VersionSource::Client
        }]
    );
    assert_eq!(failed, ["containerEngines.podman"]);
    script("docker", "echo 27.3.2");
    let (engines, _) = containers::read(&[dir.path().to_path_buf()]);
    assert_eq!(engines[0].source, VersionSource::Server);
    assert_eq!(engines[0].version, "27.3.2");
}

fn full() -> Gathered {
    Gathered {
        hostname: Some("web-1".into()),
        os_name: Some("Debian GNU/Linux 12 (bookworm)".into()),
        os_version: Some("12".into()),
        kernel: Some("6.1.0-25-amd64".into()),
        architecture: Some("x86_64".into()),
        cpu_model: Some("Intel(R) Xeon(R) CPU".into()),
        cpu_logical: Some(8),
        cpu_physical: Some(4),
        memory_bytes: Some(16 * 1024 * 1024 * 1024),
        disks: Disks {
            readable: true,
            disks: finish(vec![DiskRecord {
                model: Some("M".into()),
                serial: Some("S".into()),
                wwn: None,
                size_bytes: Some(1_000),
            }]),
        },
        external: super::external::Reading {
            drives: Vec::new(),
            readable: true,
        },
        engines: vec![
            Engine {
                name: EngineName::Podman,
                version: "4.9.3".into(),
                source: VersionSource::Client,
            },
            Engine {
                name: EngineName::Docker,
                version: "27.3.1".into(),
                source: VersionSource::Server,
            },
        ],
        engines_failed: Vec::new(),
    }
}

#[test]
fn external_drives_are_rendered_as_their_own_list_and_an_unreadable_list_is_named() {
    let mut gathered = full();
    gathered.external = super::external::Reading {
        drives: vec![super::external::ExternalDrive {
            id: Some("0123456789abcdef01234567".into()),
            model: Some("EXAMPLE-SSD-480".into()),
            size_bytes: Some(480_000_000_000),
            protocol: Some(super::external::Protocol::Usb),
            removable: Some(false),
            solid_state: Some(true),
            firmware: None,
            logical_sector_bytes: Some(512),
            physical_sector_bytes: None,
            link_speed_bps: Some(480_000_000),
            enclosure_vendor: Some("Ugreen".into()),
            enclosure_product: None,
            usb_vendor_id: Some("0bda".into()),
            usb_product_id: Some("9210".into()),
            volumes: Vec::new(),
            smart: None,
        }],
        readable: true,
    };
    let section = render(&gathered).unwrap();
    assert_eq!(section["complete"], true);
    assert_eq!(section["externalDrives"][0]["protocol"], "usb");
    assert_eq!(section["externalDrives"][0]["linkSpeedBps"], 480_000_000);
    assert!(section["externalDrives"][0].get("firmware").is_none());
    assert_eq!(section["disks"][0]["idSource"], "serial");

    gathered.external = super::external::Reading::default();
    let section = render(&gathered).unwrap();
    assert_eq!(section["complete"], false);
    assert!(section.get("externalDrives").is_none());
    assert_eq!(section["uncollected"], json!(["externalDrives"]));
}

#[test]
fn a_complete_inventory_has_the_documented_shape_and_sorted_engines() {
    let section = render(&full()).unwrap();
    assert_eq!(section["inventoryVersion"], 1);
    assert_eq!(section["complete"], true);
    assert_eq!(section["uncollected"], json!([]));
    assert_eq!(
        section["host"],
        json!({"hostname": "web-1", "agentVersion": env!("CARGO_PKG_VERSION")})
    );
    assert_eq!(
        section["os"],
        json!({"name": "Debian GNU/Linux 12 (bookworm)", "version": "12", "kernel": "6.1.0-25-amd64", "architecture": "x86_64"})
    );
    assert_eq!(
        section["cpu"],
        json!({"model": "Intel(R) Xeon(R) CPU", "logicalCount": 8, "physicalCount": 4})
    );
    assert_eq!(section["memory"], json!({"totalBytes": 17_179_869_184u64}));
    assert_eq!(section["disks"][0]["idSource"], "serial");
    assert_eq!(section["disks"][0]["sizeBytes"], 1_000);
    assert_eq!(
        section["containerEngines"],
        json!([
            {"name": "docker", "version": "27.3.1", "source": "server"},
            {"name": "podman", "version": "4.9.3", "source": "client"},
        ])
    );
}

#[test]
fn a_partial_inventory_names_what_is_missing_and_leaves_those_fields_out() {
    let partial = Gathered {
        cpu_model: None,
        kernel: None,
        memory_bytes: None,
        disks: Disks::default(),
        engines_failed: vec!["containerEngines.docker"],
        ..full()
    };
    let section = render(&partial).unwrap();
    assert_eq!(section["complete"], false);
    assert_eq!(
        section["uncollected"],
        json!([
            "os.kernel",
            "cpu.model",
            "memory.totalBytes",
            "disks",
            "containerEngines.docker"
        ])
    );
    assert!(section.get("disks").is_none());
    assert!(section["os"].get("kernel").is_none());
    assert!(section["cpu"].get("model").is_none());
    assert_eq!(section["memory"], json!({}));
    assert_eq!(section["host"]["hostname"], "web-1");
}

#[test]
fn a_disk_without_an_identity_makes_the_inventory_incomplete_but_stays_listed() {
    let unnamed = Gathered {
        disks: Disks {
            readable: true,
            disks: finish(vec![DiskRecord {
                model: Some("M".into()),
                size_bytes: Some(5),
                ..DiskRecord::default()
            }]),
        },
        ..full()
    };
    let section = render(&unnamed).unwrap();
    assert_eq!(section["complete"], false);
    assert_eq!(section["uncollected"], json!(["disks.id"]));
    assert_eq!(section["disks"], json!([{"model": "M", "sizeBytes": 5}]));
}

#[test]
fn the_same_machine_renders_the_same_section_every_time() {
    assert_eq!(render(&full()), render(&full()));
}

#[test]
fn the_real_host_facts_are_read() {
    let gathered = gather_host();
    assert!(gathered.cpu_logical.is_some());
    assert!(gathered.memory_bytes.is_some());
    assert!(gathered.kernel.is_some());
    assert!(gathered.architecture.is_some());
}

#[test]
fn the_provider_is_a_medium_tier_section_delivered_on_change() {
    let mut provider = SystemInventory::with_gather(full_fn);
    assert_eq!(provider.name(), "inventory");
    assert_eq!(provider.tier(), Tier::Medium);
    assert_eq!(
        provider.delivery(),
        Delivery::OnChange {
            ignore: &[],
            refresh: REFRESH
        }
    );
    let context = Context {
        interval: Duration::from_secs(60),
    };
    assert_eq!(
        provider.collect(&context).unwrap()["host"]["hostname"],
        "web-1"
    );
}

fn full_fn() -> Gathered {
    full()
}
