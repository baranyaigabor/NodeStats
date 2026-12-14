use super::*;
use std::fs;

struct Tree {
    dir: tempfile::TempDir,
}

impl Tree {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
        }
    }

    fn root(&self) -> &Path {
        self.dir.path()
    }

    fn put(&self, relative: &str, content: &str) {
        let path = self.root().join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn files(&self, card: &str, files: &[(&str, &str)]) {
        for (name, content) in files {
            self.put(&format!("{card}/{name}"), content);
        }
    }
}

const AMD_UEVENT: &str =
    "DRIVER=amdgpu\nPCI_CLASS=30000\nPCI_ID=1002:73BF\nPCI_SLOT_NAME=0000:03:00.0\n";

fn amd_card(tree: &Tree, card: &str) {
    tree.files(
        &format!("{card}/device"),
        &[
            ("uevent", AMD_UEVENT),
            ("vendor", "0x1002\n"),
            ("device", "0x73bf\n"),
            ("mem_info_vram_total", "17163091968\n"),
            ("mem_info_vram_used", "1073741824\n"),
            ("mem_info_gtt_total", "33554432000\n"),
            ("mem_info_gtt_used", "52428800\n"),
            ("gpu_busy_percent", "17\n"),
            ("mem_busy_percent", "5\n"),
            ("current_link_speed", "16.0 GT/s PCIe\n"),
            ("current_link_width", "16\n"),
            ("max_link_speed", "16.0 GT/s PCIe\n"),
            ("max_link_width", "16\n"),
            ("hwmon/hwmon3/temp1_input", "54000\n"),
            ("hwmon/hwmon3/power1_average", "85000000\n"),
            ("hwmon/hwmon3/power1_cap", "203000000\n"),
            ("hwmon/hwmon3/fan1_input", "1180\n"),
            ("hwmon/hwmon3/pwm1", "102\n"),
            ("hwmon/hwmon3/pwm1_max", "255\n"),
            ("hwmon/hwmon3/freq1_input", "1800000000\n"),
            ("hwmon/hwmon3/freq2_input", "1000000000\n"),
        ],
    );
}

#[test]
fn an_amd_card_reports_memory_load_link_and_sensors() {
    let tree = Tree::new();
    amd_card(&tree, "card0");
    let reading = read(tree.root());
    assert_eq!(reading.state, SourceState::ok());
    let [adapter] = reading.adapters.as_slice() else {
        panic!("one adapter expected");
    };
    assert_eq!(adapter.id, "pci:0000:03:00.0");
    assert_eq!(adapter.vendor, GpuVendor::Amd);
    assert_eq!(adapter.driver.as_deref(), Some("amdgpu"));
    assert_eq!(adapter.vendor_device, Some((0x1002, 0x73bf)));
    assert_eq!(adapter.sources, ["sysfs"]);
    let memory = adapter.memory.unwrap();
    assert_eq!(memory.dedicated_total_bytes, Some(17_163_091_968));
    assert_eq!(memory.dedicated_used_bytes, Some(1_073_741_824));
    assert_eq!(memory.shared_total_bytes, Some(33_554_432_000));
    assert_eq!(memory.shared_used_bytes, Some(52_428_800));
    assert_eq!(adapter.utilization_percent, Some(17.0));
    assert_eq!(adapter.memory_controller_percent, Some(5.0));
    let pcie = adapter.pcie.unwrap();
    assert_eq!(
        (
            pcie.generation,
            pcie.width,
            pcie.max_generation,
            pcie.max_width
        ),
        (Some(4), Some(16), Some(4), Some(16))
    );
    assert_eq!(adapter.temperature_c, Some(54.0));
    assert_eq!(adapter.power_w, Some(85.0));
    assert_eq!(adapter.power_limit_w, Some(203.0));
    assert_eq!(adapter.fan_rpm, Some(1180));
    assert_eq!(adapter.fan_percent, Some(40.0));
    let clocks = adapter.clocks.unwrap();
    assert_eq!(
        (clocks.graphics_mhz, clocks.memory_mhz),
        (Some(1800), Some(1000))
    );
    assert_eq!(adapter.status, SourceStatus::Ok);
    assert_eq!(adapter.reason, None);
}

