use super::{
    Basis, MemoryBreakdown, Part, balance,
    drilldown::{self, MAX_CONTAINERS, Runtime, TOP_PROCESSES},
    meminfo, used_and_available,
    vm_statistics::{self, Pages},
};
use crate::{
    policy::{self, EntryPoint, Flags},
    scheduler::{Context, Tier},
    sections::SectionProvider,
};
use serde_json::{Value, json};
use std::{fs, path::Path, time::Duration};
use tempfile::TempDir;

const GIB: u64 = 1024 * 1024 * 1024;

fn parts(breakdown: &super::Breakdown) -> Vec<(Part, u64)> {
    breakdown
        .parts
        .iter()
        .map(|slice| (slice.key, slice.bytes))
        .collect()
}

fn sum(breakdown: &super::Breakdown) -> u64 {
    breakdown.parts.iter().map(|slice| slice.bytes).sum()
}

const MEMINFO: &str = "\
MemTotal:       16777216 kB
MemFree:         1048576 kB
MemAvailable:    8388608 kB
Buffers:          524288 kB
Cached:          6291456 kB
SwapCached:            0 kB
AnonPages:       5242880 kB
Shmem:           1048576 kB
SReclaimable:     524288 kB
SUnreclaim:       629145 kB
KernelStack:       20480 kB
PageTables:       102400 kB
HugePages_Total:       0
Hugepagesize:       2048 kB
";

#[test]
fn linux_parts_follow_the_declared_rules_and_add_up_to_the_capacity() {
    let breakdown = meminfo::parse(MEMINFO).unwrap();
    assert_eq!(breakdown.basis, Basis::LinuxMeminfo);
    assert_eq!(breakdown.physical, 16 * GIB);
    assert_eq!(breakdown.available, Some(8 * GIB));
    assert_eq!(
        parts(&breakdown),
        [
            (Part::Free, GIB),
            (Part::Used, 5 * GIB + GIB),
            (Part::Cache, (512 + 6144 + 512 - 1024) * 1024 * 1024),
            (Part::Kernel, (629_145 + 20_480 + 102_400) * 1024),
            (
                Part::Other,
                16 * GIB - 13 * GIB - (629_145 + 20_480 + 102_400) * 1024
            ),
        ]
    );
    assert_eq!(sum(&breakdown), breakdown.physical);
    assert!(breakdown.missing.is_empty());
}

#[test]
fn a_missing_counter_is_flagged_and_never_zero() {
    let text = "MemTotal: 1000 kB\nMemFree: 100 kB\nCached: 200 kB\n";
    let breakdown = meminfo::parse(text).unwrap();
    assert_eq!(breakdown.missing, [Part::Used, Part::Kernel]);
    let keys: Vec<_> = breakdown.parts.iter().map(|slice| slice.key).collect();
    assert_eq!(keys, [Part::Free, Part::Cache, Part::Other]);
    assert_eq!(sum(&breakdown), breakdown.physical);
}

#[test]
fn available_falls_back_to_free_plus_cache() {
    let text =
        "MemTotal: 1000 kB\nMemFree: 100 kB\nCached: 200 kB\nAnonPages: 10 kB\nSUnreclaim: 1 kB\n";
    assert_eq!(meminfo::parse(text).unwrap().available, Some(300 * 1024));
}

#[test]
fn inconsistent_counters_never_exceed_the_capacity() {
    let text = "MemTotal: 1000 kB\nMemFree: 900 kB\nCached: 800 kB\nAnonPages: 700 kB\nSUnreclaim: 600 kB\nMemAvailable: 5000 kB\n";
    let breakdown = meminfo::parse(text).unwrap();
    assert_eq!(sum(&breakdown), 1000 * 1024);
    assert_eq!(breakdown.available, Some(1000 * 1024));
    let other = breakdown.parts.last().unwrap();
    assert_eq!((other.key, other.bytes), (Part::Other, 0));
}

#[test]
fn a_meminfo_without_a_capacity_is_not_a_breakdown() {
    assert!(meminfo::parse("").is_none());
    assert!(meminfo::parse("MemFree: 5 kB\n").is_none());
    assert!(meminfo::parse("MemTotal: 0 kB\n").is_none());
    assert!(meminfo::parse("MemTotal: lots kB\n").is_none());
}

#[test]
fn fields_accept_values_without_a_unit() {
    let fields = meminfo::fields("HugePages_Total:       4\nMemTotal: 2 kB\nbroken line\n");
    assert_eq!(fields["HugePages_Total"], 4);
    assert_eq!(fields["MemTotal"], 2048);
}

