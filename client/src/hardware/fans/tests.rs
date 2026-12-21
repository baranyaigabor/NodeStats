use super::{
    smc::{KeySource, KeyValue, decode, read_fans},
    *,
};
use std::{collections::HashMap, fs};
use tempfile::TempDir;

struct Dump(HashMap<[u8; 4], KeyValue>);

impl Dump {
    fn new() -> Self {
        Self(HashMap::new())
    }

    fn flt(mut self, key: &[u8; 4], value: f32) -> Self {
        self.0.insert(
            *key,
            KeyValue {
                data_type: *b"flt ",
                bytes: value.to_le_bytes().to_vec(),
            },
        );
        self
    }

    fn ui8(mut self, key: &[u8; 4], value: u8) -> Self {
        self.0.insert(
            *key,
            KeyValue {
                data_type: *b"ui8 ",
                bytes: vec![value],
            },
        );
        self
    }
}

impl KeySource for Dump {
    fn read(&mut self, key: [u8; 4]) -> Option<KeyValue> {
        self.0.get(&key).cloned()
    }
}

fn macbook_pro_dump() -> Dump {
    Dump::new()
        .ui8(b"FNum", 2)
        .flt(b"F0Ac", 1352.0)
        .flt(b"F0Mn", 1350.0)
        .flt(b"F0Mx", 5349.0)
        .flt(b"F1Ac", 1462.0)
        .flt(b"F1Mn", 1350.0)
        .flt(b"F1Mx", 5349.0)
}

#[test]
fn the_numeric_types_of_the_fan_keys_are_decoded() {
    let value = |data_type: &[u8; 4], bytes: &[u8]| KeyValue {
        data_type: *data_type,
        bytes: bytes.to_vec(),
    };
    assert_eq!(
        decode(&value(b"flt ", &1352.5f32.to_le_bytes())),
        Some(1352.5)
    );
    assert_eq!(decode(&value(b"ui8 ", &[2])), Some(2.0));
    assert_eq!(decode(&value(b"ui16", &[0x05, 0x48])), Some(1352.0));
    assert_eq!(decode(&value(b"ui32", &[0, 0, 0x05, 0x48])), Some(1352.0));
    assert_eq!(decode(&value(b"fpe2", &[0x15, 0x20])), Some(1352.0));
    assert_eq!(decode(&value(b"flt ", &[1, 2])), None);
    assert_eq!(decode(&value(b"sp78", &[1, 2])), None);
}

#[test]
fn both_fans_of_a_macbook_pro_are_read_with_their_limits() {
    let Fans::Present(fans) = read_fans(&mut macbook_pro_dump()) else {
        panic!("two fans expected");
    };
    assert_eq!(fans.len(), 2);
    assert_eq!(fans[0].rpm, 1352.0);
    assert_eq!(fans[0].min, Some(1350.0));
    assert_eq!(fans[0].max, Some(5349.0));
    assert_eq!(fans[1].index, 1);
    assert_eq!(fans[1].rpm, 1462.0);
}

#[test]
fn a_machine_with_no_fan_says_so() {
    assert_eq!(read_fans(&mut Dump::new().ui8(b"FNum", 0)), Fans::NoFan);
}

#[test]
fn a_machine_without_a_fan_count_is_unavailable_and_not_fanless() {
    assert!(matches!(read_fans(&mut Dump::new()), Fans::Unavailable(_)));
}

#[test]
fn a_fan_without_a_speed_is_skipped_and_all_missing_is_unavailable() {
    let mut partial = Dump::new().ui8(b"FNum", 2).flt(b"F1Ac", 900.0);
    let Fans::Present(fans) = read_fans(&mut partial) else {
        panic!("one fan expected");
    };
    assert_eq!(fans.len(), 1);
    assert_eq!(fans[0].index, 1);
    assert!(matches!(
        read_fans(&mut Dump::new().ui8(b"FNum", 1)),
        Fans::Unavailable(_)
    ));
}

#[test]
fn an_implausible_speed_is_dropped() {
    let mut garbled = Dump::new().ui8(b"FNum", 1).flt(b"F0Ac", f32::NAN);
    assert!(matches!(read_fans(&mut garbled), Fans::Unavailable(_)));
    let mut huge = Dump::new().ui8(b"FNum", 1).flt(b"F0Ac", 4_000_000.0);
    assert!(matches!(read_fans(&mut huge), Fans::Unavailable(_)));
}

