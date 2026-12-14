use super::*;
use serde_json::json;

fn lscpu(fields: &[(&str, &str)]) -> String {
    let entries: Vec<Value> = fields
        .iter()
        .map(|(field, data)| json!({ "field": field, "data": data }))
        .collect();
    json!({ "lscpu": entries }).to_string()
}

fn cpuinfo(cores: &[(&str, &str)]) -> String {
    cores
        .iter()
        .enumerate()
        .map(|(index, (implementer, part))| {
            format!(
                "processor\t: {index}\nBogoMIPS\t: 48.00\nCPU implementer\t: {implementer}\nCPU architecture: 8\nCPU variant\t: 0x0\nCPU part\t: {part}\nCPU revision\t: 0\n\n"
            )
        })
        .collect()
}

fn sources(lscpu_json: Option<String>, info: Option<String>, tree: Option<&str>) -> Sources {
    Sources {
        lscpu_json,
        cpuinfo: info,
        device_tree_model: tree.map(str::to_owned),
    }
}

#[test]
fn the_model_name_of_lscpu_wins_over_every_other_source() {
    let found = resolve(&sources(
        Some(lscpu(&[
            ("Model name:", "Neoverse-N1"),
            ("BIOS Model name:", "Graviton"),
        ])),
        Some(cpuinfo(&[("0x41", "0xd08")])),
        Some("Some Board"),
    ));
    assert_eq!(found.as_deref(), Some("Neoverse-N1"));
}

#[test]
fn a_virtual_machine_that_hides_the_model_reports_its_firmware_name() {
    let json = lscpu(&[
        ("Architecture:", "aarch64"),
        ("Vendor ID:", "Apple"),
        ("Model name:", "-"),
        ("BIOS Model name:", "Apple silicon  CPU @ 0.0GHz"),
    ]);
    let apple = cpuinfo(&[("0x61", "0x000"), ("0x61", "0x000")]);
    assert_eq!(
        resolve(&sources(Some(json), Some(apple), None)).as_deref(),
        Some("Apple silicon")
    );
}

#[test]
fn a_firmware_clock_speed_that_is_real_is_kept() {
    assert_eq!(
        firmware_name("Some Vendor CPU @ 2.40GHz"),
        "Some Vendor CPU @ 2.40GHz"
    );
    assert_eq!(
        firmware_name("Apple silicon  CPU @ 0.0GHz"),
        "Apple silicon"
    );
    assert_eq!(firmware_name("Plain Name"), "Plain Name");
}

#[test]
fn mixed_core_types_are_all_named_once_in_order() {
    let json = lscpu(&[
        ("Model name:", "Cortex-A55"),
        ("Model name:", "Cortex-A76"),
        ("Model name:", "Cortex-A55"),
    ]);
    assert_eq!(
        resolve(&sources(Some(json), None, None)).as_deref(),
        Some("Cortex-A55 + Cortex-A76")
    );
}

#[test]
fn the_names_are_limited_to_three_core_types() {
    let json = lscpu(&[
        ("Model name:", "A"),
        ("Model name:", "B"),
        ("Model name:", "C"),
        ("Model name:", "D"),
    ]);
    assert_eq!(
        resolve(&sources(Some(json), None, None)).as_deref(),
        Some("A + B + C")
    );
}

#[test]
fn without_lscpu_the_part_numbers_of_arm_cores_give_the_name() {
    let info = cpuinfo(&[("0x41", "0xd08"); 4]);
    assert_eq!(
        resolve(&sources(None, Some(info), None)).as_deref(),
        Some("Cortex-A72")
    );
    let big_little = cpuinfo(&[("0x41", "0xd05"), ("0x41", "0xd05"), ("0x41", "0xd0b")]);
    assert_eq!(
        resolve(&sources(None, Some(big_little), None)).as_deref(),
        Some("Cortex-A55 + Cortex-A76")
    );
}

#[test]
fn a_part_number_of_another_implementer_is_not_taken_for_an_arm_core() {
    let info = cpuinfo(&[("0x51", "0xd08"), ("0x41", "0xfff")]);
    assert_eq!(resolve(&sources(None, Some(info), None)), None);
}

#[test]
fn a_cpuinfo_without_arm_fields_names_nothing() {
    let x86 = "processor\t: 0\nvendor_id\t: GenuineIntel\nmodel name\t: Intel(R) Core(TM) i5\n\n";
    assert_eq!(resolve(&sources(None, Some(x86.to_owned()), None)), None);
}

#[test]
fn a_single_board_computer_falls_back_to_the_device_tree_model() {
    let info = cpuinfo(&[("0x42", "0x0")]);
    assert_eq!(
        resolve(&sources(
            None,
            Some(info),
            Some("Raspberry Pi 4 Model B Rev 1.2\0")
        ))
        .as_deref(),
        Some("Raspberry Pi 4 Model B Rev 1.2")
    );
}

#[test]
fn every_source_failing_leaves_the_model_unknown() {
    assert_eq!(resolve(&Sources::default()), None);
    let hidden = lscpu(&[("Model name:", "-"), ("BIOS Model name:", " CPU @ 0.0GHz")]);
    assert_eq!(resolve(&sources(Some(hidden), None, Some("\0"))), None);
    assert_eq!(
        resolve(&sources(Some("not json".to_owned()), None, None)),
        None
    );
}

#[test]
fn a_long_model_is_cut_to_the_text_limit() {
    let json = lscpu(&[("Model name:", &"x".repeat(500))]);
    let found = resolve(&sources(Some(json), None, None)).unwrap();
    assert!(found.chars().count() <= MAX_MODEL_CHARS);
}
