use super::*;
use crate::hardware::{SourceStatus, golden::assert_golden};
use model::{Clocks, GpuVendor, Memory, Pcie, ProcessKind, Reading};
use nvml::{NvmlApi, NvmlFailure, NvmlSnapshot};
use sources::NvmlSource;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

struct MissingNvml;

impl NvmlApi for MissingNvml {
    fn read(&mut self) -> Result<NvmlSnapshot, NvmlFailure> {
        Err(NvmlFailure::Missing(
            "the NVIDIA library is not installed".into(),
        ))
    }
}

struct FakeSource {
    name: &'static str,
    lists_processes: bool,
    reading: Option<Reading>,
    adapters_seen: Arc<Mutex<Vec<usize>>>,
}

impl FakeSource {
    fn boxed(name: &'static str, reading: Reading) -> Box<dyn GpuSource> {
        Self::watched(name, reading, Arc::default())
    }

    fn without_processes(name: &'static str, reading: Reading) -> Box<dyn GpuSource> {
        Box::new(Self {
            name,
            lists_processes: false,
            reading: Some(reading),
            adapters_seen: Arc::default(),
        })
    }

    fn watched(
        name: &'static str,
        reading: Reading,
        adapters_seen: Arc<Mutex<Vec<usize>>>,
    ) -> Box<dyn GpuSource> {
        Box::new(Self {
            name,
            lists_processes: true,
            reading: Some(reading),
            adapters_seen,
        })
    }
}

impl GpuSource for FakeSource {
    fn name(&self) -> &'static str {
        self.name
    }

    fn lists_processes(&self) -> bool {
        self.lists_processes
    }

    fn read(&mut self, found: &[GpuAdapter]) -> model::Reading {
        self.adapters_seen.lock().unwrap().push(found.len());
        self.reading.take().expect("the fake answers once")
    }
}

fn context() -> Context {
    Context {
        interval: Duration::from_secs(10),
    }
}

fn adapter(address: &str, source: &'static str) -> GpuAdapter {
    let mut adapter = GpuAdapter::new(format!("pci:{address}"), GpuVendor::Amd, source);
    adapter.pci_address = Some(address.to_owned());
    adapter
}

fn found(adapters: Vec<GpuAdapter>, processes: Vec<GpuProcess>) -> Reading {
    Reading {
        adapters,
        processes,
        state: SourceState::ok(),
    }
}

fn payload_of(sources: Vec<Box<dyn GpuSource>>) -> Value {
    GpuDetailsSection::with_sources(sources)
        .collect(&context())
        .expect("the section always answers")
}

#[test]
fn the_provider_is_a_medium_partial_section_that_is_always_delivered() {
    let section =
        GpuDetailsSection::with_sources(vec![FakeSource::boxed("nvml", found(vec![], vec![]))]);

    assert_eq!(section.name(), "gpuDetails");
    assert_eq!(section.tier(), Tier::Medium);
    assert!(section.partial());
    assert!(matches!(section.delivery(), Delivery::Always));
}

#[test]
fn a_platform_without_a_process_source_is_complete_and_says_so() {
    let section = GpuDetailsSection::with_sources(vec![FakeSource::without_processes(
        "ioregistry",
        found(vec![adapter("0000:00:02.0", "ioregistry")], vec![]),
    )]);
    assert!(!section.partial());
    let payload = payload_of(vec![FakeSource::without_processes(
        "ioregistry",
        found(vec![], vec![]),
    )]);
    assert_eq!(payload["processSource"], "unsupported");
    assert!(payload["processes"].as_array().unwrap().is_empty());
}

#[test]
fn a_platform_with_a_process_source_is_a_bounded_sample() {
    let payload = payload_of(vec![
        FakeSource::without_processes("sysfs", found(vec![], vec![])),
        FakeSource::boxed("fdinfo", found(vec![], vec![])),
    ]);
    assert_eq!(payload["processSource"], "available");
}

#[test]
fn the_payload_has_no_key_that_the_registry_metadata_replaces() {
    let payload = payload_of(vec![FakeSource::boxed("nvml", found(vec![], vec![]))]);
    let object = payload.as_object().unwrap();

    for reserved in ["tier", "status", "collectedAt", "partial", "intervalMs"] {
        assert!(!object.contains_key(reserved), "{reserved}");
    }
    assert!(object["adapters"].as_array().unwrap().is_empty());
    assert!(object["processes"].as_array().unwrap().is_empty());
}

