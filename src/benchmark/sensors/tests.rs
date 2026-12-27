use super::{
    classify,
    memory::parse_vm_stat,
    power::{parse_pmset, read_power_supply},
    thermal::{CounterWatch, macos_level, speed_limit_level, throttle_counter_total},
};
use crate::benchmark::safety::SensorGroup;
use std::{
    fs,
    path::Path,
    time::{Duration, Instant},
};

#[test]
fn sensors_are_grouped_by_what_they_measure() {
    for label in [
        "CPU Die",
        "Package id 0",
        "coretemp Core 3",
        "k10temp Tctl",
        "PMU tdie1",
    ] {
        assert_eq!(classify(label), Some(SensorGroup::Cpu), "{label}");
    }
    assert_eq!(classify("GPU Cluster"), Some(SensorGroup::Gpu));
    assert_eq!(classify("SoC MTR Temp Sensor0"), Some(SensorGroup::Soc));
    for label in ["NAND CH0 temp", "Battery", "nvme Composite", "Ambient"] {
        assert_eq!(classify(label), None, "{label}");
    }
}

#[test]
fn the_power_source_is_read_from_the_pmset_summary() {
    assert_eq!(
        parse_pmset("Now drawing from 'Battery Power'\n -InternalBattery-0"),
        Some(true)
    );
    assert_eq!(parse_pmset("Now drawing from 'AC Power'\n"), Some(false));
    assert_eq!(parse_pmset("Now drawing from 'UPS Power'"), Some(false));
    assert_eq!(parse_pmset("something else"), None);
    assert_eq!(parse_pmset(""), None);
}

fn supply(root: &Path, name: &str, files: &[(&str, &str)]) {
    let directory = root.join(name);
    fs::create_dir_all(&directory).unwrap();
    for (file, content) in files {
        fs::write(directory.join(file), content).unwrap();
    }
}

#[test]
fn a_discharging_battery_without_mains_is_a_battery_machine() {
    let root = tempfile::tempdir().unwrap();
    supply(
        root.path(),
        "BAT0",
        &[("type", "Battery\n"), ("status", "Discharging\n")],
    );
    supply(root.path(), "AC", &[("type", "Mains\n"), ("online", "0\n")]);
    assert_eq!(read_power_supply(root.path()), Some(true));
}

#[test]
fn mains_power_or_a_missing_battery_is_not_battery_power() {
    let charging = tempfile::tempdir().unwrap();
    supply(
        charging.path(),
        "BAT0",
        &[("type", "Battery"), ("status", "Discharging")],
    );
    supply(charging.path(), "AC", &[("type", "Mains"), ("online", "1")]);
    assert_eq!(read_power_supply(charging.path()), Some(false));
    let desktop = tempfile::tempdir().unwrap();
    supply(desktop.path(), "AC", &[("type", "Mains"), ("online", "1")]);
    assert_eq!(read_power_supply(desktop.path()), Some(false));
    assert_eq!(
        read_power_supply(Path::new("/nonexistent/power_supply")),
        None
    );
}

#[test]
fn thermal_pressure_and_speed_limits_map_to_four_levels() {
    let pressure: Vec<_> = (0..6).map(macos_level).collect();
    assert_eq!(pressure, [0, 1, 2, 3, 3, 3]);
    let speeds: Vec<_> = [100, 99, 70, 69, 40, 39, 0]
        .into_iter()
        .map(speed_limit_level)
        .collect();
    assert_eq!(speeds, [0, 1, 1, 2, 2, 3, 3]);
}

#[test]
fn throttle_counters_are_summed_over_the_processors() {
    let root = tempfile::tempdir().unwrap();
    for (cpu, core, package) in [("cpu0", "3", "1"), ("cpu1", "2", "1")] {
        let directory = root.path().join(cpu).join("thermal_throttle");
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("core_throttle_count"), format!("{core}\n")).unwrap();
        fs::write(directory.join("package_throttle_count"), package).unwrap();
    }
    fs::create_dir_all(root.path().join("cpufreq")).unwrap();
    assert_eq!(throttle_counter_total(root.path()), Some(7));
    let empty = tempfile::tempdir().unwrap();
    assert_eq!(throttle_counter_total(empty.path()), None);
}

#[test]
fn a_rising_counter_is_a_throttle_level_for_ten_seconds() {
    let mut watch = CounterWatch::default();
    let start = Instant::now();
    assert_eq!(watch.observe(start, 5), 0);
    assert_eq!(watch.observe(start + Duration::from_secs(1), 5), 0);
    assert_eq!(watch.observe(start + Duration::from_secs(2), 6), 1);
    assert_eq!(watch.observe(start + Duration::from_secs(9), 6), 1);
    assert_eq!(watch.observe(start + Duration::from_secs(14), 6), 0);
}

#[test]
fn reclaimable_memory_adds_the_pages_the_system_can_hand_out() {
    let listing = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\n\
        Pages free:                               100.\n\
        Pages active:                             900.\n\
        Pages inactive:                           200.\n\
        Pages speculative:                         10.\n\
        Pages wired down:                         500.\n\
        Pages purgeable:                           20.\n";
    assert_eq!(parse_vm_stat(listing), Some(330 * 16384));
}

#[test]
fn a_listing_without_pages_or_page_size_reads_as_unknown() {
    assert_eq!(parse_vm_stat(""), None);
    assert_eq!(parse_vm_stat("Pages free: 5.\n"), None);
    assert_eq!(
        parse_vm_stat("Mach Virtual Memory Statistics: (page size of 4096 bytes)\n"),
        None
    );
}