#[test]
fn an_intel_integrated_card_reports_only_what_it_exposes() {
    let tree = Tree::new();
    tree.files(
        "card0/device",
        &[
            ("uevent", "DRIVER=i915\nPCI_SLOT_NAME=0000:00:02.0\n"),
            ("vendor", "0x8086"),
            ("device", "0x9a49"),
        ],
    );
    tree.files(
        "card0",
        &[("gt_cur_freq_mhz", "300"), ("gt_act_freq_mhz", "350")],
    );
    let adapter = &read(tree.root()).adapters[0];
    assert_eq!(adapter.vendor, GpuVendor::Intel);
    assert_eq!(adapter.id, "pci:0000:00:02.0");
    assert_eq!(adapter.clocks.unwrap().graphics_mhz, Some(350));
    assert_eq!(adapter.utilization_percent, None);
    assert_eq!(adapter.memory, None);
    assert_eq!(adapter.pcie, None);
    assert_eq!(adapter.temperature_c, None);
}

#[test]
fn a_proprietary_nvidia_card_reports_identity_and_link_only() {
    let tree = Tree::new();
    tree.files(
        "card1/device",
        &[
            ("uevent", "DRIVER=nvidia\nPCI_SLOT_NAME=0000:01:00.0\n"),
            ("vendor", "0x10de"),
            ("device", "0x2684"),
            ("current_link_speed", "2.5 GT/s PCIe"),
            ("current_link_width", "16"),
            ("max_link_speed", "16.0 GT/s PCIe"),
            ("max_link_width", "16"),
        ],
    );
    let adapter = &read(tree.root()).adapters[0];
    assert_eq!(adapter.vendor, GpuVendor::Nvidia);
    assert_eq!(adapter.driver.as_deref(), Some("nvidia"));
    assert_eq!(adapter.utilization_percent, None);
    assert_eq!(
        adapter.pcie.unwrap().generation,
        Some(1),
        "an idle link may be slow"
    );
    assert_eq!(adapter.pcie.unwrap().max_generation, Some(4));
}

#[test]
fn several_cards_are_listed_in_card_order_and_connectors_are_ignored() {
    let tree = Tree::new();
    amd_card(&tree, "card10");
    tree.files(
        "card2/device",
        &[("uevent", "DRIVER=i915\nPCI_SLOT_NAME=0000:00:02.0\n")],
    );
    tree.put("card2-HDMI-A-1/status", "connected");
    tree.put("renderD128/dev", "226:128");
    tree.put("version", "drm 1.1");
    let ids: Vec<_> = read(tree.root())
        .adapters
        .iter()
        .map(|adapter| adapter.id.clone())
        .collect();
    assert_eq!(ids, ["pci:0000:00:02.0", "pci:0000:03:00.0"]);
}

#[test]
fn a_platform_device_without_a_pci_slot_gets_a_card_identifier() {
    let tree = Tree::new();
    tree.files(
        "card0/device",
        &[("uevent", "DRIVER=vc4-drm\nOF_NAME=gpu\n")],
    );
    let adapter = &read(tree.root()).adapters[0];
    assert_eq!(adapter.id, "drm:card0");
    assert_eq!(adapter.vendor, GpuVendor::Other);
    assert_eq!(adapter.pci_address, None);
    assert_eq!(adapter.driver.as_deref(), Some("vc4-drm"));
}

#[cfg(unix)]
#[test]
fn the_pci_address_falls_back_to_the_name_of_the_device_directory() {
    let tree = Tree::new();
    tree.put("pci/0000:05:00.0/vendor", "0x1002");
    fs::create_dir_all(tree.root().join("class/card0")).unwrap();
    std::os::unix::fs::symlink(
        tree.root().join("pci/0000:05:00.0"),
        tree.root().join("class/card0/device"),
    )
    .unwrap();
    let adapter = &read(&tree.root().join("class")).adapters[0];
    assert_eq!(adapter.id, "pci:0000:05:00.0");
    assert_eq!(adapter.vendor, GpuVendor::Amd);
}

