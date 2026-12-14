use super::*;

struct FakeNvml(Option<Result<NvmlSnapshot, NvmlFailure>>);

impl NvmlApi for FakeNvml {
    fn read(&mut self) -> Result<NvmlSnapshot, NvmlFailure> {
        self.0.take().expect("the fake answers once")
    }
}

fn read_fake(outcome: Result<NvmlSnapshot, NvmlFailure>) -> Reading {
    read(&mut FakeNvml(Some(outcome)))
}

fn full_device() -> NvmlDevice {
    NvmlDevice {
        index: 0,
        name: Some("NVIDIA GeForce RTX 4090".into()),
        pci_bus_id: Some("00000000:01:00.0".into()),
        pci_device_id: Some(0x2684_10de),
        memory_total_bytes: Some(25_757_220_864),
        memory_used_bytes: Some(2_147_483_648),
        gpu_percent: Some(37),
        memory_controller_percent: Some(12),
        encoder_percent: Some(0),
        decoder_percent: Some(8),
        temperature_c: Some(54),
        power_milliwatts: Some(285_540),
        power_limit_milliwatts: Some(450_000),
        fan_percent: Some(41),
        graphics_mhz: Some(2520),
        memory_mhz: Some(10_501),
        pcie_generation: Some(4),
        pcie_width: Some(16),
        pcie_max_generation: Some(4),
        pcie_max_width: Some(16),
        processes: vec![
            NvmlProcess {
                pid: 4242,
                kind: ProcessKind::Compute,
                memory_bytes: Some(1_073_741_824),
            },
            NvmlProcess {
                pid: 99,
                kind: ProcessKind::Graphics,
                memory_bytes: None,
            },
        ],
        denied_fields: Vec::new(),
    }
}

fn snapshot(devices: Vec<NvmlDevice>) -> NvmlSnapshot {
    NvmlSnapshot {
        driver_version: Some("550.54.14".into()),
        devices,
    }
}

#[test]
fn a_full_device_maps_every_field_and_unit() {
    let reading = read_fake(Ok(snapshot(vec![full_device()])));
    assert_eq!(reading.state, SourceState::ok());
    let [adapter] = reading.adapters.as_slice() else {
        panic!("one adapter expected");
    };
    assert_eq!(adapter.id, "pci:0000:01:00.0");
    assert_eq!(adapter.vendor, GpuVendor::Nvidia);
    assert_eq!(adapter.name.as_deref(), Some("NVIDIA GeForce RTX 4090"));
    assert_eq!(adapter.pci_address.as_deref(), Some("0000:01:00.0"));
    assert_eq!(adapter.driver.as_deref(), Some("nvidia"));
    assert_eq!(adapter.driver_version.as_deref(), Some("550.54.14"));
    assert_eq!(adapter.vendor_device, Some((0x10de, 0x2684)));
    assert_eq!(adapter.sources, ["nvml"]);
    let memory = adapter.memory.unwrap();
    assert_eq!(memory.dedicated_total_bytes, Some(25_757_220_864));
    assert_eq!(memory.dedicated_used_bytes, Some(2_147_483_648));
    assert_eq!(memory.shared_total_bytes, None);
    assert_eq!(adapter.utilization_percent, Some(37.0));
    assert_eq!(adapter.memory_controller_percent, Some(12.0));
    assert_eq!(
        adapter.encoder_percent,
        Some(0.0),
        "a real zero stays a number"
    );
    assert_eq!(adapter.decoder_percent, Some(8.0));
    assert_eq!(adapter.temperature_c, Some(54.0));
    assert_eq!(adapter.power_w, Some(285.5));
    assert_eq!(adapter.power_limit_w, Some(450.0));
    assert_eq!(adapter.fan_percent, Some(41.0));
    let clocks = adapter.clocks.unwrap();
    assert_eq!(
        (clocks.graphics_mhz, clocks.memory_mhz),
        (Some(2520), Some(10_501))
    );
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
    assert_eq!(adapter.status, SourceStatus::Ok);
    assert_eq!(adapter.reason, None);
}

