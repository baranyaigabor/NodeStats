use super::*;
use crate::hardware::SourceStatus;
use model::{GpuVendor, Reading};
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
    reading: Option<Reading>,
    adapters_seen: Arc<Mutex<Vec<usize>>>,
}

impl FakeSource {
    fn boxed(name: &'static str, reading: Reading) -> Box<dyn GpuSource> {
        Self::watched(name, reading, Arc::default())
    }

    fn watched(
        name: &'static str,
        reading: Reading,
        adapters_seen: Arc<Mutex<Vec<usize>>>,
    ) -> Box<dyn GpuSource> {
        Box::new(Self {
            name,
            reading: Some(reading),
            adapters_seen,
        })
    }
}

impl GpuSource for FakeSource {
    fn name(&self) -> &'static str {
        self.name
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
    let section = GpuDetailsSection::with_sources(Vec::new());

    assert_eq!(section.name(), "gpuDetails");
    assert_eq!(section.tier(), Tier::Medium);
    assert!(section.partial());
    assert!(matches!(section.delivery(), Delivery::Always));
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
    let payload = GpuDetailsSection::new().collect(&context()).unwrap();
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
