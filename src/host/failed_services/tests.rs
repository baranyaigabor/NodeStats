use super::{
    FailedServices, MAX_UNITS, Manager, Unit, UnitState, Unreadable, launchd, report, since,
    systemd, windows_services,
};
use crate::{
    platform::ProbeFailure,
    scheduler::{Availability, Tier},
    sections::{Delivery, SectionProvider},
};
use serde_json::json;

fn unit(name: &str, at: Option<i64>) -> Unit {
    Unit {
        name: name.into(),
        display_name: None,
        state: UnitState::Failed,
        result: None,
        exit_code: None,
        signal: None,
        since: at.and_then(since),
    }
}

const LIST: &str = "\
  auditd.service                 loaded    active   running Security Auditing Service
● backup.service                 loaded    failed   failed  Nightly backup
× mount-data.mount               loaded    failed   failed  /data
  flapper.service                loaded    activating auto-restart Flapping daemon
  stopped.service                loaded    inactive dead    Stopped on purpose
  ghost.service                  not-found inactive dead    ghost.service
not a unit row
  short.service loaded
";

#[test]
fn the_listing_picks_failed_and_restarting_units_only() {
    let listed = systemd::parse_list(LIST);
    let names: Vec<_> = listed
        .iter()
        .map(|entry| (entry.name.as_str(), entry.state))
        .collect();
    assert_eq!(
        names,
        [
            ("backup.service", UnitState::Failed),
            ("mount-data.mount", UnitState::Failed),
            ("flapper.service", UnitState::Restarting)
        ]
    );
}

const SHOW: &str = "\
Id=backup.service
ActiveState=failed
SubState=failed
Result=exit-code
ExecMainCode=1
ExecMainStatus=3
StateChangeTimestamp=@1790000000

Id=mount-data.mount
ActiveState=failed
SubState=failed
Result=timeout
ExecMainCode=0
ExecMainStatus=0
StateChangeTimestamp=@1790000500

Id=flapper.service
ActiveState=activating
SubState=auto-restart
Result=signal
ExecMainCode=2
ExecMainStatus=11
StateChangeTimestamp=@1790000900

Id=stopped.service
ActiveState=inactive
SubState=dead
Result=success
ExecMainCode=1
ExecMainStatus=0
StateChangeTimestamp=@1790000100
";

#[test]
fn systemd_units_carry_result_exit_code_signal_and_time() {
    let report = serde_json::to_value(systemd::assemble(LIST, SHOW)).unwrap();
    assert_eq!(
        report,
        json!({
            "manager": "systemd",
            "total": 3,
            "units": [
                {"name": "flapper.service", "state": "restarting", "result": "signal", "signal": 11, "since": since(1_790_000_900)},
                {"name": "mount-data.mount", "state": "failed", "result": "timeout", "since": since(1_790_000_500)},
                {"name": "backup.service", "state": "failed", "result": "exit-code", "exitCode": 3, "since": since(1_790_000_000)}
            ]
        })
    );
}

const DEBIAN_LIST: &str = "\
proc-sys-fs-binfmt_misc.automount     loaded    active   running   Arbitrary Executable File Formats File System Automount Point
dev-disk-by\\x2ddiskseq-1.device      loaded    active   plugged   VMware Virtual NVMe Disk
ssh.service                           loaded    active   running   OpenBSD Secure Shell server
np-demo.service                       loaded    failed   failed    Demo failure
systemd-fsck@dev-disk-by\\x2duuid.service loaded inactive dead      File System Check
";

const DEBIAN_SHOW: &str = "\
Result=success
ExecMainCode=0
ExecMainStatus=0
Id=ssh.service
ActiveState=active
SubState=running
StateChangeTimestamp=@1797208626

Result=exit-code
ExecMainCode=1
ExecMainStatus=1
Id=np-demo.service
ActiveState=failed
SubState=failed
StateChangeTimestamp=@1797208700
";

#[test]
fn the_output_of_systemd_257_with_escaped_names_and_unix_timestamps_is_understood() {
    let report = serde_json::to_value(systemd::assemble(DEBIAN_LIST, DEBIAN_SHOW)).unwrap();
    assert_eq!(
        report,
        json!({
            "manager": "systemd",
            "total": 1,
            "units": [
                {"name": "np-demo.service", "state": "failed", "result": "exit-code", "exitCode": 1, "since": since(1_797_208_700)}
            ]
        })
    );
}

#[test]
fn a_unit_that_recovered_between_the_calls_is_dropped() {
    let show = "Id=backup.service\nActiveState=active\nSubState=running\nResult=success\n";
    let report = serde_json::to_value(systemd::assemble(LIST, show)).unwrap();
    assert_eq!(report["total"], 0);
    assert_eq!(report["units"], json!([]));
}

