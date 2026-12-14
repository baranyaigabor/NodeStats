//! The `cpuTopology` section: which logical processors the machine has and how they relate.
//!
//! A processor is identified by its `id`, the index of its `cpu.core.{id}` series, and by the
//! operating system number `osId`. The class (`performance` or `efficiency`) and the `level`
//! (0 is the fastest tier) are reported only where the platform states or implies them. A machine
//! of identical cores has neither, and a core whose class cannot be decided in a mixed machine is
//! `unknown`, so the order of the indices is never mistaken for a hardware fact.

use crate::{
    scheduler::{Context, Tier},
    sections::{Delivery, SectionProvider},
};
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;
use sysinfo::{CpuRefreshKind, System};

#[cfg(any(target_os = "windows", test))]
mod cpu_sets;
#[cfg(any(target_os = "macos", test))]
mod ioreg;
#[cfg(any(target_os = "linux", test))]
mod sysfs;
#[cfg(test)]
mod tests;

/// The name of the section in a sample.
pub(crate) const SECTION: &str = "cpuTopology";
/// The most processors a report lists. A larger machine is reported as `truncated`.
pub(crate) const MAX_CPUS: usize = 1024;
const REFRESH: Duration = Duration::from_secs(3600);

/// The hardware class of a core.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum CoreClass {
    Performance,
    Efficiency,
    Unknown,
}

/// What one platform states about a logical processor.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Processor {
    pub(crate) os_id: u32,
    pub(crate) online: bool,
    pub(crate) package: Option<u32>,
    pub(crate) cluster: Option<u32>,
    pub(crate) capacity: Option<u32>,
    pub(crate) class: Option<CoreClass>,
    pub(crate) rank: Option<u32>,
    pub(crate) level: Option<u32>,
}

impl Processor {
    fn performance_rank(&self) -> Option<u32> {
        self.rank.or(self.capacity)
    }
}

/// How the processors were discovered. A platform constructs only its own variants.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Source {
    Sysfs,
    Ioreg,
    CpuSets,
    Sysinfo,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Cpu {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<usize>,
    os_id: u32,
    online: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    class: Option<CoreClass>,
    #[serde(skip_serializing_if = "Option::is_none")]
    level: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cluster: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    package: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    capacity: Option<u32>,
}

/// The payload of the section.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Topology {
    source: Source,
    heterogeneous: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    truncated: bool,
    cpus: Vec<Cpu>,
}

/// Decides the level and the class of every processor from what the platform stated.
///
/// The level orders the distinct performance ranks, 0 being the highest, and exists only when at
/// least two ranks do. An explicit class wins over the rank and leaves a processor without one
/// `unknown`. Without explicit classes the highest rank is `performance`, the lowest
/// `efficiency` and any rank between them `unknown`. A uniform machine keeps neither.
pub(crate) fn classify(processors: &mut [Processor]) {
    let mut ranks: Vec<u32> = processors
        .iter()
        .filter_map(Processor::performance_rank)
        .collect();
    ranks.sort_unstable_by(|left, right| right.cmp(left));
    ranks.dedup();
    let ranked = ranks.len() > 1;
    let explicit = processors.iter().any(|processor| processor.class.is_some());
    for processor in processors {
        let position = processor
            .performance_rank()
            .and_then(|rank| ranks.iter().position(|candidate| *candidate == rank));
        processor.level = position
            .filter(|_| ranked)
            .and_then(|position| u32::try_from(position).ok());
        if explicit {
            processor.class.get_or_insert(CoreClass::Unknown);
        } else if ranked {
            processor.class = Some(match position {
                Some(0) => CoreClass::Performance,
                Some(position) if position + 1 == ranks.len() => CoreClass::Efficiency,
                _ => CoreClass::Unknown,
            });
        }
    }
}

/// Builds the report: online processors get consecutive ids in operating system order, which is
/// the order of the `cpu.core.{id}` series, and offline processors only keep their `osId`.
pub(crate) fn topology(mut processors: Vec<Processor>, source: Source) -> Topology {
    processors.sort_by_key(|processor| processor.os_id);
    classify(&mut processors);
    let truncated = processors.len() > MAX_CPUS;
    processors.truncate(MAX_CPUS);
    let heterogeneous = processors
        .iter()
        .any(|processor| processor.class.is_some() || processor.level.is_some());
    let mut next_id = 0;
    let cpus = processors
        .into_iter()
        .map(|processor| {
            let id = processor.online.then(|| {
                next_id += 1;
                next_id - 1
            });
            Cpu {
                id,
                os_id: processor.os_id,
                online: processor.online,
                class: processor.class,
                level: processor.level,
                cluster: processor.cluster,
                package: processor.package,
                capacity: processor.capacity,
            }
        })
        .collect();
    Topology {
        source,
        heterogeneous,
        truncated,
        cpus,
    }
}

fn uniform(count: usize) -> Vec<Processor> {
    (0..count)
        .map(|index| Processor {
            os_id: u32::try_from(index).unwrap_or(u32::MAX),
            online: true,
            ..Processor::default()
        })
        .collect()
}

#[cfg(target_os = "linux")]
fn platform() -> Option<(Vec<Processor>, Source)> {
    sysfs::read(std::path::Path::new("/sys/devices")).map(|processors| (processors, Source::Sysfs))
}

#[cfg(target_os = "macos")]
fn platform() -> Option<(Vec<Processor>, Source)> {
    let args = ["-p", "IODeviceTree", "-n", "cpus", "-r", "-d", "3", "-l"];
    let output = crate::platform::probe("ioreg", &args)?;
    let processors = ioreg::parse(&String::from_utf8_lossy(&output));
    (!processors.is_empty()).then_some((processors, Source::Ioreg))
}

#[cfg(target_os = "windows")]
fn platform() -> Option<(Vec<Processor>, Source)> {
    let processors = cpu_sets::parse(&cpu_sets::read()?);
    (!processors.is_empty()).then_some((processors, Source::CpuSets))
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn platform() -> Option<(Vec<Processor>, Source)> {
    None
}

fn counted_processors() -> Vec<Processor> {
    let mut system = System::new();
    system.refresh_cpu_list(CpuRefreshKind::nothing());
    uniform(system.cpus().len())
}

/// Reads the topology of this machine. A platform that cannot tell falls back to the processor
/// count the `cpu.core` series use, without any class.
pub(crate) fn read() -> Topology {
    match platform() {
        Some((processors, source)) => topology(processors, source),
        None => topology(counted_processors(), Source::Sysinfo),
    }
}

/// The slow tier provider of the section. A change of the topology, such as a processor going
/// offline, is reported at the next collection. An unchanged report is repeated every hour.
pub(crate) struct CpuTopology;

impl SectionProvider for CpuTopology {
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
        serde_json::to_value(read()).ok()
    }
}
