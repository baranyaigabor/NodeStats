use super::{
    OsLimits, Reason, State,
    descriptors::{
        self, Counted, Limit, ProcessTable, TOP_PROCESSES, Usage, parse_file_max, parse_file_nr,
        parse_open_files_limit,
    },
    inodes::{self, InodeCounts, MAX_FILESYSTEMS, Mount},
    percent,
};
use crate::{
    scheduler::{Availability, Context, Tier},
    sections::SectionProvider,
};
use serde_json::json;
use std::{
    fs,
    path::Path,
    time::{Duration, Instant},
};
use tempfile::TempDir;

fn mount(path: &str, fs_type: &str) -> Mount {
    Mount {
        path: path.into(),
        fs_type: fs_type.into(),
    }
}

fn counts(total: u64, free: u64) -> Option<InodeCounts> {
    Some(InodeCounts { total, free })
}

fn json_of(value: &impl serde::Serialize) -> serde_json::Value {
    serde_json::to_value(value).unwrap()
}

#[test]
fn inode_usage_is_total_minus_free() {
    let report = inodes::report(&[mount("/", "ext4")], |_| counts(1000, 250));
    assert_eq!(
        json_of(&report)["filesystems"][0],
        json!({
            "mount": "/", "id": crate::metrics::id("/"), "fsType": "ext4", "state": "ok",
            "total": 1000, "used": 750, "free": 250, "percent": 75.0
        })
    );
}

#[test]
fn a_filesystem_without_inodes_is_unsupported_and_not_zero() {
    let report = inodes::report(&[mount("/boot/efi", "vfat")], |_| counts(0, 0));
    let row = &json_of(&report)["filesystems"][0];
    assert_eq!(row["state"], "unsupported");
    assert_eq!(row["reason"], "noInodeAccounting");
    assert!(
        row.get("total").is_none() && row.get("used").is_none() && row.get("percent").is_none()
    );
}

#[test]
fn a_vanished_volume_is_unknown_and_the_rest_is_still_reported() {
    let report = inodes::report(&[mount("/gone", "ext4"), mount("/data", "xfs")], |path| {
        (path == "/data").then_some(InodeCounts { total: 10, free: 5 })
    });
    let rows = &json_of(&report)["filesystems"];
    assert_eq!(rows[0]["state"], "unknown");
    assert_eq!(rows[0]["reason"], "unreadable");
    assert_eq!(rows[1]["state"], "ok");
}

#[test]
fn a_network_filesystem_is_never_read() {
    let mut reads = 0;
    let report = inodes::report(
        &[mount("/mnt/share", "NFS4"), mount("/mnt/cifs", "cifs")],
        |_| {
            reads += 1;
            counts(1, 1)
        },
    );
    assert_eq!(reads, 0);
    assert_eq!(json_of(&report)["filesystems"][0]["reason"], "network");
}

#[test]
fn counters_that_disagree_never_go_negative() {
    let report = inodes::report(&[mount("/", "ext4")], |_| counts(10, 99));
    let row = &json_of(&report)["filesystems"][0];
    assert_eq!(row["used"], 0);
    assert_eq!(row["free"], 10);
}

#[test]
fn many_filesystems_are_truncated() {
    let mounts: Vec<_> = (0..MAX_FILESYSTEMS + 5)
        .map(|index| mount(&format!("/m{index}"), "ext4"))
        .collect();
    let report = json_of(&inodes::report(&mounts, |_| counts(10, 1)));
    assert_eq!(
        report["filesystems"].as_array().unwrap().len(),
        MAX_FILESYSTEMS
    );
    assert_eq!(report["truncated"], true);
}

#[test]
fn the_unsupported_inode_report_lists_nothing() {
    assert_eq!(
        json_of(&inodes::Inodes::unsupported()),
        json!({"state": "unsupported", "filesystems": []})
    );
}

#[cfg(unix)]
#[test]
fn statvfs_reads_the_temporary_directory_and_rejects_a_missing_path() {
    let directory = TempDir::new().unwrap();
    let counts = inodes::statvfs(directory.path().to_str().unwrap());
    assert!(counts.is_some());
    assert!(inodes::statvfs("/definitely/not/here").is_none());
}

#[test]
fn file_nr_is_parsed_with_and_without_a_limit() {
    assert_eq!(
        parse_file_nr("3456\t0\t9223372036854775807\n"),
        Some((3456, Some(Limit::Unlimited)))
    );
    assert_eq!(
        parse_file_nr("100\t20\t1000\n"),
        Some((80, Some(Limit::Finite(1000))))
    );
    assert_eq!(parse_file_nr("100 0\n"), Some((100, None)));
    assert_eq!(parse_file_nr(""), None);
    assert_eq!(parse_file_nr("x y z"), None);
    assert_eq!(parse_file_max("1048576\n"), Some(Limit::Finite(1_048_576)));
    assert_eq!(parse_file_max("nope"), None);
}

