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
#[cfg(target_os = "macos")]
mod macos_usage;
#[cfg(any(windows, test))]
mod windows_counters;

use crate::{
    hardware::SourceState,
    policy::{Capability, PolicyHandle},
    scheduler::{Context, Tier},
    sections::{Delivery, SectionProvider},
};
use model::{GpuAdapter, GpuProcess};
use serde::Serialize;
use serde_json::Value;
use sources::GpuSource;
use std::{collections::BTreeMap, sync::Arc};

#[cfg(any(target_os = "linux", windows))]
use nvml::native::NativeNvml;
#[cfg(any(target_os = "linux", windows))]
use sources::NvmlSource;

/// The name of the section in a sample.
pub(crate) const SECTION: &str = "gpuDetails";

/// Whether the platform has a reader that attributes graphics memory to processes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProcessSource {
    /// At least one source lists processes, so `processes` is a ranked, bounded sample.
    Available,
    /// No source of this platform lists processes, so `processes` is empty by construction and
    /// not because nothing uses the adapter.
    Unsupported,
}

/// The payload of the `gpuDetails` section.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GpuPayload {
    adapters: Vec<GpuAdapter>,
    processes: Vec<GpuProcess>,
    process_source: ProcessSource,
    sources: BTreeMap<&'static str, SourceState>,
}

/// The provider of the `gpuDetails` section.
pub(crate) struct GpuDetailsSection {
    sources: Vec<Box<dyn GpuSource>>,
    /// Gates the process names on macOS by the task sharing opt-in, as `processSample` does. Absent on
    /// the other platforms, which name processes as they always have.
    task_policy: Option<Arc<PolicyHandle>>,
}

impl GpuDetailsSection {
    /// A provider with the readers of this platform.
    pub(crate) fn new(policy: &Arc<PolicyHandle>) -> Self {
        let mut section = Self::with_sources(platform_sources());
        section.task_policy = cfg!(target_os = "macos").then(|| Arc::clone(policy));
        section
    }

    fn with_sources(sources: Vec<Box<dyn GpuSource>>) -> Self {
        Self {
            sources,
            task_policy: None,
        }
    }

    fn lists_processes(&self) -> bool {
        self.sources.iter().any(|source| source.lists_processes())
    }

    fn names_allowed(&self) -> bool {
        self.task_policy
            .as_ref()
            .is_none_or(|policy| policy.allows(Capability::TaskManagement))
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
        if self.names_allowed() {
            name_processes(&mut merged.processes);
        }
        GpuPayload {
            adapters: merged.adapters,
            processes: merged.processes,
            process_source: if self.lists_processes() {
                ProcessSource::Available
            } else {
                ProcessSource::Unsupported
            },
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

    /// Partial only where the process list is a bounded, ranked sample. Where no source lists
    /// processes there is nothing to cut, and the adapter list is complete.
    fn partial(&self) -> bool {
        self.lists_processes()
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
    vec![
        Box::new(sources::RegistrySource),
        Box::new(sources::RegistryUsageSource::new()),
    ]
}

#[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
fn platform_sources() -> Vec<Box<dyn GpuSource>> {
    Vec::new()
}

#[cfg(test)]
mod tests;
