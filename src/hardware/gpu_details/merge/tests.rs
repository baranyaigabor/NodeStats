use super::*;
use crate::hardware::gpu_details::model::{GpuVendor, ProcessKind};
use crate::hardware::{SourceState, SourceStatus};

const NVIDIA_PAIR: (u16, u16) = (0x10de, 0x2684);
const AMD_PAIR: (u16, u16) = (0x1002, 0x73bf);
const ADDRESS: &str = "0000:01:00.0";

fn nvml_adapter(address: &str) -> GpuAdapter {
    let mut adapter = GpuAdapter::new(format!("pci:{address}"), GpuVendor::Nvidia, "nvml");
    adapter.pci_address = Some(address.to_owned());
    adapter.vendor_device = Some(NVIDIA_PAIR);
    adapter.temperature_c = Some(54.0);
    adapter.name = Some("NVIDIA GeForce RTX 4090".into());
    adapter
}

fn windows_adapter(luid: &str, pair: (u16, u16)) -> GpuAdapter {
    let mut adapter = GpuAdapter::new(format!("luid:{luid}"), GpuVendor::Nvidia, "windows");
    adapter.vendor_device = Some(pair);
    adapter.utilization_percent = Some(12.0);
    adapter.temperature_c = Some(99.0);
    adapter
}

fn process(pid: u32, adapter: &str, source: &'static str, dedicated: Option<u64>) -> GpuProcess {
    let mut process = GpuProcess::new(pid, adapter, source);
    process.dedicated_bytes = dedicated;
    process
}

fn reading(adapters: Vec<GpuAdapter>, processes: Vec<GpuProcess>) -> Reading {
    Reading {
        adapters,
        processes,
        state: SourceState::ok(),
    }
}

#[test]
fn the_same_pci_address_from_two_sources_is_one_adapter() {
    let mut sysfs = GpuAdapter::new("drm:card0", GpuVendor::Nvidia, "sysfs");
    sysfs.pci_address = Some(ADDRESS.to_owned());
    sysfs.driver = Some("nvidia".into());
    sysfs.temperature_c = Some(10.0);

    let merged = merge(vec![
        reading(vec![nvml_adapter(ADDRESS)], vec![]),
        reading(vec![sysfs], vec![]),
    ]);

    assert_eq!(merged.adapters.len(), 1);
    let adapter = &merged.adapters[0];
    assert_eq!(adapter.id, format!("pci:{ADDRESS}"));
    assert_eq!(adapter.temperature_c, Some(54.0));
    assert_eq!(adapter.driver.as_deref(), Some("nvidia"));
    assert_eq!(adapter.sources, vec!["nvml", "sysfs"]);
}

#[test]
fn a_native_adapter_without_an_address_joins_the_only_adapter_with_the_same_device_id() {
    let merged = merge(vec![
        reading(vec![nvml_adapter(ADDRESS)], vec![]),
        reading(
            vec![windows_adapter("0x0:0x1a2b", NVIDIA_PAIR)],
            vec![process(7, "luid:0x0:0x1a2b", "windows", Some(5))],
        ),
    ]);

    assert_eq!(merged.adapters.len(), 1);
    assert_eq!(merged.adapters[0].utilization_percent, Some(12.0));
    assert_eq!(merged.adapters[0].temperature_c, Some(54.0));
    assert_eq!(merged.processes.len(), 1);
    assert_eq!(merged.processes[0].adapter_id, format!("pci:{ADDRESS}"));
}

#[test]
fn identical_cards_are_never_mixed_up_by_their_device_id() {
    let merged = merge(vec![
        reading(
            vec![nvml_adapter("0000:01:00.0"), nvml_adapter("0000:02:00.0")],
            vec![],
        ),
        reading(
            vec![
                windows_adapter("0x0:0x1", NVIDIA_PAIR),
                windows_adapter("0x0:0x2", NVIDIA_PAIR),
            ],
            vec![],
        ),
    ]);

    assert_eq!(merged.adapters.len(), 4);
}

#[test]
fn different_devices_of_one_vendor_stay_separate() {
    let merged = merge(vec![
        reading(vec![nvml_adapter(ADDRESS)], vec![]),
        reading(vec![windows_adapter("0x0:0x9", (0x10de, 0x1c82))], vec![]),
    ]);

    assert_eq!(merged.adapters.len(), 2);
}

