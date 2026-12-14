//! NVIDIA adapters and their processes through the NVML management library.
//!
//! The library is loaded at run time and stays optional. An agent on a machine without the NVIDIA
//! driver reports the source as `unsupported` and carries on. The library sits behind the
//! [`NvmlApi`] trait, so the mapping to the wire model is tested with a fake that returns
//! recorded readings, including the cases no test machine can produce.

#[cfg(any(target_os = "linux", target_os = "windows"))]
pub(crate) mod native;

use super::{
    model::{Clocks, GpuAdapter, GpuProcess, GpuVendor, Memory, Pcie, ProcessKind, Reading},
    pci,
};
use crate::hardware::{SourceState, SourceStatus, round};

/// The name of this source in the `sources` lists of the section.
pub(crate) const SOURCE: &str = "nvml";

const MILLI: f64 = 1e-3;
const VENDOR_ID_MASK: u32 = 0xffff;
const DEVICE_ID_SHIFT: u32 = 16;
const MAX_PROCESSES_PER_DEVICE: usize = 256;
const DRIVER_NAME: &str = "nvidia";
const PARTIAL_ACCESS: &str = "this account may not read";

/// Why the library could not deliver a snapshot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum NvmlFailure {
    /// The library or the driver is not installed or not loaded.
    Missing(String),
    /// The driver refuses this account.
    Denied(String),
    /// Anything else.
    Failed(String),
}

/// One process of a device as NVML lists it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NvmlProcess {
    pub(crate) pid: u32,
    pub(crate) kind: ProcessKind,
    /// `None` when the driver does not report per process memory, as under WDDM.
    pub(crate) memory_bytes: Option<u64>,
}

/// Everything NVML reports for one device. A field the device or the account cannot read is
/// `None`, and its name is in `denied_fields` when the cause is a refusal.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct NvmlDevice {
    pub(crate) index: u32,
    pub(crate) name: Option<String>,
    pub(crate) pci_bus_id: Option<String>,
    pub(crate) pci_device_id: Option<u32>,
    pub(crate) memory_total_bytes: Option<u64>,
    pub(crate) memory_used_bytes: Option<u64>,
    pub(crate) gpu_percent: Option<u32>,
    pub(crate) memory_controller_percent: Option<u32>,
    pub(crate) encoder_percent: Option<u32>,
    pub(crate) decoder_percent: Option<u32>,
    pub(crate) temperature_c: Option<u32>,
    pub(crate) power_milliwatts: Option<u32>,
    pub(crate) power_limit_milliwatts: Option<u32>,
    pub(crate) fan_percent: Option<u32>,
    pub(crate) graphics_mhz: Option<u32>,
    pub(crate) memory_mhz: Option<u32>,
    pub(crate) pcie_generation: Option<u32>,
    pub(crate) pcie_width: Option<u32>,
    pub(crate) pcie_max_generation: Option<u32>,
    pub(crate) pcie_max_width: Option<u32>,
    pub(crate) processes: Vec<NvmlProcess>,
    pub(crate) denied_fields: Vec<&'static str>,
}

/// One reading of the whole library.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct NvmlSnapshot {
    pub(crate) driver_version: Option<String>,
    pub(crate) devices: Vec<NvmlDevice>,
}

/// The part of NVML the section needs.
pub(crate) trait NvmlApi: Send {
    /// Reads every device.
    fn read(&mut self) -> Result<NvmlSnapshot, NvmlFailure>;
}

/// Reads the library and maps the result to the wire model.
pub(crate) fn read(api: &mut dyn NvmlApi) -> Reading {
    match api.read() {
        Ok(snapshot) => map_snapshot(&snapshot),
        Err(NvmlFailure::Missing(reason)) => Reading::nothing(SourceState::unsupported(reason)),
        Err(NvmlFailure::Denied(reason)) => Reading::nothing(SourceState::denied(reason)),
        Err(NvmlFailure::Failed(reason)) => Reading::nothing(SourceState::unknown(reason)),
    }
}