#[test]
fn the_soft_open_files_limit_is_read_from_the_limits_table() {
    let table = "Limit                     Soft Limit           Hard Limit           Units     \n\
Max cpu time              unlimited            unlimited            seconds   \n\
Max open files            1024                 524288               files     \n";
    assert_eq!(parse_open_files_limit(table), Some(Limit::Finite(1024)));
    let unlimited = "Max open files            unlimited            unlimited            files\n";
    assert_eq!(parse_open_files_limit(unlimited), Some(Limit::Unlimited));
    assert_eq!(
        parse_open_files_limit("Max cpu time unlimited unlimited seconds\n"),
        None
    );
    assert_eq!(parse_open_files_limit("Max open files garbage\n"), None);
}

#[test]
fn a_missing_limit_keeps_the_percentage_unknown() {
    assert_eq!(json_of(&Usage::new(7, None)), json!({"used": 7}));
    assert_eq!(
        json_of(&Usage::new(7, Some(Limit::Unlimited))),
        json!({"used": 7, "unlimited": true})
    );
    assert_eq!(
        json_of(&Usage::new(7, Some(Limit::Finite(0)))),
        json!({"used": 7})
    );
    assert_eq!(
        json_of(&Usage::new(50, Some(Limit::Finite(200)))),
        json!({"used": 50, "limit": 200, "percent": 25.0})
    );
}

#[test]
fn percentages_are_rounded_to_two_decimals() {
    assert_eq!(percent(1, 3), 33.33);
    assert_eq!(percent(2, 3), 66.67);
    assert_eq!(percent(0, 5), 0.);
}

fn fake_process(root: &Path, pid: u32, name: &str, open: usize, limits: Option<&str>) {
    let directory = root.join(pid.to_string());
    fs::create_dir_all(directory.join("fd")).unwrap();
    for index in 0..open {
        fs::write(directory.join("fd").join(index.to_string()), "").unwrap();
    }
    fs::write(directory.join("comm"), format!("{name}\n")).unwrap();
    if let Some(limits) = limits {
        fs::write(
            directory.join("limits"),
            format!("Max open files            {limits}                 {limits}                 files\n"),
        )
        .unwrap();
    }
}

fn fake_proc() -> TempDir {
    let root = TempDir::new().unwrap();
    fs::create_dir_all(root.path().join("sys/fs")).unwrap();
    fs::write(root.path().join("sys/fs/file-nr"), "640\t0\t1000\n").unwrap();
    root
}

fn far_deadline() -> Instant {
    Instant::now() + Duration::from_secs(60)
}