#[test]
fn the_rows_use_the_documented_keys_in_the_thermals_group() {
    let Fans::Present(fans) = read_fans(&mut macbook_pro_dump()) else {
        panic!("fans expected");
    };
    let rows = metrics(&Fans::Present(fans));
    let keys: Vec<&str> = rows.iter().map(|row| row.key.as_str()).collect();
    assert_eq!(
        keys,
        [
            "fan.count",
            "fan.0.rpm",
            "fan.0.min",
            "fan.0.max",
            "fan.1.rpm",
            "fan.1.min",
            "fan.1.max"
        ]
    );
    assert!(rows.iter().all(|row| row.group == "temperature"));
    assert_eq!(rows[1].unit, "RPM");
    assert_eq!(rows[1].value, Some(1352.0));
    assert_eq!(rows[0].value, Some(2.0));
}

#[test]
fn no_fan_is_a_real_zero_and_unavailable_is_a_missing_value() {
    let none = metrics(&Fans::NoFan);
    assert_eq!(none.len(), 1);
    assert_eq!(none[0].value, Some(0.0));
    let unknown = metrics(&Fans::Unavailable("cannot tell"));
    assert_eq!(unknown[0].value, None);
    assert_eq!(unknown[0].reason, Some("cannot tell"));
}

fn hwmon_fan(root: &std::path::Path, device: &str, fan: u32, files: &[(&str, &str)]) {
    let directory = root.join(device);
    fs::create_dir_all(&directory).unwrap();
    for (suffix, content) in files {
        fs::write(directory.join(format!("fan{fan}_{suffix}")), content).unwrap();
    }
}

#[test]
fn hwmon_fans_are_numbered_across_devices_and_keep_label_and_limits() {
    let root = TempDir::new().unwrap();
    hwmon_fan(
        root.path(),
        "hwmon2",
        1,
        &[
            ("input", "1180\n"),
            ("min", "300\n"),
            ("max", "2400\n"),
            ("label", "cpu_fan\n"),
        ],
    );
    hwmon_fan(root.path(), "hwmon2", 2, &[("input", "0\n")]);
    hwmon_fan(root.path(), "hwmon10", 1, &[("input", "950\n")]);
    let Fans::Present(fans) = hwmon::read(root.path()) else {
        panic!("three fans expected");
    };
    assert_eq!(fans.len(), 3);
    assert_eq!(fans[0].label.as_deref(), Some("cpu_fan"));
    assert_eq!(fans[0].rpm, 1180.0);
    assert_eq!(fans[0].max, Some(2400.0));
    assert_eq!(fans[1].rpm, 0.0);
    assert_eq!(fans[2].index, 2);
    assert_eq!(fans[2].rpm, 950.0);
}

#[test]
fn a_hwmon_tree_without_fans_is_unavailable() {
    let root = TempDir::new().unwrap();
    fs::create_dir_all(root.path().join("hwmon0")).unwrap();
    fs::write(root.path().join("hwmon0/temp1_input"), "41000\n").unwrap();
    assert!(matches!(hwmon::read(root.path()), Fans::Unavailable(_)));
    assert!(matches!(
        hwmon::read(&root.path().join("absent")),
        Fans::Unavailable(_)
    ));
}

#[test]
fn a_garbled_hwmon_reading_is_skipped() {
    let root = TempDir::new().unwrap();
    hwmon_fan(root.path(), "hwmon0", 1, &[("input", "not a number\n")]);
    hwmon_fan(root.path(), "hwmon0", 2, &[("input", "800\n")]);
    let Fans::Present(fans) = hwmon::read(root.path()) else {
        panic!("one fan expected");
    };
    assert_eq!(fans.len(), 1);
    assert_eq!(fans[0].rpm, 800.0);
}

#[test]
fn wmi_fans_are_marked_as_targets_and_empty_answers_are_unavailable() {
    let Fans::Present(fans) = wmi::parse(
        br#"[{"name":"CPU Fan","desiredSpeed":2200.0},{"name":"Chassis","desiredSpeed":0.0}]"#,
    ) else {
        panic!("one fan expected");
    };
    assert_eq!(fans.len(), 1);
    assert!(fans[0].target_only);
    let rows = metrics(&Fans::Present(fans));
    assert_eq!(rows[1].label, "CPU Fan target speed");
    assert!(matches!(wmi::parse(b"[]"), Fans::Unavailable(_)));
    assert!(matches!(wmi::parse(b"garbage"), Fans::Unavailable(_)));
}
