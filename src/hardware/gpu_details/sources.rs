//! The readers of the `gpuDetails` section behind one trait, in the order of trust.

use super::model::{GpuAdapter, Reading};

#[cfg(target_os = "macos")]
use super::model::{GpuProcess, UNKNOWN_ADAPTER};
#[cfg(target_os = "macos")]
use crate::hardware::{SourceState, SourceStatus, round};

#[cfg(any(target_os = "linux", windows, test))]
use super::nvml::{self, NvmlApi};

#[cfg(target_os = "macos")]
use super::macos_registry;
#[cfg(target_os = "macos")]
use super::macos_usage;
#[cfg(windows)]
use super::windows_counters;
#[cfg(target_os = "linux")]
use super::{drm_sysfs, fdinfo};
#[cfg(target_os = "linux")]
use crate::hardware::SourceState;
#[cfg(target_os = "linux")]
use std::path::Path;
#[cfg(target_os = "macos")]
use std::time::Instant;

/// Kernel drivers that publish DRM usage statistics per open file.
#[cfg(target_os = "linux")]
const FDINFO_DRIVERS: [&str; 9] = [
    "amdgpu", "i915", "xe", "msm", "panfrost", "panthor", "v3d", "nouveau", "asahi",
];

/// One reader of graphics hardware.
pub(crate) trait GpuSource: Send {
    /// The name of the source in the `sources` object of the section.
    fn name(&self) -> &'static str;

    /// Whether this source can list the processes that use an adapter. Only the platforms with such
    /// a source send a ranked, bounded process list; the others have no list at all.
    fn lists_processes(&self) -> bool {
        false
    }

    /// Reads the source. `found` holds the adapters earlier sources already reported.
    fn read(&mut self, found: &[GpuAdapter]) -> Reading;
}

/// NVIDIA devices and processes through an [`NvmlApi`].
#[cfg(any(target_os = "linux", windows, test))]
pub(crate) struct NvmlSource {
    api: Box<dyn NvmlApi>,
}

#[cfg(any(target_os = "linux", windows, test))]
impl NvmlSource {
    /// A source over `api`.
    pub(crate) fn new(api: Box<dyn NvmlApi>) -> Self {
        Self { api }
    }
}

#[cfg(any(target_os = "linux", windows, test))]
impl GpuSource for NvmlSource {
    fn name(&self) -> &'static str {
        nvml::SOURCE
    }

    fn lists_processes(&self) -> bool {
        true
    }

    fn read(&mut self, _found: &[GpuAdapter]) -> Reading {
        nvml::read(self.api.as_mut())
    }
}

/// The DRM class of Linux.
#[cfg(target_os = "linux")]
pub(crate) struct SysfsSource;

#[cfg(target_os = "linux")]
impl GpuSource for SysfsSource {
    fn name(&self) -> &'static str {
        drm_sysfs::SOURCE
    }

    fn read(&mut self, _found: &[GpuAdapter]) -> Reading {
        drm_sysfs::read(Path::new(drm_sysfs::DRM_ROOT))
    }
}

/// The DRM usage statistics of Linux processes. They are only scanned when an adapter with a
/// driver that publishes them exists, because the scan visits every process.
#[cfg(target_os = "linux")]
pub(crate) struct FdinfoSource;

#[cfg(target_os = "linux")]
impl GpuSource for FdinfoSource {
    fn name(&self) -> &'static str {
        fdinfo::SOURCE
    }

    fn lists_processes(&self) -> bool {
        true
    }

    fn read(&mut self, found: &[GpuAdapter]) -> Reading {
        let supported = found.iter().any(|adapter| {
            adapter
                .driver
                .as_deref()
                .is_some_and(|driver| FDINFO_DRIVERS.contains(&driver))
        });
        if supported {
            fdinfo::scan(Path::new(fdinfo::PROC_ROOT), fdinfo::Limits::STANDARD)
        } else {
            Reading::nothing(SourceState::unsupported(
                "no adapter has a driver that reports per process statistics",
            ))
        }
    }
}

/// The adapter registry and performance counters of Windows.
#[cfg(windows)]
pub(crate) struct WindowsSource;

#[cfg(windows)]
impl GpuSource for WindowsSource {
    fn name(&self) -> &'static str {
        windows_counters::SOURCE
    }

    fn lists_processes(&self) -> bool {
        true
    }

    fn read(&mut self, _found: &[GpuAdapter]) -> Reading {
        windows_counters::read()
    }
}

/// The accelerator entries of the macOS registry.
#[cfg(target_os = "macos")]
pub(crate) struct RegistrySource;

#[cfg(target_os = "macos")]
impl GpuSource for RegistrySource {
    fn name(&self) -> &'static str {
        macos_registry::SOURCE
    }

    fn read(&mut self, _found: &[GpuAdapter]) -> Reading {
        macos_registry::read()
    }
}

/// The graphics time of the processes, from the usage of the graphics driver's clients. Each share
/// is measured against the previous reading, so the first reading lists no process.
#[cfg(target_os = "macos")]
pub(crate) struct RegistryUsageSource {
    tracker: macos_usage::Tracker,
}

#[cfg(target_os = "macos")]
impl RegistryUsageSource {
    pub(crate) fn new() -> Self {
        Self {
            tracker: macos_usage::Tracker::default(),
        }
    }
}

#[cfg(target_os = "macos")]
impl GpuSource for RegistryUsageSource {
    fn name(&self) -> &'static str {
        macos_usage::SOURCE
    }

    fn lists_processes(&self) -> bool {
        true
    }

    fn read(&mut self, _found: &[GpuAdapter]) -> Reading {
        let clients = macos_usage::read_clients();
        let shares = self.tracker.shares(&clients, Instant::now());
        let processes = shares
            .into_iter()
            .filter(|(_, share)| *share > 0.0)
            .map(|(pid, share)| {
                let mut process = GpuProcess::new(pid, UNKNOWN_ADAPTER, macos_usage::SOURCE);
                process.gpu_percent = Some(round(share, 1));
                // The driver publishes graphics time per process, not memory.
                process.memory_status = SourceStatus::Unsupported;
                process
            })
            .collect();
        Reading {
            adapters: Vec::new(),
            processes,
            state: SourceState::ok(),
        }
    }
}