#[test]
fn processes_are_ranked_by_the_share_of_their_own_limit() {
    let root = fake_proc();
    fake_process(root.path(), 10, "heavy", 30, Some("1024"));
    fake_process(root.path(), 11, "tight", 9, Some("10"));
    fake_process(root.path(), 12, "nolimit", 50, None);
    let report = json_of(&descriptors::read(root.path(), far_deadline()));
    assert_eq!(report["state"], "ok");
    assert_eq!(
        report["system"],
        json!({"used": 640, "limit": 1000, "percent": 64.0})
    );
    let names: Vec<_> = report["processes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|process| process["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(names, ["tight", "heavy", "nolimit"]);
    assert_eq!(report["processes"][2].get("limit"), None);
    assert_eq!(report["scanned"], 3);
}

#[test]
fn only_the_busiest_processes_are_listed() {
    let root = fake_proc();
    for pid in 1..=(TOP_PROCESSES as u32 + 3) {
        fake_process(root.path(), pid, "p", pid as usize, Some("100"));
    }
    let report = json_of(&descriptors::read(root.path(), far_deadline()));
    assert_eq!(report["processes"].as_array().unwrap().len(), TOP_PROCESSES);
    assert_eq!(report["processes"][0]["pid"], TOP_PROCESSES + 3);
}

#[test]
fn a_process_that_exits_during_the_scan_is_skipped() {
    let root = fake_proc();
    fake_process(root.path(), 20, "alive", 2, Some("10"));
    fs::create_dir_all(root.path().join("21")).unwrap();
    fs::create_dir_all(root.path().join("self")).unwrap();
    let report = json_of(&descriptors::read(root.path(), far_deadline()));
    assert_eq!(report["scanned"], 1);
    assert_eq!(report["unreadable"], 0);
}

#[cfg(unix)]
#[test]
fn an_unreadable_process_is_counted_and_not_listed() {
    use std::os::unix::fs::PermissionsExt;
    let root = fake_proc();
    fake_process(root.path(), 30, "secret", 1, Some("10"));
    let fd = root.path().join("30/fd");
    fs::set_permissions(&fd, fs::Permissions::from_mode(0o0)).unwrap();
    let readable = fs::read_dir(&fd).is_ok();
    let report = json_of(&descriptors::read(root.path(), far_deadline()));
    fs::set_permissions(&fd, fs::Permissions::from_mode(0o755)).unwrap();
    if !readable {
        assert_eq!(report["unreadable"], 1);
        assert!(report["processes"].as_array().unwrap().is_empty());
    }
}

#[test]
fn an_exhausted_budget_truncates_the_scan() {
    let root = fake_proc();
    fake_process(root.path(), 40, "late", 1, Some("10"));
    let report = json_of(&descriptors::read(root.path(), Instant::now()));
    assert_eq!(report["truncated"], true);
    assert_eq!(report["scanned"], 0);
    assert_eq!(report["state"], "ok");
}

#[test]
fn a_missing_proc_directory_is_unknown() {
    let report = json_of(&descriptors::read(
        Path::new("/definitely/not/proc"),
        far_deadline(),
    ));
    assert_eq!(report["state"], "unknown");
    assert_eq!(report["reason"], "unreadable");
    assert!(report.get("system").is_none());
}

#[test]
fn the_system_limit_falls_back_to_file_max() {
    let root = TempDir::new().unwrap();
    fs::create_dir_all(root.path().join("sys/fs")).unwrap();
    fs::write(root.path().join("sys/fs/file-nr"), "50 0\n").unwrap();
    fs::write(root.path().join("sys/fs/file-max"), "500\n").unwrap();
    let report = json_of(&descriptors::read(root.path(), far_deadline()));
    assert_eq!(
        report["system"],
        json!({"used": 50, "limit": 500, "percent": 10.0})
    );
}

#[test]
fn unsupported_descriptors_carry_no_value() {
    assert_eq!(
        json_of(&descriptors::Descriptors::unsupported()),
        json!({"state": "unsupported", "processes": [], "scanned": 0, "unreadable": 0})
    );
}

#[test]
fn the_states_and_reasons_use_their_documented_names() {
    assert_eq!(json_of(&State::Unsupported), json!("unsupported"));
    assert_eq!(
        json_of(&Reason::NoInodeAccounting),
        json!("noInodeAccounting")
    );
}

#[test]
fn the_provider_is_slow_and_available_where_the_sources_exist() {
    let provider = OsLimits;
    assert_eq!(provider.name(), "osLimits");
    assert_eq!(provider.tier(), Tier::Slow);
    let expected = if cfg!(unix) {
        Availability::Available
    } else {
        Availability::Unsupported
    };
    assert_eq!(provider.availability(), expected);
}

#[test]
fn a_platform_without_limits_reports_no_payload() {
    let mut provider = OsLimits;
    let context = Context {
        interval: Duration::from_secs(1),
    };
    assert_eq!(provider.collect(&context).is_none(), !cfg!(unix));
}

struct FakeTable {
    processes: Vec<(u32, &'static str, Option<u64>, Option<Limit>)>,
    unreadable: Vec<u32>,
}

impl FakeTable {
    fn entry(&self, pid: u32) -> Option<&(u32, &'static str, Option<u64>, Option<Limit>)> {
        self.processes.iter().find(|entry| entry.0 == pid)
    }
}

impl ProcessTable for FakeTable {
    fn pids(&mut self) -> Vec<u32> {
        let mut pids: Vec<u32> = self.processes.iter().map(|entry| entry.0).collect();
        pids.extend(&self.unreadable);
        pids
    }

    fn count(&mut self, pid: u32) -> Counted {
        if self.unreadable.contains(&pid) {
            return Counted::Unreadable;
        }
        match self.entry(pid).and_then(|entry| entry.2) {
            Some(used) => Counted::Open(used),
            None => Counted::Vanished,
        }
    }

    fn name(&mut self, pid: u32) -> String {
        self.entry(pid)
            .map(|entry| entry.1.to_owned())
            .unwrap_or_default()
    }

    fn limit(&mut self, pid: u32) -> Option<Limit> {
        self.entry(pid).and_then(|entry| entry.3)
    }
}

#[test]
fn a_table_without_limits_ranks_by_count_and_never_invents_a_limit() {
    let mut table = FakeTable {
        processes: vec![
            (1, "small", Some(4), None),
            (2, "big", Some(900), None),
            (3, "gone", None, None),
        ],
        unreadable: vec![4, 5],
    };
    let report = json_of(&descriptors::scan(
        Some(Usage::new(640, Some(Limit::Finite(1000)))),
        &mut table,
        far_deadline(),
    ));
    assert_eq!(report["state"], "ok");
    assert_eq!(report["scanned"], 4);
    assert_eq!(report["unreadable"], 2);
    assert_eq!(
        report["processes"],
        json!([
            {"pid": 2, "name": "big", "used": 900},
            {"pid": 1, "name": "small", "used": 4}
        ])
    );
}

#[test]
fn a_table_that_cannot_be_read_at_all_is_unknown() {
    let mut table = FakeTable {
        processes: Vec::new(),
        unreadable: Vec::new(),
    };
    let report = json_of(&descriptors::scan(None, &mut table, far_deadline()));
    assert_eq!(report["state"], "unknown");
    assert_eq!(report["reason"], "unreadable");
}