#[test]
fn a_stopped_unit_with_result_success_is_never_reported() {
    let list = "  stopped.service loaded inactive dead Stopped\n";
    assert!(systemd::parse_list(list).is_empty());
    let report = serde_json::to_value(systemd::assemble(list, SHOW)).unwrap();
    assert_eq!(report["total"], 0);
}

#[test]
fn missing_show_data_keeps_the_unit_without_details() {
    let show = "Id=backup.service\nActiveState=failed\nSubState=failed\n";
    let report = serde_json::to_value(systemd::assemble(LIST, show)).unwrap();
    assert_eq!(
        report["units"],
        json!([{"name": "backup.service", "state": "failed"}])
    );
}

#[test]
fn show_output_is_split_at_blank_lines() {
    let blocks = systemd::parse_show(SHOW);
    assert_eq!(blocks.len(), 4);
    assert_eq!(blocks[1]["Id"], "mount-data.mount");
    assert!(systemd::parse_show("").is_empty());
    assert!(systemd::parse_show("\n\ngarbage line\n").is_empty());
}

#[test]
fn timestamps_are_exact_or_absent() {
    assert_eq!(systemd::parse_timestamp("@1790000000"), Some(1_790_000_000));
    assert_eq!(
        systemd::parse_timestamp("@1790000000.25"),
        Some(1_790_000_000)
    );
    assert_eq!(
        systemd::parse_timestamp("Mon 2026-12-14 01:02:03 UTC"),
        Some(1_797_210_123)
    );
    assert_eq!(
        systemd::parse_timestamp("Mon 2026-12-14 01:02:03 CET"),
        None
    );
    assert_eq!(systemd::parse_timestamp("n/a"), None);
    assert_eq!(systemd::parse_timestamp(""), None);
    assert_eq!(systemd::parse_timestamp("@0"), None);
    assert_eq!(
        systemd::parse_timestamp("Mon 2026-13-40 25:61:61 UTC"),
        None
    );
}

const LAUNCHD: &str = "PID\tStatus\tLabel
-\t0\tcom.example.idle
523\t0\tcom.example.running
-\t78\tcom.example.broken
-\t-11\tcom.example.crashed
-\t-15\tcom.example.stopped
-\t-9\tcom.apple.progressd
-\t1\tapplication.com.example.123.456
-\t1\t[0x0x1234].anonymous.sh
-\tx\tcom.example.garbage
-\t3
-\t3\t\t
";

#[test]
fn launchd_reports_non_zero_exits_but_not_orderly_stops_or_vendor_noise() {
    let units = launchd::parse(LAUNCHD);
    let summary: Vec<_> = units
        .iter()
        .map(|unit| (unit.name.as_str(), unit.exit_code, unit.signal))
        .collect();
    assert_eq!(
        summary,
        [
            ("com.example.broken", Some(78), None),
            ("com.example.crashed", None, Some(11))
        ]
    );
    assert_eq!(units[0].result.as_deref(), Some("exit-code"));
    assert_eq!(units[1].result.as_deref(), Some("signal"));
    assert!(units.iter().all(|unit| unit.since.is_none()));
}

#[test]
fn a_running_job_with_an_old_failure_status_is_not_reported() {
    assert!(launchd::parse("PID\tStatus\tLabel\n812\t1\tcom.example.up\n").is_empty());
}

const SERVICES: &str = r#"[
  {"name":"Backup","displayName":"Backup Agent","exitCode":1,"specificExitCode":0,"triggerStart":false},
  {"name":"Delayed","displayName":"Delayed Start","exitCode":1077,"specificExitCode":0,"triggerStart":false},
  {"name":"Custom","displayName":"","exitCode":1066,"specificExitCode":42,"triggerStart":false},
  {"name":"SelfStopped","displayName":"Self Stopped","exitCode":1066,"specificExitCode":0,"triggerStart":false},
  {"name":"Rebooted","displayName":"Needs Reboot","exitCode":3010,"specificExitCode":0},
  {"name":"OnDemand","displayName":"Starts On Demand","exitCode":1,"specificExitCode":0,"triggerStart":true},
  {"name":"OnDemandNever","displayName":"Never Started","exitCode":1077,"specificExitCode":0,"triggerStart":true},
  {"name":"Clean","displayName":"Clean","exitCode":0,"specificExitCode":0,"triggerStart":false}
]"#;

