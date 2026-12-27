//! Combines what several sources know about the same graphics hardware.
//!
//! Sources are merged in the order of trust: the first reading that has a field keeps it. The same
//! adapter is recognised by its PCI address, then by its identifier, and last by its vendor and
//! device id when exactly one adapter of each side has them, so two identical cards are never
//! mixed up. Processes follow the adapters they were reported for.

use super::model::{GpuAdapter, GpuProcess, Reading, UNKNOWN_ADAPTER};
use std::collections::{BTreeMap, HashMap};

/// The most adapters in the result.
pub(crate) const MAX_ADAPTERS: usize = 16;
/// The most processes in the result.
pub(crate) const MAX_PROCESSES: usize = 64;

/// Adapters and processes of every source, without duplicates.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Merged {
    pub(crate) adapters: Vec<GpuAdapter>,
    pub(crate) processes: Vec<GpuProcess>,
}

/// Merges `readings`, most trusted first.
pub(crate) fn merge(readings: Vec<Reading>) -> Merged {
    let mut adapters: Vec<GpuAdapter> = Vec::new();
    let mut renamed: HashMap<String, String> = HashMap::new();
    let mut processes: Vec<GpuProcess> = Vec::new();
    for reading in readings {
        let incoming_ids = add_adapters(&mut adapters, reading.adapters, &mut renamed);
        for (from, to) in incoming_ids {
            renamed.insert(from, to);
        }
        processes.extend(reading.processes);
    }
    adapters.truncate(MAX_ADAPTERS);
    let processes = merge_processes(processes, &adapters, &renamed);
    Merged {
        adapters,
        processes,
    }
}

fn add_adapters(
    adapters: &mut Vec<GpuAdapter>,
    incoming: Vec<GpuAdapter>,
    renamed: &mut HashMap<String, String>,
) -> Vec<(String, String)> {
    let known_before = adapters.len();
    let unique_pairs = unique_vendor_devices(&incoming);
    let mut ids = Vec::new();
    for adapter in incoming {
        let original_id = adapter.id.clone();
        let target = find_match(&adapters[..known_before], &adapter, &unique_pairs);
        let kept_id = match target {
            Some(index) => {
                absorb_into(&mut adapters[index], adapter, renamed);
                adapters[index].id.clone()
            }
            None => {
                let id = adapter.id.clone();
                adapters.push(adapter);
                id
            }
        };
        ids.push((original_id, kept_id));
    }
    ids
}

fn find_match(
    known: &[GpuAdapter],
    incoming: &GpuAdapter,
    unique_pairs: &[(u16, u16)],
) -> Option<usize> {
    let by_identity = known.iter().position(|adapter| {
        adapter.id == incoming.id
            || adapter
                .pci_address
                .as_ref()
                .zip(incoming.pci_address.as_ref())
                .is_some_and(|(left, right)| left == right)
    });
    by_identity.or_else(|| {
        let pair = incoming.vendor_device?;
        let lacks_address = incoming.pci_address.is_none();
        let mut candidates = known.iter().enumerate().filter(|(_, adapter)| {
            adapter.vendor_device == Some(pair) && (lacks_address || adapter.pci_address.is_none())
        });
        let first = candidates.next()?;
        (candidates.next().is_none() && unique_pairs.contains(&pair)).then_some(first.0)
    })
}

fn absorb_into(
    target: &mut GpuAdapter,
    incoming: GpuAdapter,
    renamed: &mut HashMap<String, String>,
) {
    let previous_id = target.id.clone();
    target.absorb(incoming);
    if let Some(address) = target.pci_address.clone() {
        let canonical = format!("pci:{address}");
        if target.id != canonical {
            target.id = canonical.clone();
            renamed.insert(previous_id, canonical);
        }
    }
}

fn unique_vendor_devices(adapters: &[GpuAdapter]) -> Vec<(u16, u16)> {
    let mut counts: BTreeMap<(u16, u16), usize> = BTreeMap::new();
    for pair in adapters.iter().filter_map(|adapter| adapter.vendor_device) {
        *counts.entry(pair).or_default() += 1;
    }
    counts
        .into_iter()
        .filter_map(|(pair, count)| (count == 1).then_some(pair))
        .collect()
}

fn merge_processes(
    processes: Vec<GpuProcess>,
    adapters: &[GpuAdapter],
    renamed: &HashMap<String, String>,
) -> Vec<GpuProcess> {
    let only_adapter = match adapters {
        [single] => Some(single.id.clone()),
        _ => None,
    };
    let mut merged: BTreeMap<(u32, String), GpuProcess> = BTreeMap::new();
    for mut process in processes {
        process.adapter_id = resolve(&process.adapter_id, renamed);
        if process.adapter_id == UNKNOWN_ADAPTER
            && let Some(id) = &only_adapter
        {
            process.adapter_id = id.clone();
        }
        let key = (process.pid, process.adapter_id.clone());
        match merged.get_mut(&key) {
            Some(existing) => existing.absorb(process),
            None => {
                merged.insert(key, process);
            }
        }
    }
    let mut list: Vec<GpuProcess> = merged.into_values().collect();
    // Processes with a measured share of the time rank first. Without one, memory ranks them as before.
    list.sort_by(|left, right| {
        right
            .gpu_percent
            .unwrap_or_default()
            .total_cmp(&left.gpu_percent.unwrap_or_default())
            .then(right.weight().cmp(&left.weight()))
            .then(left.pid.cmp(&right.pid))
    });
    list.truncate(MAX_PROCESSES);
    list
}

fn resolve(id: &str, renamed: &HashMap<String, String>) -> String {
    let mut current = id;
    for _ in 0..renamed.len() + 1 {
        match renamed.get(current) {
            Some(next) if next != current => current = next,
            _ => break,
        }
    }
    current.to_owned()
}

#[cfg(test)]
mod tests;
