//! The `gpuDetails` section: graphics adapters and the processes that use them.
//!
//! Every platform lists the readers it has, in the order of trust: NVML (when the NVIDIA library
//! is installed), the DRM class and its per process statistics on Linux, the DirectX adapter
//! registry and GPU counters on Windows, and the accelerator registry on macOS. Each reader
//! reports its own status, so a missing vendor library, a refused attribute and an unsupported
//! platform stay distinct. The adapters of all readers are merged by PCI address or native
//! adapter id. The wire shape is documented in `docs/spec/sections/hardware.md`.

mod merge;
mod model;
mod process_names;
mod sources;

#[cfg(any(target_os = "linux", windows, test))]
mod nvml;
#[cfg(any(target_os = "linux", windows, test))]
mod pci;

#[cfg(any(target_os = "linux", test))]
mod drm_sysfs;
#[cfg(any(target_os = "linux", test))]
mod fdinfo;
#[cfg(target_os = "macos")]
mod macos_registry;
#[cfg(any(windows, test))]
mod windows_counters;

use crate::{
    hardware::SourceState,
    scheduler::{Context, Tier},
    sections::{Delivery, SectionProvider},
};
use model::{GpuAdapter, GpuProcess};
use serde::Serialize;
use serde_json::Value;
use sources::GpuSource;
use std::collections::BTreeMap;

#[cfg(any(target_os = "linux", windows))]
use nvml::native::NativeNvml;
#[cfg(any(target_os = "linux", windows))]
use sources::NvmlSource;

/// The name of the section in a sample.
pub(crate) const SECTION: &str = "gpuDetails";

/// The payload of the `gpuDetails` section.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct GpuPayload {
    adapters: Vec<GpuAdapter>,
    processes: Vec<GpuProcess>,
    sources: BTreeMap<&'static str, SourceState>,
}

/// The provider of the `gpuDetails` section.
pub(crate) struct GpuDetailsSection {
    sources: Vec<Box<dyn GpuSource>>,
}

impl GpuDetailsSection {
    /// A provider with the readers of this platform.
    pub(crate) fn new() -> Self {
        Self::with_sources(platform_sources())
    }

    fn with_sources(sources: Vec<Box<dyn GpuSource>>) -> Self {
        Self { sources }
    }

    fn payload(&mut self) -> GpuPayload {
        let mut readings = Vec::with_capacity(self.sources.len());
        let mut states = BTreeMap::new();
        let mut found: Vec<GpuAdapter> = Vec::new();
        for source in &mut self.sources {
            let reading = source.read(&found);
            found.extend(reading.adapters.iter().cloned());
            states.insert(source.name(), reading.state.clone());
            readings.push(reading);
        }
        let mut merged = merge::merge(readings);
        name_processes(&mut merged.processes);
        GpuPayload {
            adapters: merged.adapters,
            processes: merged.processes,
            sources: states,
        }
    }
}

impl SectionProvider for GpuDetailsSection {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Medium
    }

    fn partial(&self) -> bool {
        true
    }

    fn delivery(&self) -> Delivery {
        Delivery::Always
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        serde_json::to_value(self.payload()).ok()
    }
}

fn name_processes(processes: &mut [GpuProcess]) {
    let pids: Vec<u32> = processes.iter().map(|process| process.pid).collect();
    let names = process_names::resolve(&pids);
    for process in processes {
        process.name = process
            .name
            .take()
            .or_else(|| names.get(&process.pid).cloned());
    }
}

#[cfg(target_os = "linux")]
fn platform_sources() -> Vec<Box<dyn GpuSource>> {
    vec![
        Box::new(NvmlSource::new(Box::new(NativeNvml::new()))),
        Box::new(sources::SysfsSource),
        Box::new(sources::FdinfoSource),
    ]
}

#[cfg(windows)]
fn platform_sources() -> Vec<Box<dyn GpuSource>> {
    vec![
        Box::new(NvmlSource::new(Box::new(NativeNvml::new()))),
        Box::new(sources::WindowsSource),
    ]
}

#[cfg(target_os = "macos")]
fn platform_sources() -> Vec<Box<dyn GpuSource>> {
    vec![Box::new(sources::RegistrySource)]
}

#[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
fn platform_sources() -> Vec<Box<dyn GpuSource>> {
    Vec::new()
}

#[cfg(test)]
mod tests;