#[test]
fn processes_keep_their_kind_and_an_unavailable_memory_is_not_zero() {
    let reading = read_fake(Ok(snapshot(vec![full_device()])));
    let [compute, graphics] = reading.processes.as_slice() else {
        panic!("two processes expected");
    };
    assert_eq!(compute.pid, 4242);
    assert_eq!(compute.kind, ProcessKind::Compute);
    assert_eq!(compute.dedicated_bytes, Some(1_073_741_824));
    assert_eq!(compute.memory_status, SourceStatus::Ok);
    assert_eq!(compute.adapter_id, "pci:0000:01:00.0");
    assert_eq!(graphics.kind, ProcessKind::Graphics);
    assert_eq!(graphics.dedicated_bytes, None);
    assert_eq!(graphics.memory_status, SourceStatus::Unsupported);
}

#[test]
fn several_devices_become_several_adapters_with_their_own_processes() {
    let mut second = full_device();
    second.index = 1;
    second.pci_bus_id = Some("00000000:02:00.0".into());
    second.processes = vec![NvmlProcess {
        pid: 7,
        kind: ProcessKind::Compute,
        memory_bytes: Some(1),
    }];
    let reading = read_fake(Ok(snapshot(vec![full_device(), second])));
    let ids: Vec<_> = reading.adapters.iter().map(|a| a.id.as_str()).collect();
    assert_eq!(ids, ["pci:0000:01:00.0", "pci:0000:02:00.0"]);
    assert_eq!(
        reading.processes.last().unwrap().adapter_id,
        "pci:0000:02:00.0"
    );
}

#[test]
fn refused_fields_are_named_and_the_rest_is_kept() {
    let mut device = full_device();
    device.temperature_c = None;
    device.power_milliwatts = None;
    device.denied_fields = vec!["temperatureC", "powerW"];
    let adapter = &read_fake(Ok(snapshot(vec![device]))).adapters[0];
    assert_eq!(adapter.status, SourceStatus::Ok);
    assert_eq!(adapter.temperature_c, None);
    assert_eq!(adapter.utilization_percent, Some(37.0));
    assert_eq!(
        adapter.reason.as_deref(),
        Some("this account may not read: temperatureC, powerW")
    );
}

#[test]
fn a_device_that_refuses_everything_is_denied() {
    let device = NvmlDevice {
        index: 3,
        denied_fields: vec!["memory", "utilizationPercent"],
        ..NvmlDevice::default()
    };
    let adapter = &read_fake(Ok(snapshot(vec![device]))).adapters[0];
    assert_eq!(adapter.id, "nvml:3");
    assert_eq!(adapter.status, SourceStatus::Denied);
    assert!(!adapter.has_readings());
}

#[test]
fn a_missing_library_is_unsupported_and_never_an_error() {
    let reading = read_fake(Err(NvmlFailure::Missing(
        "the library is not installed".into(),
    )));
    assert!(reading.adapters.is_empty() && reading.processes.is_empty());
    assert_eq!(reading.state.status, SourceStatus::Unsupported);
}

#[test]
fn a_refusal_and_a_failure_keep_their_status() {
    assert_eq!(
        read_fake(Err(NvmlFailure::Denied("no".into())))
            .state
            .status,
        SourceStatus::Denied
    );
    assert_eq!(
        read_fake(Err(NvmlFailure::Failed("boom".into())))
            .state
            .status,
        SourceStatus::Unknown
    );
}

#[test]
fn a_machine_with_the_driver_but_no_device_is_ok_and_empty() {
    let reading = read_fake(Ok(snapshot(Vec::new())));
    assert_eq!(reading.state, SourceState::ok());
    assert!(reading.adapters.is_empty());
}

#[test]
fn the_process_list_of_one_device_is_bounded() {
    let mut device = full_device();
    device.processes = (0..MAX_PROCESSES_PER_DEVICE as u32 + 40)
        .map(|pid| NvmlProcess {
            pid,
            kind: ProcessKind::Compute,
            memory_bytes: Some(1),
        })
        .collect();
    let reading = read_fake(Ok(snapshot(vec![device])));
    assert_eq!(reading.processes.len(), MAX_PROCESSES_PER_DEVICE);
}