#[test]
fn every_source_reports_its_own_status_even_when_it_found_nothing() {
    let payload = payload_of(vec![
        FakeSource::boxed(
            "nvml",
            Reading::nothing(SourceState::unsupported(
                "the NVIDIA library is not installed",
            )),
        ),
        FakeSource::boxed(
            "fdinfo",
            Reading::nothing(SourceState::denied(
                "other users' processes are not readable",
            )),
        ),
        FakeSource::boxed(
            "sysfs",
            found(vec![adapter("0000:03:00.0", "sysfs")], vec![]),
        ),
    ]);

    assert_eq!(payload["sources"]["nvml"]["status"], "unsupported");
    assert_eq!(payload["sources"]["fdinfo"]["status"], "denied");
    assert_eq!(payload["sources"]["sysfs"]["status"], "ok");
    assert_eq!(payload["adapters"].as_array().unwrap().len(), 1);
}

#[test]
fn a_later_source_sees_the_adapters_of_the_earlier_ones() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sources = vec![
        FakeSource::watched(
            "sysfs",
            found(vec![adapter("0000:03:00.0", "sysfs")], vec![]),
            Arc::clone(&seen),
        ),
        FakeSource::watched("fdinfo", found(vec![], vec![]), Arc::clone(&seen)),
    ];

    payload_of(sources);

    assert_eq!(*seen.lock().unwrap(), vec![0, 1]);
}

#[test]
fn processes_get_their_names_and_a_vanished_process_keeps_only_its_id() {
    let mut vanished = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("--help")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let vanished_pid = vanished.id();
    vanished.wait().unwrap();
    let alive = GpuProcess::new(std::process::id(), "pci:0000:03:00.0", "fdinfo");
    let gone = GpuProcess::new(vanished_pid, "pci:0000:03:00.0", "fdinfo");

    let payload = payload_of(vec![FakeSource::boxed(
        "fdinfo",
        found(vec![adapter("0000:03:00.0", "sysfs")], vec![alive, gone]),
    )]);

    let processes = payload["processes"].as_array().unwrap();
    let named = processes
        .iter()
        .find(|process| process["pid"] == std::process::id())
        .unwrap();
    let unnamed = processes
        .iter()
        .find(|process| process["pid"] == vanished_pid)
        .unwrap();
    assert!(named["name"].as_str().is_some_and(|name| !name.is_empty()));
    assert!(unnamed.get("name").is_none());
}

#[test]
fn a_name_reported_by_the_source_is_kept() {
    let mut process = GpuProcess::new(std::process::id(), "pci:0000:03:00.0", "nvml");
    process.name = Some("reported".into());
    process.memory_status = SourceStatus::Ok;

    let payload = payload_of(vec![FakeSource::boxed(
        "nvml",
        found(vec![], vec![process]),
    )]);

    assert_eq!(payload["processes"][0]["name"], "reported");
}

#[test]
fn collecting_on_this_machine_yields_an_object_with_a_state_per_source() {
    let payload = GpuDetailsSection::with_sources(platform_sources())
        .collect(&context())
        .unwrap();
    let object = payload.as_object().unwrap();

    assert!(object["adapters"].is_array());
    assert!(object["processes"].is_array());
    assert!(object["sources"].is_object());
    assert!(serde_json::to_vec(&payload).unwrap().len() < 256 * 1024);
}

#[test]
fn a_machine_without_the_nvidia_library_reports_the_nvml_source_as_unsupported() {
    let payload = payload_of(vec![Box::new(NvmlSource::new(Box::new(MissingNvml)))]);

    assert_eq!(payload["sources"]["nvml"]["status"], "unsupported");
    assert!(payload["adapters"].as_array().unwrap().is_empty());
}

const GIB: u64 = 1024 * 1024 * 1024;
const GONE_PID: u32 = 4_200_000_001;

fn rtx_from_nvml() -> GpuAdapter {
    let mut adapter = GpuAdapter::new("pci:0000:01:00.0", GpuVendor::Nvidia, "nvml");
    adapter.pci_address = Some("0000:01:00.0".into());
    adapter.vendor_device = Some((0x10de, 0x2684));
    adapter.name = Some("NVIDIA GeForce RTX 4090".into());
    adapter.driver = Some("nvidia".into());
    adapter.driver_version = Some("550.54.14".into());
    adapter.memory = Some(Memory {
        dedicated_total_bytes: Some(24 * GIB),
        dedicated_used_bytes: Some(2 * GIB),
        ..Memory::default()
    });
    adapter.utilization_percent = Some(37.0);
    adapter.memory_controller_percent = Some(12.0);
    adapter.encoder_percent = Some(0.0);
    adapter.decoder_percent = Some(8.0);
    adapter.temperature_c = Some(54.0);
    adapter.power_w = Some(285.54);
    adapter.power_limit_w = Some(450.0);
    adapter.fan_percent = Some(41.0);
    adapter.clocks = Some(Clocks {
        graphics_mhz: Some(2520),
        memory_mhz: Some(10_501),
    });
    adapter.pcie = Some(Pcie {
        generation: Some(4),
        width: Some(16),
        max_generation: Some(4),
        max_width: Some(16),
    });
    adapter
}

