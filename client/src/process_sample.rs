//! The background process sample of the medium tier.
//!
//! It is a bounded view of the busiest processes (the union of top CPU, memory, disk and network
//! consumers), always marked `partial`, so the server never infers that a process exited because
//! it is missing from a sample. The complete Task Manager list stays a separate, on-demand path.
//! Every sample is a self-contained snapshot, never a diff, so nothing has to be replayed after a
//! reconnect.

use crate::{
    policy::{Capability, PolicyHandle},
    scheduler::{Context, Tier},
    sections::{MAX_SECTION_BYTES, SectionProvider},
    tasks::Tasks,
};
use serde_json::{Value, json};
use std::{cmp::Ordering, collections::HashSet, sync::Arc};

/// Top processes kept by CPU usage.
pub const TOP_CPU_LIMIT: usize = 25;
/// Top processes kept by resident memory usage.
pub const TOP_MEMORY_LIMIT: usize = 15;
/// Top processes kept by disk I/O (read + written).
pub const TOP_DISK_LIMIT: usize = 10;
/// Top processes kept by network throughput (received + sent per second).
pub const TOP_NETWORK_LIMIT: usize = 10;
/// Maximum number of processes a sample can carry (the disjoint union of all four lists).
pub const PROCESS_SAMPLE_LIMIT: usize =
    TOP_CPU_LIMIT + TOP_MEMORY_LIMIT + TOP_DISK_LIMIT + TOP_NETWORK_LIMIT;
/// The section name used in the sample.
pub const SECTION: &str = "processSample";
/// Byte headroom left inside `MAX_SECTION_BYTES` for section envelope and metadata.
const PAYLOAD_BYTES_BUDGET: usize = MAX_SECTION_BYTES - 1024;

fn f64_field(value: &Value, key: &str) -> f64 {
    value
        .get(key)
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite() && *number > 0.0)
        .unwrap_or(0.0)
}