#[test]
fn windows_services_report_abnormal_exits_only() {
    let report = windows_services::assemble(SERVICES).unwrap();
    let value = serde_json::to_value(report).unwrap();
    assert_eq!(
        value,
        json!({
            "manager": "windowsServices",
            "total": 2,
            "excluded": {"triggerStart": 2, "benignExitCode": 3},
            "units": [
                {"name": "Backup", "displayName": "Backup Agent", "state": "failed", "result": "exit-code", "exitCode": 1},
                {"name": "Custom", "state": "failed", "result": "exit-code", "exitCode": 42}
            ]
        })
    );
}

#[test]
fn a_service_that_starts_on_demand_is_counted_and_never_listed() {
    let text = r#"[{"name":"W32Time","exitCode":1,"triggerStart":true}]"#;
    let parsed = windows_services::parse(text).unwrap();
    assert!(parsed.units.is_empty());
    assert_eq!(
        (
            parsed.excluded.trigger_start,
            parsed.excluded.benign_exit_code
        ),
        (1, 0)
    );
}

#[test]
fn a_service_chosen_exit_code_of_zero_is_a_normal_stop() {
    let text = r#"[{"name":"Quiet","exitCode":1066,"specificExitCode":0}]"#;
    let parsed = windows_services::parse(text).unwrap();
    assert!(parsed.units.is_empty());
    assert_eq!(parsed.excluded.benign_exit_code, 1);
}

#[test]
fn a_report_without_exclusions_omits_the_counts() {
    let value = serde_json::to_value(
        windows_services::assemble(r#"[{"name":"Backup","exitCode":5}]"#).unwrap(),
    )
    .unwrap();
    assert!(value.get("excluded").is_none());
    assert_eq!(value["units"][0]["exitCode"], 5);
}

#[test]
fn windows_services_accept_an_empty_list_and_reject_garbage() {
    assert_eq!(
        serde_json::to_value(windows_services::assemble("[]").unwrap()).unwrap()["total"],
        0
    );
    assert_eq!(
        serde_json::to_value(windows_services::assemble("  \r\n").unwrap()).unwrap()["total"],
        0
    );
    assert!(windows_services::assemble("not json").is_none());
    assert!(windows_services::assemble("{\"name\":\"x\"}").is_none());
}

#[test]
fn the_list_is_bounded_newest_first_and_counts_the_rest() {
    let units: Vec<_> = (0..MAX_UNITS + 20)
        .map(|index| unit(&format!("u{index:03}"), Some(1_790_000_000 + index as i64)))
        .collect();
    let value = serde_json::to_value(report(Manager::Systemd, units)).unwrap();
    assert_eq!(value["total"], MAX_UNITS + 20);
    assert_eq!(value["truncated"], true);
    assert_eq!(value["units"].as_array().unwrap().len(), MAX_UNITS);
    assert_eq!(value["units"][0]["name"], format!("u{:03}", MAX_UNITS + 19));
}

#[test]
fn units_without_a_time_come_last_and_sort_by_name() {
    let value = serde_json::to_value(report(
        Manager::Launchd,
        vec![
            unit("b", None),
            unit("a", None),
            unit("z", Some(1_790_000_000)),
        ],
    ))
    .unwrap();
    let names: Vec<_> = value["units"]
        .as_array()
        .unwrap()
        .iter()
        .map(|unit| unit["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["z", "a", "b"]);
}

#[test]
fn probe_failures_map_to_availability() {
    assert_eq!(
        Unreadable::from(ProbeFailure::Missing),
        Unreadable::Unsupported
    );
    assert_eq!(Unreadable::from(ProbeFailure::Denied), Unreadable::Denied);
    assert_eq!(Unreadable::from(ProbeFailure::Failed), Unreadable::Failed);
    assert_eq!(
        Unreadable::from(ProbeFailure::Rejected(3)),
        Unreadable::Failed
    );
}

#[test]
fn the_provider_tracks_why_a_read_failed() {
    let mut provider = FailedServices::new();
    assert_eq!(provider.availability(), Availability::Available);
    assert!(provider.apply(Err(Unreadable::Denied)).is_none());
    assert_eq!(provider.availability(), Availability::Denied);
    assert!(provider.apply(Err(Unreadable::Unsupported)).is_none());
    assert_eq!(provider.availability(), Availability::Unsupported);
    assert!(provider.apply(Err(Unreadable::Failed)).is_none());
    assert_eq!(provider.availability(), Availability::Available);
    let value = provider
        .apply(Ok(report(Manager::Systemd, Vec::new())))
        .unwrap();
    assert_eq!(value["total"], 0);
    assert_eq!(value["units"], json!([]));
}

#[test]
fn the_provider_is_slow_and_reports_changes() {
    let provider = FailedServices::new();
    assert_eq!(provider.name(), "failedServices");
    assert_eq!(provider.tier(), Tier::Slow);
    assert!(matches!(provider.delivery(), Delivery::OnChange { .. }));
}
