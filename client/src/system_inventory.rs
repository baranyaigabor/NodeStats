//! The `inventory` section: what the machine is, as opposed to how it is doing.
//!
//! It reports the host name, the operating system and kernel, the CPU model and count, the
//! physical memory, the disks with a stable identity and the installed container engines. It is a
//! slow tier section that is sent at start and whenever its content changes, so nothing volatile
//! belongs in it. The section is versioned and states whether it is complete. A field that could
//! not be read is left out and named in `uncollected`: a partial inventory never means that
//! something was removed, only that it was not seen this time.

mod containers;
#[cfg(any(target_os = "linux", test))]
mod cpu_model;
mod disks;

#[cfg(test)]
mod tests;

use crate::{
    scheduler::{Context, Tier},
    section_wire::bounded_text,
    sections::{Delivery, SectionProvider},
};
use containers::Engine;
use disks::{Disk, Disks};
use serde::Serialize;
use serde_json::Value;
use std::{path::PathBuf, time::Duration};
use sysinfo::{CpuRefreshKind, System};

/// The section name used in the sample.
pub(crate) const SECTION: &str = "inventory";
/// The version of the inventory layout.
pub(crate) const INVENTORY_VERSION: u8 = 1;
const REFRESH: Duration = Duration::from_secs(3600);
const MAX_TEXT_CHARS: usize = 128;

/// Everything one pass gathered. A field is `None` when it could not be read.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Gathered {
    pub hostname: Option<String>,
    pub os_name: Option<String>,
    pub os_version: Option<String>,
    pub kernel: Option<String>,
    pub architecture: Option<String>,
    pub cpu_model: Option<String>,
    pub cpu_logical: Option<usize>,
    pub cpu_physical: Option<usize>,
    pub memory_bytes: Option<u64>,
    pub disks: Disks,
    pub engines: Vec<Engine>,
    pub engines_failed: Vec<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostReport<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    hostname: Option<&'a str>,
    agent_version: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OsReport<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    kernel: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    architecture: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CpuReport<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    logical_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    physical_count: Option<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MemoryReport {
    #[serde(skip_serializing_if = "Option::is_none")]
    total_bytes: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
    inventory_version: u8,
    complete: bool,
    uncollected: Vec<&'static str>,
    host: HostReport<'a>,
    os: OsReport<'a>,
    cpu: CpuReport<'a>,
    memory: MemoryReport,
    #[serde(skip_serializing_if = "Option::is_none")]
    disks: Option<&'a [Disk]>,
    container_engines: &'a [Engine],
}

fn text(value: Option<String>) -> Option<String> {
    value
        .map(|value| bounded_text(&value, MAX_TEXT_CHARS))
        .filter(|value| !value.is_empty())
}

/// Reads the facts the operating system gives directly.
pub(crate) fn gather_host() -> Gathered {
    let mut system = System::new();
    system.refresh_cpu_list(CpuRefreshKind::nothing());
    system.refresh_memory();
    let cpus = system.cpus();
    Gathered {
        hostname: text(System::host_name()),
        os_name: text(System::long_os_version().or_else(System::name)),
        os_version: text(System::os_version()),
        kernel: text(System::kernel_version()),
        architecture: text(Some(System::cpu_arch())),
        cpu_model: text(cpus.first().map(|cpu| cpu.brand().to_owned())),
        cpu_logical: Some(cpus.len()).filter(|count| *count > 0),
        cpu_physical: System::physical_core_count().filter(|count| *count > 0),
        memory_bytes: Some(system.total_memory()).filter(|bytes| *bytes > 0),
        ..Gathered::default()
    }
}

#[cfg(target_os = "linux")]
fn fallback_cpu_model(directories: &[PathBuf]) -> Option<String> {
    cpu_model::read(directories)
}

#[cfg(not(target_os = "linux"))]
fn fallback_cpu_model(_directories: &[PathBuf]) -> Option<String> {
    None
}

/// Reads everything of this machine.
pub(crate) fn gather() -> Gathered {
    let directories = containers::search_directories();
    let (engines, engines_failed) = containers::read(&directories);
    let host = gather_host();
    Gathered {
        cpu_model: host
            .cpu_model
            .clone()
            .or_else(|| fallback_cpu_model(&directories)),
        disks: disks::read(),
        engines,
        engines_failed,
        ..host
    }
}

fn uncollected(gathered: &Gathered) -> Vec<&'static str> {
    let mut missing: Vec<&'static str> = [
        ("host.hostname", gathered.hostname.is_none()),
        ("os.name", gathered.os_name.is_none()),
        ("os.version", gathered.os_version.is_none()),
        ("os.kernel", gathered.kernel.is_none()),
        ("os.architecture", gathered.architecture.is_none()),
        ("cpu.model", gathered.cpu_model.is_none()),
        ("cpu.logicalCount", gathered.cpu_logical.is_none()),
        ("memory.totalBytes", gathered.memory_bytes.is_none()),
        ("disks", !gathered.disks.readable),
        (
            "disks.id",
            gathered.disks.readable && gathered.disks.disks.iter().any(|disk| disk.id.is_none()),
        ),
    ]
    .into_iter()
    .filter_map(|(field, absent)| absent.then_some(field))
    .collect();
    missing.extend(gathered.engines_failed.iter().copied());
    missing
}

/// Renders what was gathered as the section value.
pub(crate) fn render(gathered: &Gathered) -> Option<Value> {
    let uncollected = uncollected(gathered);
    let mut engines = gathered.engines.clone();
    engines.sort_by_key(|engine| engine.name);
    serde_json::to_value(Report {
        inventory_version: INVENTORY_VERSION,
        complete: uncollected.is_empty(),
        uncollected,
        host: HostReport {
            hostname: gathered.hostname.as_deref(),
            agent_version: env!("CARGO_PKG_VERSION"),
        },
        os: OsReport {
            name: gathered.os_name.as_deref(),
            version: gathered.os_version.as_deref(),
            kernel: gathered.kernel.as_deref(),
            architecture: gathered.architecture.as_deref(),
        },
        cpu: CpuReport {
            model: gathered.cpu_model.as_deref(),
            logical_count: gathered.cpu_logical,
            physical_count: gathered.cpu_physical,
        },
        memory: MemoryReport {
            total_bytes: gathered.memory_bytes,
        },
        disks: gathered
            .disks
            .readable
            .then_some(gathered.disks.disks.as_slice()),
        container_engines: &engines,
    })
    .ok()
}

/// Reports the machine inventory.
pub(crate) struct SystemInventory {
    gather: fn() -> Gathered,
}

impl SystemInventory {
    /// A provider that reads the real machine.
    pub(crate) fn new() -> Self {
        Self { gather }
    }

    #[cfg(test)]
    pub(crate) fn with_gather(gather: fn() -> Gathered) -> Self {
        Self { gather }
    }
}

impl SectionProvider for SystemInventory {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Slow
    }

    fn delivery(&self) -> Delivery {
        Delivery::OnChange {
            ignore: &[],
            refresh: REFRESH,
        }
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        render(&(self.gather)())
    }
}
