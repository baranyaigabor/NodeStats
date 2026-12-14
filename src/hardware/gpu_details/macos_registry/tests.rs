use super::*;
use crate::hardware::SourceStatus;

const APPLE_SILICON: &str = include_str!("fixtures/m5-pro-idle.plist");

fn dictionaries(xml: &str) -> Vec<Dictionary> {
    Value::from_reader_xml(xml.as_bytes())
        .unwrap()
        .into_array()
        .unwrap()
        .into_iter()
        .filter_map(Value::into_dictionary)
        .collect()
}

fn dictionary(entries: &[(&str, Value)]) -> Dictionary {
    let mut dictionary = Dictionary::new();
    for (key, value) in entries {
        dictionary.insert((*key).into(), value.clone());
    }
    dictionary
}

fn int(value: i64) -> Value {
    Value::Integer(value.into())
}

#[test]
fn a_real_apple_silicon_capture_reports_unified_memory_and_cores() {
    let reading = from_dictionaries(&dictionaries(APPLE_SILICON));
    assert_eq!(reading.state, SourceState::ok());
    let [adapter] = reading.adapters.as_slice() else {
        panic!("one adapter expected");
    };
    assert_eq!(adapter.id, "macos:0");
    assert_eq!(adapter.vendor, GpuVendor::Apple);
    assert_eq!(adapter.name.as_deref(), Some("Apple M5 Pro"));
    assert_eq!(adapter.driver.as_deref(), Some("com.apple.AGXG17X"));
    assert_eq!(adapter.core_count, Some(20));
    assert_eq!(
        adapter.utilization_percent,
        Some(0.0),
        "an idle GPU is a real zero"
    );
    let memory = adapter.memory.unwrap();
    assert_eq!(memory.shared_used_bytes, Some(1_045_790_720));
    assert_eq!(memory.dedicated_total_bytes, None);
}

#[test]
fn an_amd_adapter_of_an_intel_mac_reports_its_own_video_memory() {
    let statistics = dictionary(&[
        ("Device Utilization %", int(35)),
        ("vramUsedBytes", int(1_000)),
        ("vramFreeBytes", int(3_000)),
    ]);
    let reading = from_dictionaries(&[dictionary(&[
        ("model", Value::String("AMD Radeon Pro 5500M".into())),
        ("PerformanceStatistics", Value::Dictionary(statistics)),
    ])]);
    let adapter = &reading.adapters[0];
    assert_eq!(adapter.vendor, GpuVendor::Amd);
    assert_eq!(adapter.utilization_percent, Some(35.0));
    let memory = adapter.memory.unwrap();
    assert_eq!(memory.dedicated_used_bytes, Some(1_000));
    assert_eq!(memory.dedicated_total_bytes, Some(4_000));
}

#[test]
fn missing_statistics_and_bad_values_leave_the_fields_absent() {
    let statistics = dictionary(&[("Device Utilization %", int(400))]);
    let reading = from_dictionaries(&[
        dictionary(&[("model", Value::String("Mystery GPU".into()))]),
        dictionary(&[("PerformanceStatistics", Value::Dictionary(statistics))]),
    ]);
    assert_eq!(reading.adapters[0].vendor, GpuVendor::Other);
    assert_eq!(reading.adapters[0].utilization_percent, None);
    assert_eq!(reading.adapters[1].name, None);
    assert_eq!(reading.adapters[1].utilization_percent, None);
}

#[test]
fn a_mac_without_an_accelerator_is_unsupported() {
    let reading = from_dictionaries(&[]);
    assert_eq!(reading.state.status, SourceStatus::Unsupported);
}

#[test]
fn reading_the_real_registry_never_fails() {
    let reading = read();
    assert!(matches!(
        reading.state.status,
        SourceStatus::Ok | SourceStatus::Unsupported
    ));
}
