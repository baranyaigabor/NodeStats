//! The `memoryBreakdown` section: where the physical memory of the machine is.
//!
//! The top level is a partition. Its parts never overlap and always add up to `physicalBytes`, the
//! capacity of the source, because the remainder that no counter accounts for is reported as
//! `other`. A part the platform cannot state is listed in `missing` and is never reported as zero.
//! `availableBytes` is a separate figure, the memory obtainable without swapping, and is not a part.
//!
//! The drill-down lists the largest processes and the containers of the same collection. A process
//! that belongs to a container is left out of the process list, because its container already
//! carries it. Process memory is resident memory that counts shared pages in every process, so it
//! is marked as not summable and never added to a total.

use crate::{
    policy::{Capability, PolicyHandle},
    scheduler::{Context, Tier},
    sections::SectionProvider,
};
use drilldown::Drilldown;
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;
#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
use sysinfo::{MemoryRefreshKind, System};
#[cfg(target_os = "windows")]
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

pub(crate) mod drilldown;
#[cfg(any(target_os = "linux", test))]
mod meminfo;
#[cfg(test)]
mod tests;
#[cfg(any(target_os = "macos", test))]
mod vm_statistics;

/// The name of the section in a sample.
pub(crate) const SECTION: &str = "memoryBreakdown";

/// One part of the partition. A platform constructs only the parts it can state.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Part {
    /// Memory of applications: anonymous and shared memory.
    Used,
    /// Reclaimable file cache: page cache, buffers and reclaimable slab on Linux, cached files and
    /// purgeable memory on macOS.
    Cache,
    /// Physical memory the compressor holds, on macOS.
    Compressed,
    /// Memory of the kernel that cannot be reclaimed: wired memory, slab, stacks and page tables.
    Kernel,
    /// Memory that holds nothing.
    Free,
    /// Free memory and reclaimable cache together, where the platform does not split them.
    Available,
    /// What is left after every stated part, hardware reservations among it.
    Other,
}

/// The accounting rules a breakdown follows.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Basis {
    LinuxMeminfo,
    MacosVmStatistics,
    WindowsPhysical,
    Sysinfo,
}

/// A part with its size.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Slice {
    key: Part,
    bytes: u64,
}

/// The top level of the section.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Breakdown {
    pub(crate) basis: Basis,
    pub(crate) physical: u64,
    pub(crate) available: Option<u64>,
    pub(crate) parts: Vec<Slice>,
    pub(crate) missing: Vec<Part>,
}

/// Builds the partition. The requested parts are taken in order and each is cut to what is left of
/// the capacity, so the sum never exceeds it and the less certain parts, which come last, give way
/// first. `other` takes the rest, so the parts always add up to `physical`.
pub(crate) fn balance(physical: u64, requested: &[(Part, u64)]) -> Vec<Slice> {
    let mut left = physical;
    let mut parts: Vec<Slice> = requested
        .iter()
        .map(|&(key, wanted)| {
            let bytes = wanted.min(left);
            left -= bytes;
            Slice { key, bytes }
        })
        .collect();
    parts.push(Slice {
        key: Part::Other,
        bytes: left,
    });
    parts
}

/// Builds a breakdown that only knows what is available, for platforms without a finer source.
#[cfg(any(not(any(target_os = "linux", target_os = "macos")), test))]
pub(crate) fn used_and_available(basis: Basis, physical: u64, available: u64) -> Breakdown {
    let available = available.min(physical);
    Breakdown {
        basis,
        physical,
        available: Some(available),
        parts: balance(
            physical,
            &[
                (Part::Used, physical - available),
                (Part::Available, available),
            ],
        ),
        missing: vec![Part::Cache, Part::Free, Part::Kernel],
    }
}

#[cfg(target_os = "linux")]
fn breakdown() -> Option<Breakdown> {
    meminfo::parse(&std::fs::read_to_string("/proc/meminfo").ok()?)
}

#[cfg(target_os = "macos")]
fn breakdown() -> Option<Breakdown> {
    vm_statistics::read()
}

#[cfg(target_os = "windows")]
fn breakdown() -> Option<Breakdown> {
    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = size_of::<MEMORYSTATUSEX>() as u32;
    if unsafe { GlobalMemoryStatusEx(&mut status) } == 0 || status.ullTotalPhys == 0 {
        return None;
    }
    Some(used_and_available(
        Basis::WindowsPhysical,
        status.ullTotalPhys,
        status.ullAvailPhys,
    ))
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn breakdown() -> Option<Breakdown> {
    let mut system = System::new();
    system.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
    (system.total_memory() > 0).then(|| {
        used_and_available(
            Basis::Sysinfo,
            system.total_memory(),
            system.available_memory(),
        )
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Payload {
    basis: Basis,
    physical_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    available_bytes: Option<u64>,
    parts: Vec<Slice>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    missing: Vec<Part>,
    #[serde(skip_serializing_if = "Option::is_none")]
    processes: Option<drilldown::Processes>,
    processes_status: drilldown::Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    containers: Option<drilldown::Containers>,
    containers_status: drilldown::Status,
}

/// The medium tier provider of the section.
pub(crate) struct MemoryBreakdown {
    policy: Arc<PolicyHandle>,
    drilldown: Drilldown,
}

impl MemoryBreakdown {
    pub(crate) fn new(policy: Arc<PolicyHandle>) -> Self {
        Self {
            policy,
            drilldown: Drilldown::new(),
        }
    }

    fn payload(&mut self, breakdown: Breakdown) -> Payload {
        let processes = self
            .policy
            .allows(Capability::TaskManagement)
            .then(|| self.drilldown.processes());
        let processes_status = if processes.is_some() {
            drilldown::Status::Ok
        } else {
            drilldown::Status::Denied
        };
        let containers_status = if !Drilldown::containers_supported() {
            drilldown::Status::Unsupported
        } else if self.policy.allows(Capability::WorkloadManagement) {
            drilldown::Status::Ok
        } else {
            drilldown::Status::Denied
        };
        let containers = (containers_status == drilldown::Status::Ok)
            .then(|| self.drilldown.containers())
            .flatten();
        Payload {
            basis: breakdown.basis,
            physical_bytes: breakdown.physical,
            available_bytes: breakdown.available,
            parts: breakdown.parts,
            missing: breakdown.missing,
            processes,
            processes_status,
            containers,
            containers_status,
        }
    }
}

impl SectionProvider for MemoryBreakdown {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Medium
    }

    fn partial(&self) -> bool {
        true
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        let breakdown = breakdown()?;
        serde_json::to_value(self.payload(breakdown)).ok()
    }
}