#[test]
fn a_machine_without_a_drm_class_or_card_is_unsupported() {
    let tree = Tree::new();
    let missing = read(&tree.root().join("absent"));
    assert_eq!(missing.state.status, SourceStatus::Unsupported);
    let empty = read(tree.root());
    assert!(empty.adapters.is_empty());
    assert_eq!(empty.state.status, SourceStatus::Unsupported);
}

#[test]
fn implausible_values_are_dropped() {
    let tree = Tree::new();
    tree.files(
        "card0/device",
        &[
            ("uevent", "PCI_SLOT_NAME=0000:03:00.0\n"),
            ("gpu_busy_percent", "400"),
            ("current_link_speed", "Unknown"),
            ("current_link_width", "0"),
            ("hwmon/hwmon0/temp1_input", "900000"),
            ("hwmon/hwmon0/pwm1", "900"),
            ("hwmon/hwmon0/power1_average", "-5"),
            ("hwmon/hwmon0/freq1_input", "0"),
        ],
    );
    let adapter = &read(tree.root()).adapters[0];
    assert_eq!(adapter.utilization_percent, None);
    assert_eq!(adapter.pcie, None);
    assert_eq!(adapter.temperature_c, None);
    assert_eq!(adapter.fan_percent, None);
    assert_eq!(adapter.power_w, None);
    assert_eq!(adapter.clocks, None);
}

#[test]
fn a_real_zero_is_kept() {
    let tree = Tree::new();
    tree.files(
        "card0/device",
        &[
            ("uevent", "PCI_SLOT_NAME=0000:03:00.0\n"),
            ("gpu_busy_percent", "0"),
            ("mem_info_vram_used", "0"),
        ],
    );
    let adapter = &read(tree.root()).adapters[0];
    assert_eq!(adapter.utilization_percent, Some(0.0));
    assert_eq!(adapter.memory.unwrap().dedicated_used_bytes, Some(0));
}

#[test]
fn link_speeds_map_to_pcie_generations() {
    for (text, generation_number) in [
        ("2.5 GT/s PCIe", Some(1)),
        ("5.0 GT/s PCIe", Some(2)),
        ("8.0 GT/s PCIe", Some(3)),
        ("16.0 GT/s PCIe", Some(4)),
        ("32.0 GT/s PCIe", Some(5)),
        ("64.0 GT/s PCIe", Some(6)),
        ("Unknown", None),
        ("", None),
        ("9.0 GT/s PCIe", None),
    ] {
        assert_eq!(generation(text), generation_number, "{text:?}");
    }
}

#[cfg(unix)]
mod permissions {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn refuse(tree: &Tree, relative: &str) -> bool {
        let path = tree.root().join(relative);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
        fs::read_to_string(&path).is_err()
    }

    #[test]
    fn a_refused_attribute_is_named_and_the_rest_is_kept() {
        let tree = Tree::new();
        amd_card(&tree, "card0");
        if !refuse(&tree, "card0/device/mem_info_vram_used") {
            return;
        }
        let adapter = &read(tree.root()).adapters[0];
        assert_eq!(adapter.status, SourceStatus::Ok);
        assert_eq!(adapter.memory.unwrap().dedicated_used_bytes, None);
        assert_eq!(
            adapter.memory.unwrap().dedicated_total_bytes,
            Some(17_163_091_968)
        );
        assert_eq!(
            adapter.reason.as_deref(),
            Some("this account may not read: mem_info_vram_used")
        );
    }

    #[test]
    fn a_card_whose_attributes_are_all_refused_is_denied() {
        let tree = Tree::new();
        tree.files(
            "card0/device",
            &[("mem_info_vram_total", "1"), ("gpu_busy_percent", "1")],
        );
        if !refuse(&tree, "card0/device/mem_info_vram_total")
            || !refuse(&tree, "card0/device/gpu_busy_percent")
        {
            return;
        }
        let reading = read(tree.root());
        assert_eq!(reading.adapters[0].status, SourceStatus::Denied);
        assert_eq!(reading.state.status, SourceStatus::Denied);
    }
}
