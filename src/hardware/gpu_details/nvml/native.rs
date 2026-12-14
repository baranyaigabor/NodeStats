//! The real NVML library, loaded at run time by `nvml-wrapper`.
//!
//! Initialization is attempted again only after [`RETRY_DELAY`] when it failed, so an agent on a
//! machine without the NVIDIA driver pays for one failed library lookup every few minutes.

use super::{NvmlApi, NvmlDevice, NvmlFailure, NvmlProcess, NvmlSnapshot};
use crate::hardware::gpu_details::model::ProcessKind;
use nvml_wrapper::{
    Device, Nvml,
    enum_wrappers::device::{Clock, TemperatureSensor},
    enums::device::UsedGpuMemory,
    error::NvmlError,
    struct_wrappers::device::ProcessInfo,
};
use std::time::{Duration, Instant};

/// How long a failed initialization is remembered.
const RETRY_DELAY: Duration = Duration::from_secs(300);
/// The most devices one reading covers.
const MAX_DEVICES: u32 = 16;
const FIRST_FAN: u32 = 0;
const LIBRARY_MISSING: &str = "the NVIDIA management library is not installed";
const DRIVER_MISSING: &str = "the NVIDIA driver is not loaded";
const INIT_REFUSED: &str = "the NVIDIA driver refuses this account";

/// The NVML library of this machine.
pub(crate) struct NativeNvml {
    library: Option<Nvml>,
    failure: Option<(Instant, NvmlFailure)>,
}

impl NativeNvml {
    /// A reader that loads the library on the first read.
    pub(crate) fn new() -> Self {
        Self {
            library: None,
            failure: None,
        }
    }

    fn library(&mut self) -> Result<&Nvml, NvmlFailure> {
        if self.library.is_none() {
            if let Some((failed_at, failure)) = &self.failure
                && failed_at.elapsed() < RETRY_DELAY
            {
                return Err(failure.clone());
            }
            match Nvml::init() {
                Ok(library) => {
                    self.failure = None;
                    self.library = Some(library);
                }
                Err(error) => {
                    let failure = classify_init(&error);
                    self.failure = Some((Instant::now(), failure.clone()));
                    return Err(failure);
                }
            }
        }
        self.library
            .as_ref()
            .ok_or_else(|| NvmlFailure::Failed("the NVIDIA library is not initialized".into()))
    }
}

impl NvmlApi for NativeNvml {
    fn read(&mut self) -> Result<NvmlSnapshot, NvmlFailure> {
        let library = self.library()?;
        let count = library
            .device_count()
            .map_err(|error| NvmlFailure::Failed(error.to_string()))?
            .min(MAX_DEVICES);
        let devices = (0..count)
            .filter_map(|index| {
                library
                    .device_by_index(index)
                    .ok()
                    .map(|device| read_device(index, &device))
            })
            .collect();
        Ok(NvmlSnapshot {
            driver_version: library.sys_driver_version().ok(),
            devices,
        })
    }
}

fn classify_init(error: &NvmlError) -> NvmlFailure {
    match error {
        NvmlError::LibloadingError(_) | NvmlError::FailedToLoadSymbol(_) => {
            NvmlFailure::Missing(LIBRARY_MISSING.into())
        }
        NvmlError::DriverNotLoaded => NvmlFailure::Missing(DRIVER_MISSING.into()),
        NvmlError::NoPermission => NvmlFailure::Denied(INIT_REFUSED.into()),
        other => NvmlFailure::Failed(other.to_string()),
    }
}

/// Collects the fields of one device and remembers which ones the driver refused.
#[derive(Default)]
struct Fields {
    denied: Vec<&'static str>,
}

impl Fields {
    fn get<T>(&mut self, name: &'static str, result: Result<T, NvmlError>) -> Option<T> {
        match result {
            Ok(value) => Some(value),
            Err(NvmlError::NoPermission) => {
                if !self.denied.contains(&name) {
                    self.denied.push(name);
                }
                None
            }
            Err(_) => None,
        }
    }
}

fn read_device(index: u32, device: &Device<'_>) -> NvmlDevice {
    let mut fields = Fields::default();
    let pci = fields.get("pci", device.pci_info());
    let memory = fields.get("memory", device.memory_info());
    let utilization = fields.get("utilizationPercent", device.utilization_rates());
    let encoder = fields.get("encoderPercent", device.encoder_utilization());
    let decoder = fields.get("decoderPercent", device.decoder_utilization());
    NvmlDevice {
        index,
        name: fields.get("name", device.name()),
        pci_bus_id: pci.as_ref().map(|info| info.bus_id.clone()),
        pci_device_id: pci.as_ref().map(|info| info.pci_device_id),
        memory_total_bytes: memory.as_ref().map(|info| info.total),
        memory_used_bytes: memory.as_ref().map(|info| info.used),
        gpu_percent: utilization.as_ref().map(|rates| rates.gpu),
        memory_controller_percent: utilization.as_ref().map(|rates| rates.memory),
        encoder_percent: encoder.map(|info| info.utilization),
        decoder_percent: decoder.map(|info| info.utilization),
        temperature_c: fields.get("temperatureC", device.temperature(TemperatureSensor::Gpu)),
        power_milliwatts: fields.get("powerW", device.power_usage()),
        power_limit_milliwatts: fields.get("powerLimitW", device.enforced_power_limit()),
        fan_percent: fields.get("fanPercent", device.fan_speed(FIRST_FAN)),
        graphics_mhz: fields.get("clocks", device.clock_info(Clock::Graphics)),
        memory_mhz: fields.get("clocks", device.clock_info(Clock::Memory)),
        pcie_generation: fields.get("pcie", device.current_pcie_link_gen()),
        pcie_width: fields.get("pcie", device.current_pcie_link_width()),
        pcie_max_generation: fields.get("pcie", device.max_pcie_link_gen()),
        pcie_max_width: fields.get("pcie", device.max_pcie_link_width()),
        processes: processes(&mut fields, device),
        denied_fields: fields.denied,
    }
}

fn processes(fields: &mut Fields, device: &Device<'_>) -> Vec<NvmlProcess> {
    let compute = fields
        .get("processes", device.running_compute_processes())
        .unwrap_or_default();
    let graphics = fields
        .get("processes", device.running_graphics_processes())
        .unwrap_or_default();
    compute
        .into_iter()
        .map(|info| process(info, ProcessKind::Compute))
        .chain(
            graphics
                .into_iter()
                .map(|info| process(info, ProcessKind::Graphics)),
        )
        .collect()
}

fn process(info: ProcessInfo, kind: ProcessKind) -> NvmlProcess {
    NvmlProcess {
        pid: info.pid,
        kind,
        memory_bytes: match info.used_gpu_memory {
            UsedGpuMemory::Used(bytes) => Some(bytes),
            UsedGpuMemory::Unavailable => None,
        },
    }
}