fn map_snapshot(snapshot: &NvmlSnapshot) -> Reading {
    let mut adapters = Vec::new();
    let mut processes = Vec::new();
    for device in &snapshot.devices {
        let adapter = adapter(device, snapshot.driver_version.as_deref());
        processes.extend(
            device
                .processes
                .iter()
                .take(MAX_PROCESSES_PER_DEVICE)
                .map(|process| {
                    let mut entry = GpuProcess::new(process.pid, adapter.id.clone(), SOURCE);
                    entry.kind = process.kind;
                    entry.dedicated_bytes = process.memory_bytes;
                    entry.memory_status = if process.memory_bytes.is_some() {
                        SourceStatus::Ok
                    } else {
                        SourceStatus::Unsupported
                    };
                    entry
                }),
        );
        adapters.push(adapter);
    }
    Reading {
        adapters,
        processes,
        state: SourceState::ok(),
    }
}

fn adapter(device: &NvmlDevice, driver_version: Option<&str>) -> GpuAdapter {
    let pci_address = device.pci_bus_id.as_deref().and_then(pci::normalize);
    let id = pci_address
        .as_ref()
        .map_or_else(|| format!("nvml:{}", device.index), |a| format!("pci:{a}"));
    let mut adapter = GpuAdapter::new(id, GpuVendor::Nvidia, SOURCE);
    adapter.name = device.name.clone();
    adapter.pci_address = pci_address;
    adapter.driver = Some(DRIVER_NAME.into());
    adapter.driver_version = driver_version.map(str::to_owned);
    adapter.vendor_device = device.pci_device_id.map(|combined| {
        (
            (combined & VENDOR_ID_MASK) as u16,
            (combined >> DEVICE_ID_SHIFT) as u16,
        )
    });
    let memory = Memory {
        dedicated_total_bytes: device.memory_total_bytes,
        dedicated_used_bytes: device.memory_used_bytes,
        ..Memory::default()
    };
    adapter.memory = (!memory.is_empty()).then_some(memory);
    adapter.utilization_percent = device.gpu_percent.map(f64::from);
    adapter.memory_controller_percent = device.memory_controller_percent.map(f64::from);
    adapter.encoder_percent = device.encoder_percent.map(f64::from);
    adapter.decoder_percent = device.decoder_percent.map(f64::from);
    adapter.temperature_c = device.temperature_c.map(f64::from);
    adapter.power_w = device.power_milliwatts.map(milliwatts_to_watts);
    adapter.power_limit_w = device.power_limit_milliwatts.map(milliwatts_to_watts);
    adapter.fan_percent = device.fan_percent.map(f64::from);
    let clocks = Clocks {
        graphics_mhz: device.graphics_mhz,
        memory_mhz: device.memory_mhz,
    };
    adapter.clocks = (!clocks.is_empty()).then_some(clocks);
    let pcie = Pcie {
        generation: small(device.pcie_generation),
        width: small(device.pcie_width),
        max_generation: small(device.pcie_max_generation),
        max_width: small(device.pcie_max_width),
    };
    adapter.pcie = (!pcie.is_empty()).then_some(pcie);
    mark_partial_access(&mut adapter, &device.denied_fields);
    adapter
}

fn mark_partial_access(adapter: &mut GpuAdapter, denied_fields: &[&'static str]) {
    if denied_fields.is_empty() {
        return;
    }
    adapter.reason = Some(format!("{PARTIAL_ACCESS}: {}", denied_fields.join(", ")));
    if !adapter.has_readings() {
        adapter.status = SourceStatus::Denied;
    }
}

fn milliwatts_to_watts(milliwatts: u32) -> f64 {
    round(f64::from(milliwatts) * MILLI, 1)
}

fn small(value: Option<u32>) -> Option<u8> {
    value.and_then(|value| u8::try_from(value).ok())
}

#[cfg(test)]
mod tests;