#[test]
fn a_device_id_is_not_enough_when_both_adapters_have_different_addresses() {
    let mut amd = GpuAdapter::new("pci:0000:03:00.0", GpuVendor::Amd, "sysfs");
    amd.pci_address = Some("0000:03:00.0".into());
    amd.vendor_device = Some(AMD_PAIR);
    let mut other = GpuAdapter::new("pci:0000:04:00.0", GpuVendor::Amd, "nvml");
    other.pci_address = Some("0000:04:00.0".into());
    other.vendor_device = Some(AMD_PAIR);

    let merged = merge(vec![
        reading(vec![amd], vec![]),
        reading(vec![other], vec![]),
    ]);

    assert_eq!(merged.adapters.len(), 2);
}

#[test]
fn a_process_seen_by_two_sources_is_one_entry_with_the_union_of_its_figures() {
    let mut from_fdinfo = process(10, &format!("pci:{ADDRESS}"), "fdinfo", None);
    from_fdinfo.shared_bytes = Some(4);
    let mut from_nvml = process(10, &format!("pci:{ADDRESS}"), "nvml", Some(100));
    from_nvml.kind = ProcessKind::Compute;
    from_nvml.memory_status = SourceStatus::Ok;

    let merged = merge(vec![
        reading(vec![nvml_adapter(ADDRESS)], vec![from_nvml]),
        reading(vec![], vec![from_fdinfo]),
    ]);

    assert_eq!(merged.processes.len(), 1);
    let entry = &merged.processes[0];
    assert_eq!(entry.dedicated_bytes, Some(100));
    assert_eq!(entry.shared_bytes, Some(4));
    assert_eq!(entry.kind, ProcessKind::Compute);
    assert_eq!(entry.sources, vec!["fdinfo", "nvml"]);
}

#[test]
fn a_process_of_an_unknown_adapter_joins_the_only_adapter() {
    let merged = merge(vec![
        reading(vec![nvml_adapter(ADDRESS)], vec![]),
        reading(vec![], vec![process(3, UNKNOWN_ADAPTER, "fdinfo", Some(1))]),
    ]);

    assert_eq!(merged.processes[0].adapter_id, format!("pci:{ADDRESS}"));
}

#[test]
fn a_process_of_an_unknown_adapter_stays_unknown_when_several_adapters_exist() {
    let merged = merge(vec![
        reading(
            vec![nvml_adapter("0000:01:00.0"), nvml_adapter("0000:02:00.0")],
            vec![],
        ),
        reading(vec![], vec![process(3, UNKNOWN_ADAPTER, "fdinfo", Some(1))]),
    ]);

    assert_eq!(merged.processes[0].adapter_id, UNKNOWN_ADAPTER);
}

#[test]
fn processes_are_ranked_by_memory_and_bounded() {
    let mut processes: Vec<GpuProcess> = (0..(MAX_PROCESSES as u32 + 10))
        .map(|pid| process(pid, "pci:a", "fdinfo", Some(u64::from(pid))))
        .collect();
    processes.push(process(9999, "pci:a", "fdinfo", None));

    let merged = merge(vec![reading(vec![], processes)]);

    assert_eq!(merged.processes.len(), MAX_PROCESSES);
    assert_eq!(merged.processes[0].pid, MAX_PROCESSES as u32 + 9);
    assert!(
        merged
            .processes
            .windows(2)
            .all(|pair| pair[0].weight() >= pair[1].weight())
    );
}

#[test]
fn adapters_are_bounded() {
    let adapters = (0..(MAX_ADAPTERS + 5))
        .map(|index| {
            let mut adapter =
                GpuAdapter::new(format!("macos:{index}"), GpuVendor::Apple, "ioregistry");
            adapter.vendor_device = None;
            adapter
        })
        .collect();

    let merged = merge(vec![reading(adapters, vec![])]);

    assert_eq!(merged.adapters.len(), MAX_ADAPTERS);
}

#[test]
fn nothing_merges_to_nothing() {
    assert_eq!(merge(Vec::new()), Merged::default());
}