fn rtx_from_sysfs() -> GpuAdapter {
    let mut adapter = GpuAdapter::new("pci:0000:01:00.0", GpuVendor::Nvidia, "sysfs");
    adapter.pci_address = Some("0000:01:00.0".into());
    adapter.vendor_device = Some((0x10de, 0x2684));
    adapter.driver = Some("nvidia".into());
    adapter
}

fn integrated_amd() -> GpuAdapter {
    let mut adapter = GpuAdapter::new("pci:0000:06:00.0", GpuVendor::Amd, "sysfs");
    adapter.pci_address = Some("0000:06:00.0".into());
    adapter.vendor_device = Some((0x1002, 0x164e));
    adapter.driver = Some("amdgpu".into());
    adapter.memory = Some(Memory {
        dedicated_total_bytes: Some(GIB / 2),
        dedicated_used_bytes: Some(GIB / 4),
        shared_total_bytes: Some(15 * GIB),
        shared_used_bytes: Some(GIB),
    });
    adapter.utilization_percent = Some(3.0);
    adapter.temperature_c = Some(47.0);
    adapter.reason = Some("may not read: fan".into());
    adapter
}

#[test]
fn process_names_on_macos_follow_the_task_sharing_opt_in() {
    use crate::policy::{self, EntryPoint, Flags};
    let (_dir, closed) = policy::testing::handle(EntryPoint::Host, Flags::default());
    assert_eq!(
        GpuDetailsSection::new(&closed).names_allowed(),
        !cfg!(target_os = "macos")
    );
    let (_dir, shared) = policy::testing::handle(
        EntryPoint::Host,
        Flags {
            allow_task_management: true,
            ..Flags::default()
        },
    );
    assert!(GpuDetailsSection::new(&shared).names_allowed());
}

fn compute_process() -> GpuProcess {
    let mut process = GpuProcess::new(4242, "pci:0000:01:00.0", "nvml");
    process.kind = ProcessKind::Compute;
    process.memory_status = SourceStatus::Ok;
    process.name = Some("python3".into());
    process.dedicated_bytes = Some(GIB);
    process
}

fn graphics_process_without_memory() -> GpuProcess {
    let mut process = GpuProcess::new(99, "pci:0000:01:00.0", "nvml");
    process.kind = ProcessKind::Graphics;
    process.memory_status = SourceStatus::Unsupported;
    process.name = Some("Xorg".into());
    process
}

fn desktop_process() -> GpuProcess {
    let mut process = GpuProcess::new(GONE_PID, "pci:0000:06:00.0", "fdinfo");
    process.memory_status = SourceStatus::Ok;
    process.dedicated_bytes = Some(64 * 1024 * 1024);
    process.shared_bytes = Some(256 * 1024 * 1024);
    process
}

#[test]
fn the_golden_payload_of_two_adapters_from_three_sources_is_stable() {
    let payload = payload_of(vec![
        FakeSource::boxed(
            "nvml",
            found(
                vec![rtx_from_nvml()],
                vec![compute_process(), graphics_process_without_memory()],
            ),
        ),
        FakeSource::boxed(
            "sysfs",
            found(vec![rtx_from_sysfs(), integrated_amd()], vec![]),
        ),
        FakeSource::boxed(
            "fdinfo",
            Reading {
                adapters: Vec::new(),
                processes: vec![desktop_process()],
                state: SourceState::because(
                    SourceStatus::Ok,
                    "may not read the processes of other users",
                ),
            },
        ),
    ]);

    assert_golden!("gpu-details-two-adapters", &payload);
}

#[test]
fn the_golden_payload_without_the_vendor_library_is_stable() {
    let payload = payload_of(vec![
        FakeSource::boxed(
            "nvml",
            Reading::nothing(SourceState::unsupported(
                "the NVIDIA library is not installed",
            )),
        ),
        FakeSource::boxed("sysfs", found(vec![integrated_amd()], vec![])),
        FakeSource::boxed(
            "fdinfo",
            Reading::nothing(SourceState::denied("the process directory is not readable")),
        ),
    ]);

    assert_golden!("gpu-details-no-vendor-library", &payload);
}