fn u64_field(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn disk_total(value: &Value) -> u64 {
    u64_field(value, "diskRead").saturating_add(u64_field(value, "diskWritten"))
}

fn network_total(value: &Value) -> u64 {
    u64_field(value, "networkReceivedPerSec").saturating_add(u64_field(value, "networkSentPerSec"))
}

fn pid_of(value: &Value) -> u64 {
    u64_field(value, "pid")
}

fn cmp_f64_desc(left: f64, right: f64) -> Ordering {
    right.partial_cmp(&left).unwrap_or(Ordering::Equal)
}

fn take_top_indices<F>(
    items: &[Value],
    limit: usize,
    positive_only: bool,
    score: F,
    selected: &mut HashSet<usize>,
) where
    F: Fn(&Value) -> f64,
{
    let mut ranked: Vec<(usize, f64)> = items
        .iter()
        .enumerate()
        .map(|(idx, item)| (idx, score(item)))
        .filter(|(_, value)| !positive_only || *value > 0.0)
        .collect();
    ranked.sort_by(|a, b| {
        cmp_f64_desc(a.1, b.1).then_with(|| pid_of(&items[a.0]).cmp(&pid_of(&items[b.0])))
    });
    for (idx, _) in ranked.into_iter().take(limit) {
        selected.insert(idx);
    }
}

/// Selects the union of top CPU, memory, disk (read+written) and network (received+sent)
/// processes, deduplicated and ordered by CPU desc, memory desc, PID asc.
pub fn select_process_sample(processes: Vec<Value>) -> Vec<Value> {
    let mut selected = HashSet::new();
    take_top_indices(
        &processes,
        TOP_CPU_LIMIT,
        false,
        |item| f64_field(item, "cpu"),
        &mut selected,
    );
    take_top_indices(
        &processes,
        TOP_MEMORY_LIMIT,
        false,
        |item| u64_field(item, "memory") as f64,
        &mut selected,
    );
    take_top_indices(
        &processes,
        TOP_DISK_LIMIT,
        true,
        |item| disk_total(item) as f64,
        &mut selected,
    );
    take_top_indices(
        &processes,
        TOP_NETWORK_LIMIT,
        true,
        |item| network_total(item) as f64,
        &mut selected,
    );

    let mut chosen: Vec<Value> = processes
        .into_iter()
        .enumerate()
        .filter_map(|(idx, item)| selected.contains(&idx).then_some(item))
        .collect();
    chosen.sort_by(|a, b| {
        cmp_f64_desc(f64_field(a, "cpu"), f64_field(b, "cpu"))
            .then_with(|| u64_field(b, "memory").cmp(&u64_field(a, "memory")))
            .then_with(|| pid_of(a).cmp(&pid_of(b)))
    });
    chosen
}

fn fit_budget(mut chosen: Vec<Value>) -> Value {
    let build = |list: &[Value]| {
        json!({
            "limit": PROCESS_SAMPLE_LIMIT,
            "selection": {
                "cpu": TOP_CPU_LIMIT,
                "memory": TOP_MEMORY_LIMIT,
                "disk": TOP_DISK_LIMIT,
                "network": TOP_NETWORK_LIMIT,
            },
            "processes": list,
        })
    };
    let mut payload = build(&chosen);
    let within_budget = |value: &Value| {
        serde_json::to_vec(value)
            .map(|bytes| bytes.len() <= PAYLOAD_BYTES_BUDGET)
            .unwrap_or(false)
    };
    if within_budget(&payload) {
        return payload;
    }
    // Drop optional heavy fields first before dropping rows so all top consumers stay represented.
    for item in &mut chosen {
        if let Some(object) = item.as_object_mut() {
            object.remove("command");
            object.remove("exe");
            object.remove("virtualMemory");
        }
    }
    payload = build(&chosen);
    while !within_budget(&payload) && !chosen.is_empty() {
        chosen.pop();
        payload = build(&chosen);
    }
    payload
}

/// Collects the busiest processes while the policy allows sharing them.
pub struct ProcessSampler {
    policy: Arc<PolicyHandle>,
    tasks: Option<Tasks>,
}

impl ProcessSampler {
    /// Creates a sampler that follows the live policy.
    pub fn new(policy: Arc<PolicyHandle>) -> Self {
        Self {
            policy,
            tasks: None,
        }
    }
}

impl SectionProvider for ProcessSampler {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Medium
    }

    fn partial(&self) -> bool {
        true
    }

    /// Returns `None` while task sharing is not allowed. Nothing is enumerated in that case.
    fn collect(&mut self, _context: &Context) -> Option<Value> {
        if !self.policy.allows(Capability::TaskManagement) {
            self.tasks = None;
            return None;
        }
        let processes = self
            .tasks
            .get_or_insert_with(Tasks::new)
            .snapshot_background()
            .processes;
        let encoded: Vec<Value> = processes
            .into_iter()
            .filter_map(|process| serde_json::to_value(&process).ok())
            .collect();
        let selected = select_process_sample(encoded);
        Some(fit_budget(selected))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::CONFIG_FILE,
        policy::{self, EntryPoint, Flags},
        sections::Delivery,
    };
    use std::{fs, time::Duration};

    fn context() -> Context {
        Context {
            interval: Duration::from_secs(10),
        }
    }

    fn sharing() -> Flags {
        Flags {
            allow_task_management: true,
            ..Flags::default()
        }
    }

    fn proc_entry(
        pid: u64,
        cpu: f64,
        memory: u64,
        disk_read: u64,
        disk_written: u64,
        net_rx: u64,
        net_tx: u64,
    ) -> Value {
        json!({
            "pid": pid,
            "started": "1",
            "name": format!("p{pid}"),
            "cpu": cpu,
            "memory": memory,
            "canQuit": false,
            "diskRead": disk_read,
            "diskWritten": disk_written,
            "networkReceivedPerSec": net_rx,
            "networkSentPerSec": net_tx,
        })
    }

    #[test]
    fn nothing_is_enumerated_while_task_sharing_is_not_allowed() {
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
        let mut sampler = ProcessSampler::new(policy);
        assert!(sampler.collect(&context()).is_none());
        assert!(sampler.tasks.is_none());
    }

    #[test]
    fn an_allowed_sampler_returns_at_most_the_limit_of_processes_with_selection_metadata() {
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, sharing());
        let mut sampler = ProcessSampler::new(policy);
        let section = sampler.collect(&context()).unwrap();
        let processes = section["processes"].as_array().unwrap();
        assert!(!processes.is_empty());
        assert!(processes.len() <= PROCESS_SAMPLE_LIMIT);
        assert_eq!(section["limit"], PROCESS_SAMPLE_LIMIT);
        assert_eq!(
            section["selection"],
            json!({
                "cpu": TOP_CPU_LIMIT,
                "memory": TOP_MEMORY_LIMIT,
                "disk": TOP_DISK_LIMIT,
                "network": TOP_NETWORK_LIMIT,
            })
        );
    }

    #[test]
    fn selection_takes_union_of_top_cpu_memory_disk_and_network() {
        let mut list = Vec::new();
        // 40 CPU-only processes (1..=40)
        for i in 1..=40_u64 {
            list.push(proc_entry(i, i as f64, 1_000, 0, 0, 0, 0));
        }
        // 20 low-CPU memory hogs (101..=120)
        for i in 1..=20_u64 {
            list.push(proc_entry(100 + i, 0.0, i * 1_000_000, 0, 0, 0, 0));
        }
        // 15 low-CPU disk hogs (201..=215)
        for i in 1..=15_u64 {
            list.push(proc_entry(200 + i, 0.0, 500, i * 10_000, i * 5_000, 0, 0));
        }
        // 15 low-CPU network hogs (301..=315)
        for i in 1..=15_u64 {
            list.push(proc_entry(300 + i, 0.0, 500, 0, 0, i * 4_000, i * 1_000));
        }

        let selected = select_process_sample(list);
        let pids: HashSet<u64> = selected.iter().map(pid_of).collect();
        // Exact disjoint union: 25 + 15 + 10 + 10 = 60
        assert_eq!(selected.len(), PROCESS_SAMPLE_LIMIT);
        assert!(pids.contains(&40));
        assert!(pids.contains(&16));
        assert!(!pids.contains(&15));
        assert!(pids.contains(&120));
        assert!(pids.contains(&106));
        assert!(!pids.contains(&105));
        assert!(pids.contains(&215));
        assert!(pids.contains(&206));
        assert!(!pids.contains(&205));
        assert!(pids.contains(&315));
        assert!(pids.contains(&306));
        assert!(!pids.contains(&305));
        // Highest CPU comes first
        assert_eq!(pid_of(&selected[0]), 40);
    }

    #[test]
    fn disk_and_network_slots_ignore_zero_activity_processes() {
        let list = vec![
            proc_entry(1, 50.0, 10_000, 0, 0, 0, 0),
            proc_entry(2, 10.0, 20_000, 0, 0, 0, 0),
        ];
        let selected = select_process_sample(list);
        assert_eq!(selected.len(), 2);
        // Zero-activity disk/network processes are still eligible for CPU/memory slots,
        // and adding 40 idle processes won't exceed the CPU+memory union.
        let mut many = Vec::new();
        for i in 1..=40_u64 {
            many.push(proc_entry(i, 0.0, 0, 0, 0, 0, 0));
        }
        let chosen = select_process_sample(many);
        assert_eq!(chosen.len(), TOP_CPU_LIMIT);
    }

    #[test]
    fn overlapping_top_consumers_are_deduplicated() {
        let mut list = Vec::new();
        for i in 1..=30_u64 {
            list.push(proc_entry(i, i as f64, i * 1_000, i * 500, 0, i * 200, 0));
        }
        let selected = select_process_sample(list);
        let pids: HashSet<u64> = selected.iter().map(pid_of).collect();
        assert_eq!(selected.len(), pids.len());
        assert_eq!(selected.len(), TOP_CPU_LIMIT);
    }

    #[test]
    fn revoking_task_sharing_stops_the_sampler_and_frees_its_state() {
        let (dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
        let config = dir.path().join(CONFIG_FILE);
        fs::write(&config, "allow_task_management = true\n").unwrap();
        policy.fresh();
        let mut sampler = ProcessSampler::new(policy.clone());
        assert!(sampler.collect(&context()).is_some());
        fs::write(&config, "allow_task_management = false\n").unwrap();
        policy.fresh();
        assert!(sampler.collect(&context()).is_none());
        assert!(sampler.tasks.is_none());
    }

    #[test]
    fn the_sample_is_a_partial_medium_section_sent_once_per_collection() {
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, sharing());
        let sampler = ProcessSampler::new(policy);
        assert_eq!(sampler.name(), "processSample");
        assert_eq!(sampler.tier(), Tier::Medium);
        assert!(sampler.partial());
        assert_eq!(sampler.delivery(), Delivery::PerCollection);
    }
}
