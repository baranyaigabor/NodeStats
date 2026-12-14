use super::{
    CoreClass, CpuTopology, MAX_CPUS, Processor, Source, classify, cpu_sets, ioreg, sysfs, topology,
};
use crate::{
    scheduler::{Availability, Tier},
    sections::{Delivery, SectionProvider},
};
use serde_json::json;
use std::{fs, path::Path};
use tempfile::TempDir;

fn processor(os_id: u32) -> Processor {
    Processor {
        os_id,
        online: true,
        ..Processor::default()
    }
}

fn ranked(os_id: u32, rank: u32) -> Processor {
    Processor {
        rank: Some(rank),
        ..processor(os_id)
    }
}

fn classes(report: &super::Topology) -> Vec<Option<CoreClass>> {
    report.cpus.iter().map(|cpu| cpu.class).collect()
}

fn write(root: &Path, relative: &str, text: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn linux_cpu(root: &Path, number: u32, capacity: Option<u32>, online: Option<&str>) {
    let base = format!("system/cpu/cpu{number}");
    if let Some(online) = online {
        write(root, &format!("{base}/online"), online);
    }
    if online != Some("0") {
        write(root, &format!("{base}/topology/physical_package_id"), "0\n");
        write(
            root,
            &format!("{base}/topology/cluster_id"),
            &format!("{}\n", number / 4),
        );
    }
    if let Some(capacity) = capacity {
        write(
            root,
            &format!("{base}/cpu_capacity"),
            &format!("{capacity}\n"),
        );
    }
}

#[test]
fn a_uniform_machine_has_neither_class_nor_level() {
    let report = topology((0..8).map(processor).collect(), Source::Sysfs);
    assert!(!report.heterogeneous);
    assert!(
        report
            .cpus
            .iter()
            .all(|cpu| cpu.class.is_none() && cpu.level.is_none())
    );
    assert_eq!(report.cpus[7].id, Some(7));
}

#[test]
fn equal_ranks_are_uniform() {
    let report = topology((0..4).map(|id| ranked(id, 1)).collect(), Source::CpuSets);
    assert!(!report.heterogeneous);
    assert!(classes(&report).iter().all(Option::is_none));
}

#[test]
fn two_ranks_split_performance_from_efficiency() {
    let processors = vec![ranked(0, 1), ranked(1, 1), ranked(2, 0), ranked(3, 0)];
    let report = topology(processors, Source::CpuSets);
    assert!(report.heterogeneous);
    assert_eq!(
        classes(&report),
        [
            Some(CoreClass::Performance),
            Some(CoreClass::Performance),
            Some(CoreClass::Efficiency),
            Some(CoreClass::Efficiency)
        ]
    );
    assert_eq!(report.cpus[0].level, Some(0));
    assert_eq!(report.cpus[2].level, Some(1));
}

#[test]
fn a_middle_rank_stays_unknown() {
    let processors = vec![ranked(0, 2), ranked(1, 1), ranked(2, 0)];
    let report = topology(processors, Source::CpuSets);
    assert_eq!(
        classes(&report),
        [
            Some(CoreClass::Performance),
            Some(CoreClass::Unknown),
            Some(CoreClass::Efficiency)
        ]
    );
    assert_eq!(report.cpus[1].level, Some(1));
}

#[test]
fn an_unranked_processor_in_a_mixed_machine_is_unknown() {
    let mut processors = vec![ranked(0, 5), ranked(1, 1), processor(2)];
    classify(&mut processors);
    assert_eq!(processors[2].class, Some(CoreClass::Unknown));
    assert_eq!(processors[2].level, None);
}

#[test]
fn explicit_classes_win_over_ranks() {
    let mut processors = vec![ranked(0, 1), ranked(1, 9)];
    processors[0].class = Some(CoreClass::Efficiency);
    classify(&mut processors);
    assert_eq!(processors[0].class, Some(CoreClass::Efficiency));
    assert_eq!(processors[1].class, Some(CoreClass::Unknown));
}

#[test]
fn ids_follow_the_operating_system_order_and_skip_offline_processors() {
    let mut offline = processor(2);
    offline.online = false;
    let report = topology(
        vec![processor(3), offline, processor(1), processor(0)],
        Source::Sysfs,
    );
    let ids: Vec<_> = report.cpus.iter().map(|cpu| (cpu.os_id, cpu.id)).collect();
    assert_eq!(ids, [(0, Some(0)), (1, Some(1)), (2, None), (3, Some(2))]);
}

#[test]
fn a_very_large_machine_is_truncated() {
    let report = topology((0..2000).map(processor).collect(), Source::Sysfs);
    assert_eq!(report.cpus.len(), MAX_CPUS);
    assert!(report.truncated);
    assert_eq!(report.cpus[MAX_CPUS - 1].id, Some(MAX_CPUS - 1));
}

#[test]
fn the_payload_omits_unknown_fields() {
    let value = serde_json::to_value(topology(vec![processor(0)], Source::Sysinfo)).unwrap();
    assert_eq!(
        value,
        json!({"source": "sysinfo", "heterogeneous": false, "cpus": [{"id": 0, "osId": 0, "online": true}]})
    );
}

#[test]
fn sysfs_reads_a_hybrid_intel_machine() {
    let root = TempDir::new().unwrap();
    for number in 0..4 {
        linux_cpu(root.path(), number, None, Some("1"));
    }
    write(root.path(), "cpu_core/cpus", "0-1\n");
    write(root.path(), "cpu_atom/cpus", "2-3\n");
    let report = topology(sysfs::read(root.path()).unwrap(), Source::Sysfs);
    assert_eq!(
        classes(&report),
        [
            Some(CoreClass::Performance),
            Some(CoreClass::Performance),
            Some(CoreClass::Efficiency),
            Some(CoreClass::Efficiency)
        ]
    );
    assert_eq!(report.cpus[0].package, Some(0));
}

#[test]
fn sysfs_reads_the_capacity_of_an_arm_machine() {
    let root = TempDir::new().unwrap();
    for (number, capacity) in [(0, 446), (1, 446), (2, 1024), (3, 1024)] {
        linux_cpu(root.path(), number, Some(capacity), None);
    }
    let report = topology(sysfs::read(root.path()).unwrap(), Source::Sysfs);
    assert_eq!(
        classes(&report),
        [
            Some(CoreClass::Efficiency),
            Some(CoreClass::Efficiency),
            Some(CoreClass::Performance),
            Some(CoreClass::Performance)
        ]
    );
    assert_eq!(report.cpus[2].capacity, Some(1024));
    assert_eq!(report.cpus[2].cluster, Some(0));
}

#[test]
fn sysfs_marks_a_hotplugged_processor_offline() {
    let root = TempDir::new().unwrap();
    linux_cpu(root.path(), 0, None, None);
    linux_cpu(root.path(), 1, None, Some("0"));
    linux_cpu(root.path(), 2, None, Some("1"));
    let report = topology(sysfs::read(root.path()).unwrap(), Source::Sysfs);
    let state: Vec<_> = report.cpus.iter().map(|cpu| (cpu.online, cpu.id)).collect();
    assert_eq!(state, [(true, Some(0)), (false, None), (true, Some(1))]);
    assert_eq!(report.cpus[1].package, None);
}

#[test]
fn sysfs_ignores_foreign_directories_and_negative_ids() {
    let root = TempDir::new().unwrap();
    linux_cpu(root.path(), 0, None, None);
    write(root.path(), "system/cpu/cpu0/topology/cluster_id", "-1\n");
    write(
        root.path(),
        "system/cpu/cpufreq/policy0/scaling_governor",
        "x",
    );
    write(root.path(), "system/cpu/cpuidle/current_driver", "x");
    write(root.path(), "system/cpu/possible", "0\n");
    let processors = sysfs::read(root.path()).unwrap();
    assert_eq!(processors.len(), 1);
    assert_eq!(processors[0].cluster, None);
}

#[test]
fn sysfs_without_processors_is_missing() {
    let root = TempDir::new().unwrap();
    assert!(sysfs::read(root.path()).is_none());
    fs::create_dir_all(root.path().join("system/cpu")).unwrap();
    assert!(sysfs::read(root.path()).is_none());
}

#[test]
fn cpu_lists_are_parsed_and_bounded() {
    assert_eq!(sysfs::parse_cpu_list("0-2,5,7-8\n"), [0, 1, 2, 5, 7, 8]);
    assert_eq!(sysfs::parse_cpu_list("4"), [4]);
    assert!(sysfs::parse_cpu_list("").is_empty());
    assert!(sysfs::parse_cpu_list("a-b,3-1,x").is_empty());
    assert!(sysfs::parse_cpu_list("0-4294967295").is_empty());
}

const IOREG: &str = r#"+-o cpus  <class IOPlatformDevice, id 0x10000039e, registered, matched, active, busy 0 (76 ms), retain 24>
  | {
  |   "p-core-count" = <06000000>
  |   "name" = <"cpus">
  | }
  | 
  +-o cpu0@0  <class IOPlatformDevice, id 0x10000038a, registered, matched, active, busy 0 (10 ms), retain 8>
  |   {
  |     "logical-cluster-id" = 0
  |     "die-id" = <00000000>
  |     "logical-cpu-id" = 0
  |     "cluster-id" = <00000000>
  |     "cluster-type" = <"E">
  |     "name" = <"cpu0">
  |   }
  |   
  +-o cpu1@1  <class IOPlatformDevice, id 0x10000038b, registered, matched, active, busy 0 (2 ms), retain 8>
  |   {
  |     "logical-cpu-id" = 1
  |     "cluster-id" = <00000000>
  |     "cluster-type" = <"E">
  |   }
  |   
  +-o cpu2@100  <class IOPlatformDevice, id 0x10000038c, registered, matched, active, busy 0 (2 ms), retain 8>
  |   {
  |     "logical-cpu-id" = 2
  |     "cluster-id" = <01000000>
  |     "die-id" = <00000000>
  |     "cluster-type" = <"P">
  |   }
  |   
  +-o IOInterruptController@0  <class AppleInterruptController, id 0x100000388>
  |   {
  |     "logical-cpu-id" = 99
  |   }
  |   
  +-o cpu3@101  <class IOPlatformDevice, id 0x10000038d, registered, matched, active, busy 0 (2 ms), retain 8>
  |   {
  |     "logical-cpu-id" = 3
  |     "cluster-id" = <01000000>
  |     "cluster-type" = <"P">
  |   }
"#;

#[test]
fn ioreg_reads_efficiency_and_performance_cores() {
    let processors = ioreg::parse(IOREG);
    assert_eq!(processors.len(), 4);
    let report = topology(processors, Source::Ioreg);
    assert_eq!(
        classes(&report),
        [
            Some(CoreClass::Efficiency),
            Some(CoreClass::Efficiency),
            Some(CoreClass::Performance),
            Some(CoreClass::Performance)
        ]
    );
    assert_eq!(report.cpus[2].cluster, Some(1));
    assert_eq!(report.cpus[0].package, Some(0));
    assert_eq!(report.cpus[3].package, None);
}

#[test]
fn ioreg_keeps_three_tiers_apart() {
    let text = ["M", "M", "P"]
        .iter()
        .enumerate()
        .map(|(index, letter)| {
            format!(
                "  +-o cpu{index}@{index}  <class IOPlatformDevice>\n  |   {{\n  |     \"logical-cpu-id\" = {index}\n  |     \"cluster-type\" = <\"{letter}\">\n  |   }}\n"
            )
        })
        .collect::<String>();
    let report = topology(ioreg::parse(&text), Source::Ioreg);
    assert_eq!(
        classes(&report),
        [
            Some(CoreClass::Performance),
            Some(CoreClass::Performance),
            Some(CoreClass::Performance)
        ]
    );
    assert_eq!(report.cpus[0].level, Some(1));
    assert_eq!(report.cpus[2].level, Some(0));
}

#[test]
fn ioreg_without_core_nodes_is_empty() {
    assert!(ioreg::parse("").is_empty());
    assert!(ioreg::parse("+-o cpus  <class IOPlatformDevice>\n  | {\n  | }\n").is_empty());
}

#[test]
fn ioreg_ignores_unknown_cluster_letters() {
    let text = "  +-o cpu0@0  <class X>\n  |   {\n  |     \"logical-cpu-id\" = 0\n  |     \"cluster-type\" = <\"Z9\">\n  |   }\n";
    let processors = ioreg::parse(text);
    assert_eq!(processors.len(), 1);
    assert_eq!(processors[0].class, None);
}

fn cpu_set(group: u16, index: u8, efficiency: u8) -> Vec<u8> {
    let mut record = vec![0u8; 32];
    record[0..4].copy_from_slice(&32u32.to_le_bytes());
    record[12..14].copy_from_slice(&group.to_le_bytes());
    record[14] = index;
    record[18] = efficiency;
    record
}

#[test]
fn cpu_sets_report_efficiency_classes_and_groups() {
    let buffer = [cpu_set(0, 0, 1), cpu_set(0, 1, 0), cpu_set(1, 0, 1)].concat();
    let report = topology(cpu_sets::parse(&buffer), Source::CpuSets);
    assert_eq!(
        report.cpus.iter().map(|cpu| cpu.os_id).collect::<Vec<_>>(),
        [0, 1, 64]
    );
    assert_eq!(
        classes(&report),
        [
            Some(CoreClass::Performance),
            Some(CoreClass::Efficiency),
            Some(CoreClass::Performance)
        ]
    );
}

#[test]
fn cpu_sets_stop_at_a_damaged_record() {
    let mut buffer = [cpu_set(0, 0, 0), cpu_set(0, 1, 0)].concat();
    buffer.truncate(40);
    assert_eq!(cpu_sets::parse(&buffer).len(), 1);
    let mut zero = cpu_set(0, 0, 0);
    zero[0..4].copy_from_slice(&0u32.to_le_bytes());
    assert!(cpu_sets::parse(&zero).is_empty());
    assert!(cpu_sets::parse(&[1, 2, 3]).is_empty());
}

#[test]
fn cpu_sets_skip_other_record_types() {
    let mut other = cpu_set(0, 0, 0);
    other[4..8].copy_from_slice(&1u32.to_le_bytes());
    let buffer = [other, cpu_set(0, 3, 0)].concat();
    let processors = cpu_sets::parse(&buffer);
    assert_eq!(processors.len(), 1);
    assert_eq!(processors[0].os_id, 3);
}

#[test]
fn the_provider_is_slow_and_reports_changes() {
    let provider = CpuTopology;
    assert_eq!(provider.name(), "cpuTopology");
    assert_eq!(provider.tier(), Tier::Slow);
    assert!(matches!(provider.delivery(), Delivery::OnChange { .. }));
    assert_eq!(provider.availability(), Availability::Available);
}