#[test]
fn partitions_balance_for_many_shapes() {
    for physical in [0, 1, 1000, 123_456_789] {
        for scale in [0, 1, 7, 1_000_000] {
            let requested = [
                (Part::Free, scale * 3),
                (Part::Used, scale * 5),
                (Part::Cache, scale * 9),
            ];
            let partition = balance(physical, &requested);
            assert_eq!(
                partition.iter().map(|slice| slice.bytes).sum::<u64>(),
                physical
            );
            assert_eq!(partition.last().unwrap().key, Part::Other);
        }
    }
}

#[test]
fn macos_pages_map_to_the_activity_monitor_rules() {
    let pages = Pages {
        free: 1000,
        speculative: 200,
        wired: 2000,
        compressor: 500,
        external: 3000,
        internal: 4000,
        purgeable: 300,
    };
    let breakdown = vm_statistics::breakdown(pages, 16_384, 16_384 * 12_000);
    assert_eq!(
        parts(&breakdown),
        [
            (Part::Free, 800 * 16_384),
            (Part::Used, 3700 * 16_384),
            (Part::Kernel, 2000 * 16_384),
            (Part::Compressed, 500 * 16_384),
            (Part::Cache, 3300 * 16_384),
            (Part::Other, 1700 * 16_384),
        ]
    );
    assert_eq!(breakdown.available, Some((800 + 3300) * 16_384));
    assert_eq!(sum(&breakdown), breakdown.physical);
    assert!(breakdown.missing.is_empty());
}

#[test]
fn macos_counters_larger_than_memory_are_cut() {
    let pages = Pages {
        free: 10,
        wired: 10_000,
        internal: 10_000,
        ..Pages::default()
    };
    let breakdown = vm_statistics::breakdown(pages, 4096, 4096 * 100);
    assert_eq!(sum(&breakdown), breakdown.physical);
}

#[test]
fn windows_reports_used_and_available_and_flags_the_rest() {
    let breakdown = used_and_available(Basis::WindowsPhysical, 8 * GIB, 3 * GIB);
    assert_eq!(
        parts(&breakdown),
        [
            (Part::Used, 5 * GIB),
            (Part::Available, 3 * GIB),
            (Part::Other, 0)
        ]
    );
    assert_eq!(breakdown.missing, [Part::Cache, Part::Free, Part::Kernel]);
    let impossible = used_and_available(Basis::Sysinfo, GIB, 4 * GIB);
    assert_eq!(impossible.available, Some(GIB));
    assert_eq!(sum(&impossible), GIB);
}

const DOCKER_ID: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OTHER_ID: &str = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

#[test]
fn container_groups_are_recognised_by_every_runtime_layout() {
    let cases = [
        (
            format!("0::/system.slice/docker-{DOCKER_ID}.scope\n"),
            Runtime::Docker,
            format!("/system.slice/docker-{DOCKER_ID}.scope"),
        ),
        (
            format!(
                "0::/kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod1.slice/cri-containerd-{DOCKER_ID}.scope/init\n"
            ),
            Runtime::Containerd,
            format!(
                "/kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod1.slice/cri-containerd-{DOCKER_ID}.scope"
            ),
        ),
        (
            format!("0::/kubepods.slice/crio-{DOCKER_ID}.scope\n"),
            Runtime::Crio,
            format!("/kubepods.slice/crio-{DOCKER_ID}.scope"),
        ),
        (
            format!("0::/user.slice/libpod-{DOCKER_ID}.scope\n"),
            Runtime::Podman,
            format!("/user.slice/libpod-{DOCKER_ID}.scope"),
        ),
        (
            format!("12:memory:/docker/{DOCKER_ID}\n11:cpu:/docker/{OTHER_ID}\n"),
            Runtime::Docker,
            format!("/docker/{DOCKER_ID}"),
        ),
        (
            format!("0::/kubepods/burstable/pod1/{DOCKER_ID}\n"),
            Runtime::Unknown,
            format!("/kubepods/burstable/pod1/{DOCKER_ID}"),
        ),
    ];
    for (text, runtime, path) in cases {
        let group = drilldown::container_group(&text).unwrap();
        assert_eq!(
            (group.runtime, group.id.as_str(), group.path),
            (runtime, DOCKER_ID, path)
        );
    }
}

