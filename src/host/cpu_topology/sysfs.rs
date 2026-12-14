//! The Linux source: `/sys/devices/system/cpu` and the hybrid core types of the perf PMUs.

use super::{CoreClass, MAX_CPUS, Processor};
use std::{collections::BTreeSet, ffi::OsStr, fs, path::Path};

const CPU_DIRECTORY: &str = "system/cpu";
const SCAN_LIMIT: usize = MAX_CPUS * 4;
const PERFORMANCE_PMUS: [&str; 1] = ["cpu_core"];
const EFFICIENCY_PMUS: [&str; 2] = ["cpu_atom", "cpu_lowpower"];

/// Reads every processor below `devices`, normally `/sys/devices`. `None` means the directory is
/// missing or lists no processor.
pub(super) fn read(devices: &Path) -> Option<Vec<Processor>> {
    let hybrid = Hybrid::read(devices);
    let processors: Vec<Processor> = fs::read_dir(devices.join(CPU_DIRECTORY))
        .ok()?
        .flatten()
        .filter_map(|entry| Some((cpu_number(&entry.file_name())?, entry.path())))
        .take(SCAN_LIMIT)
        .map(|(os_id, directory)| processor(os_id, &directory, &hybrid))
        .collect();
    (!processors.is_empty()).then_some(processors)
}

fn cpu_number(name: &OsStr) -> Option<u32> {
    let digits = name.to_str()?.strip_prefix("cpu")?;
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

fn processor(os_id: u32, directory: &Path, hybrid: &Hybrid) -> Processor {
    Processor {
        os_id,
        online: read_number(&directory.join("online")).is_none_or(|online| online != 0),
        package: read_id(&directory.join("topology/physical_package_id")),
        cluster: read_id(&directory.join("topology/cluster_id")),
        capacity: read_id(&directory.join("cpu_capacity")),
        class: hybrid.class_of(os_id),
        ..Processor::default()
    }
}

fn read_number(path: &Path) -> Option<i64> {
    fs::read_to_string(path).ok()?.trim().parse().ok()
}

fn read_id(path: &Path) -> Option<u32> {
    u32::try_from(read_number(path)?).ok()
}

struct Hybrid {
    performance: BTreeSet<u32>,
    efficiency: BTreeSet<u32>,
}

impl Hybrid {
    fn read(devices: &Path) -> Self {
        let union = |names: &[&str]| {
            names
                .iter()
                .filter_map(|name| fs::read_to_string(devices.join(name).join("cpus")).ok())
                .flat_map(|list| parse_cpu_list(&list))
                .collect()
        };
        Self {
            performance: union(&PERFORMANCE_PMUS),
            efficiency: union(&EFFICIENCY_PMUS),
        }
    }

    fn class_of(&self, os_id: u32) -> Option<CoreClass> {
        if self.performance.contains(&os_id) {
            Some(CoreClass::Performance)
        } else if self.efficiency.contains(&os_id) {
            Some(CoreClass::Efficiency)
        } else {
            None
        }
    }
}

/// Parses a kernel CPU list such as `0-3,8,10-11`. Malformed parts are skipped and a range is
/// bounded, so a hostile file cannot make the parser allocate without limit.
pub(super) fn parse_cpu_list(list: &str) -> Vec<u32> {
    let mut cpus = Vec::new();
    for part in list.trim().split(',') {
        let (first, last) = match part.split_once('-') {
            Some((first, last)) => (first.trim().parse::<u32>(), last.trim().parse::<u32>()),
            None => (part.trim().parse::<u32>(), part.trim().parse::<u32>()),
        };
        let (Ok(first), Ok(last)) = (first, last) else {
            continue;
        };
        let span = last.saturating_sub(first) as usize;
        if first <= last && span < MAX_CPUS && cpus.len() + span < SCAN_LIMIT {
            cpus.extend(first..=last);
        }
    }
    cpus
}
