//! The `inventory` section: what the machine is, as opposed to how it is doing.
//!
//! It reports the host name, the operating system and kernel, the CPU model and count, the
//! physical memory, the disks with a stable identity, the external drives and the installed
//! container engines. The section is versioned and states whether it is complete. A field that
//! could not be read is left out and named in `uncollected`: a partial inventory never means that
//! something was removed, only that it was not seen this time.
//!
//! It is delivered when its content changes, at the latest every hour. It is collected on the
//! medium tier, so a drive that is plugged in shows within about ten seconds. The slow parts (host
//! facts, container engines and the internal disks) are read every five minutes, and the external
//! drives on every collection, or once a minute on Windows, where reading them starts PowerShell. External drives are not part of drift: see `externalDrives`.

mod containers;
#[cfg(any(target_os = "linux", test))]
mod cpu_model;
mod disks;
pub(crate) mod external;

#[cfg(test)]
mod tests;

use crate::{
    scheduler::{Context, Tier},
    section_wire::bounded_text,
    sections::{Delivery, SectionProvider},
};
use containers::Engine;
use disks::{Disk, Disks};
use external::{ExternalDrive, Reader as ExternalReader, Reading as ExternalReading};
use serde::Serialize;
use serde_json::Value;
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};
use sysinfo::{CpuRefreshKind, System};

/// The section name used in the sample.
pub(crate) const SECTION: &str = "inventory";
/// The version of the inventory layout.
pub(crate) const INVENTORY_VERSION: u8 = 1;
const REFRESH: Duration = Duration::from_secs(3600);
/// How often the slow parts are read again, so a changed disk or a failed read does not stay for long.
const SLOW_REFRESH: Duration = Duration::from_secs(300);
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
    pub external: ExternalReading,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    external_drives: Option<&'a [ExternalDrive]>,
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
        ("externalDrives", !gathered.external.readable),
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
        external_drives: gathered
            .external
            .readable
            .then_some(gathered.external.drives.as_slice()),
        container_engines: &engines,
    })
    .ok()
}

/// Reports the machine inventory.
pub(crate) struct SystemInventory {
    gather: fn() -> Gathered,
    /// The slow parts of the last full read and when it was taken.
    slow: Option<(Instant, Gathered)>,
    external: ExternalReader,
}

impl SystemInventory {
    /// A provider that reads the real machine.
    pub(crate) fn new() -> Self {
        Self::with_source(gather)
    }

    fn with_source(gather: fn() -> Gathered) -> Self {
        Self {
            gather,
            slow: None,
            external: ExternalReader::default(),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_gather(gather: fn() -> Gathered) -> Self {
        Self::with_source(gather)
    }
}

impl SectionProvider for SystemInventory {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Medium
    }

    fn delivery(&self) -> Delivery {
        Delivery::OnChange {
            ignore: &[],
            refresh: REFRESH,
        }
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        let now = Instant::now();
        let fresh = self
            .slow
            .as_ref()
            .is_some_and(|(read, _)| now.saturating_duration_since(*read) < SLOW_REFRESH);
        if !fresh {
            self.slow = Some((now, (self.gather)()));
        }
        let (_, slow) = self.slow.as_ref()?;
        let mut gathered = slow.clone();
        gathered.external = self.external.read(now);
        render(&gathered)
    }
}