#[test]
fn host_processes_are_not_container_members() {
    for text in [
        "0::/user.slice/user-1000.slice/session-3.scope\n",
        "0::/\n",
        "",
        "garbage",
        "12:cpu:/docker/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n",
        "0::/system.slice/docker-NOTHEX0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab.scope\n",
    ] {
        assert!(drilldown::container_group(text).is_none(), "{text}");
    }
}

fn write(root: &Path, relative: &str, text: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

#[test]
fn the_working_set_is_usage_minus_the_inactive_file_cache() {
    let root = TempDir::new().unwrap();
    write(root.path(), "system.slice/a.scope/memory.current", "1000\n");
    write(
        root.path(),
        "system.slice/a.scope/memory.stat",
        "anon 5\ninactive_file 300\nactive_file 9\n",
    );
    assert_eq!(
        drilldown::working_set(root.path(), "/system.slice/a.scope"),
        Some(700)
    );
    write(
        root.path(),
        "memory/docker/b/memory.usage_in_bytes",
        "500\n",
    );
    write(
        root.path(),
        "memory/docker/b/memory.stat",
        "total_inactive_file 800\n",
    );
    assert_eq!(drilldown::working_set(root.path(), "/docker/b"), Some(0));
    write(root.path(), "system.slice/c.scope/memory.current", "42\n");
    assert_eq!(
        drilldown::working_set(root.path(), "/system.slice/c.scope"),
        Some(42)
    );
    assert_eq!(drilldown::working_set(root.path(), "/missing"), None);
}

fn fake_process(proc_root: &Path, pid: u32, cgroup: &str) {
    write(proc_root, &format!("{pid}/cgroup"), cgroup);
}

#[test]
fn a_container_with_many_processes_is_counted_once() {
    let proc_root = TempDir::new().unwrap();
    let cgroups = TempDir::new().unwrap();
    for pid in [10, 11, 12] {
        fake_process(
            proc_root.path(),
            pid,
            &format!("0::/system.slice/docker-{DOCKER_ID}.scope\n"),
        );
    }
    fake_process(
        proc_root.path(),
        13,
        &format!("0::/system.slice/docker-{OTHER_ID}.scope/sub\n"),
    );
    fake_process(proc_root.path(), 14, "0::/user.slice\n");
    write(proc_root.path(), "self/cgroup", "x");
    write(
        cgroups.path(),
        &format!("system.slice/docker-{DOCKER_ID}.scope/memory.current"),
        "300\n",
    );
    write(
        cgroups.path(),
        &format!("system.slice/docker-{OTHER_ID}.scope/memory.current"),
        "900\n",
    );
    let containers = drilldown::discover(proc_root.path(), cgroups.path());
    let summary: Vec<_> = containers
        .iter()
        .map(|container| serde_json::to_value(container).unwrap())
        .collect();
    assert_eq!(
        summary,
        [
            json!({"id": OTHER_ID, "runtime": "docker", "bytes": 900}),
            json!({"id": DOCKER_ID, "runtime": "docker", "bytes": 300}),
        ]
    );
}

#[test]
fn a_container_whose_group_vanished_is_skipped() {
    let proc_root = TempDir::new().unwrap();
    let cgroups = TempDir::new().unwrap();
    fake_process(
        proc_root.path(),
        10,
        &format!("0::/docker-{DOCKER_ID}.scope\n"),
    );
    assert!(drilldown::discover(proc_root.path(), cgroups.path()).is_empty());
}

#[test]
fn containers_are_bounded() {
    let proc_root = TempDir::new().unwrap();
    let cgroups = TempDir::new().unwrap();
    for index in 0..MAX_CONTAINERS + 5 {
        let id = format!("{index:064x}");
        fake_process(
            proc_root.path(),
            100 + index as u32,
            &format!("0::/docker-{id}.scope\n"),
        );
        write(
            cgroups.path(),
            &format!("docker-{id}.scope/memory.current"),
            &format!("{}\n", index + 1),
        );
    }
    let containers = drilldown::discover(proc_root.path(), cgroups.path());
    assert_eq!(containers.len(), MAX_CONTAINERS);
    assert_eq!(
        serde_json::to_value(&containers[0]).unwrap()["bytes"],
        MAX_CONTAINERS + 5
    );
}

#[test]
fn container_processes_are_excluded_from_the_top_list() {
    let candidates: Vec<(u32, String, u64)> = (1..=30)
        .rev()
        .map(|pid| (pid, format!("p{pid}"), u64::from(pid) * 10))
        .collect();
    let processes = drilldown::select(candidates, |pid| pid % 2 == 0);
    let value = serde_json::to_value(&processes).unwrap();
    assert_eq!(value["accounting"], "rss");
    assert_eq!(value["summable"], false);
    let items = value["items"].as_array().unwrap();
    assert_eq!(items.len(), TOP_PROCESSES);
    assert!(
        items
            .iter()
            .all(|item| item["pid"].as_u64().unwrap() % 2 == 1)
    );
    assert_eq!(items[0]["pid"], 29);
    assert_eq!(value["excludedContainerProcesses"], 10);
}

#[test]
fn a_list_without_container_processes_has_no_exclusion_count() {
    let processes = drilldown::select(vec![(1, "init".into(), 5)], |_| false);
    let value = serde_json::to_value(&processes).unwrap();
    assert!(value.get("excludedContainerProcesses").is_none());
}

fn context() -> Context {
    Context {
        interval: Duration::from_secs(10),
    }
}

fn collect(flags: Flags) -> Value {
    let (_dir, handle) = policy::testing::handle(EntryPoint::Host, flags);
    let mut provider = MemoryBreakdown::new(handle);
    provider.collect(&context()).unwrap()
}

#[test]
fn the_live_partition_adds_up_and_the_drilldown_follows_the_policy() {
    let closed = collect(Flags::default());
    let capacity = closed["physicalBytes"].as_u64().unwrap();
    let total: u64 = closed["parts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|part| part["bytes"].as_u64().unwrap())
        .sum();
    assert_eq!(total, capacity);
    assert!(closed.get("processes").is_none() && closed.get("containers").is_none());
    let open = collect(Flags {
        allow_task_management: true,
        allow_workload_management: true,
        ..Flags::default()
    });
    assert!(open["processes"]["items"].as_array().is_some());
    assert_eq!(open["processes"]["summable"], false);
}

#[test]
fn every_missing_list_states_its_reason() {
    let closed = collect(Flags::default());
    assert_eq!(closed["processesStatus"], "denied");
    let expected_containers = if drilldown::Drilldown::containers_supported() {
        "denied"
    } else {
        "unsupported"
    };
    assert_eq!(closed["containersStatus"], expected_containers);
    let open = collect(Flags {
        allow_task_management: true,
        allow_workload_management: true,
        ..Flags::default()
    });
    assert_eq!(open["processesStatus"], "ok");
    if drilldown::Drilldown::containers_supported() {
        assert_eq!(open["containersStatus"], "ok");
        assert!(open["containers"]["items"].as_array().is_some());
    } else {
        assert_eq!(open["containersStatus"], "unsupported");
        assert!(open.get("containers").is_none());
    }
}

#[test]
fn a_status_serialises_as_a_lower_camel_word() {
    let words: Vec<Value> = [
        drilldown::Status::Ok,
        drilldown::Status::Denied,
        drilldown::Status::Unsupported,
    ]
    .iter()
    .map(|status| serde_json::to_value(status).unwrap())
    .collect();
    assert_eq!(words, [json!("ok"), json!("denied"), json!("unsupported")]);
}

#[test]
fn the_provider_is_a_partial_medium_section() {
    let (_dir, handle) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let provider = MemoryBreakdown::new(handle);
    assert_eq!(provider.name(), "memoryBreakdown");
    assert_eq!(provider.tier(), Tier::Medium);
    assert!(provider.partial());
}

#[cfg(target_os = "linux")]
fn current_thread_id() -> Option<u32> {
    fs::read_link("/proc/thread-self")
        .ok()?
        .file_name()?
        .to_str()?
        .parse()
        .ok()
}

#[cfg(target_os = "linux")]
#[test]
fn threads_are_never_listed_as_processes() {
    let (id_sender, id_receiver) = std::sync::mpsc::channel();
    let (stop_sender, stop_receiver) = std::sync::mpsc::channel::<()>();
    let worker = std::thread::spawn(move || {
        id_sender.send(current_thread_id()).unwrap();
        let _ = stop_receiver.recv();
    });
    let thread_id = id_receiver
        .recv()
        .unwrap()
        .expect("the thread id is readable");
    let listing = drilldown::Drilldown::new().listing();
    drop(stop_sender);
    worker.join().unwrap();
    assert_ne!(thread_id, std::process::id());
    assert!(listing.iter().any(|(pid, _, _)| *pid == std::process::id()));
    assert!(listing.iter().all(|(pid, _, _)| *pid != thread_id));
}
