use super::*;
use crate::{
    config::{self, ConfigState, FileConfig},
    policy::{EntryPoint, Flags},
};
use serde_json::json;

fn policy(config: &str, flags: Flags) -> Policy {
    Policy::resolve(
        EntryPoint::Host,
        &if config.is_empty() {
            ConfigState::Missing
        } else {
            config::parse(config)
        },
        &Ok(FileConfig::default()),
        flags,
    )
}

fn legacy_flags() -> Flags {
    Flags {
        allow_task_management: true,
        allow_workload_management: true,
        ..Flags::default()
    }
}

fn engines(docker: EngineState, kubernetes: EngineState, processes: EngineState) -> Engines {
    Engines {
        docker,
        kubernetes,
        processes,
    }
}

fn all_available() -> Engines {
    engines(
        EngineState::Available,
        EngineState::Available,
        EngineState::Available,
    )
}

#[test]
fn report_has_exactly_the_shape_of_the_contract() {
    let policy = policy("", Flags::default());
    let engines = engines(
        EngineState::Available,
        EngineState::Unavailable,
        EngineState::Available,
    );
    let report = Capabilities::new(&policy, &engines, OffsetDateTime::UNIX_EPOCH);
    assert_eq!(
        serde_json::to_value(&report).unwrap(),
        json!({
            "version": 1,
            "agentVersion": env!("CARGO_PKG_VERSION"),
            "policyRevision": policy.revision(),
            "readOnly": false,
            "policy": {
                "taskManagement": false,
                "workloadManagement": false,
                "dockerControl": false,
                "kubernetesControl": false,
                "processKill": false,
                "logRead": false,
                "benchmark": false,
                "updater": false,
                "cleanup": false,
                "remoteExec": false
            },
            "engines": {
                "docker": "available",
                "kubernetes": "unavailable",
                "processes": "available"
            },
            "effective": {
                "processKill": false,
                "dockerControl": false,
                "kubernetesControl": false,
                "logRead": false,
                "benchmark": false,
                "updater": false,
                "cleanup": false
            },
            "reportedAt": "1970-01-01T00:00:00Z"
        })
    );
}

#[test]
fn effective_is_the_intersection_of_policy_engines_and_read_only() {
    let granted = policy("", legacy_flags());
    let effective = Effective::compute(
        &granted,
        &engines(
            EngineState::Available,
            EngineState::Unavailable,
            EngineState::Denied,
        ),
    );
    assert!(effective.docker_control);
    assert!(!effective.kubernetes_control);
    assert!(!effective.process_kill);
    assert!(effective.log_read);

    let read_only = policy("read_only = true\n", legacy_flags());
    let effective = Effective::compute(&read_only, &all_available());
    assert!(!effective.docker_control);
    assert!(!effective.kubernetes_control);
    assert!(!effective.process_kill);
    assert!(effective.log_read);
}

#[test]
fn unknown_or_missing_engines_enable_nothing() {
    let granted = policy("", legacy_flags());
    let unknown = Effective::compute(&granted, &Engines::default());
    assert!(!unknown.docker_control && !unknown.process_kill && !unknown.log_read);
    let none = engines(
        EngineState::Unavailable,
        EngineState::Unavailable,
        EngineState::Unavailable,
    );
    assert!(!Effective::compute(&granted, &none).log_read);
}

#[test]
fn a_specific_key_without_its_master_switch_is_not_effective() {
    let partial = policy(
        "allow_docker_control = true\nallow_process_kill = true\n",
        Flags::default(),
    );
    let effective = Effective::compute(&partial, &all_available());
    assert!(!effective.docker_control);
    assert!(!effective.process_kill);
    let full = policy(
        "allow_docker_control = true\nallow_workload_management = true\n",
        Flags::default(),
    );
    assert!(Effective::compute(&full, &all_available()).docker_control);
}

#[test]
fn new_capabilities_follow_policy_only() {
    let policy = policy(
        "allow_benchmark = true\nallow_cleanup = true\n",
        Flags::default(),
    );
    let effective = Effective::compute(&policy, &Engines::default());
    assert!(effective.benchmark && effective.cleanup);
    assert!(!effective.updater);
}

#[test]
fn reporter_sends_on_startup_then_stays_quiet_until_something_changes() {
    let granted = policy("", legacy_flags());
    let engines = all_available();
    let mut reporter = Reporter::default();
    let start = Instant::now();

    let first = reporter
        .due(&granted, &engines, start, OffsetDateTime::UNIX_EPOCH)
        .expect("startup report");
    assert!(
        reporter
            .due(&granted, &engines, start, OffsetDateTime::UNIX_EPOCH)
            .is_some(),
        "an unconfirmed report is retried"
    );
    reporter.confirm(&first, start);
    assert!(
        reporter
            .due(
                &granted,
                &engines,
                start + Duration::from_secs(30),
                OffsetDateTime::UNIX_EPOCH
            )
            .is_none()
    );
}

#[test]
fn reporter_sends_when_policy_or_engine_reachability_changes() {
    let engines = all_available();
    let before = policy("", legacy_flags());
    let after = policy("read_only = true\n", legacy_flags());
    let mut reporter = Reporter::default();
    let start = Instant::now();
    let first = reporter
        .due(&before, &engines, start, OffsetDateTime::UNIX_EPOCH)
        .unwrap();
    reporter.confirm(&first, start);

    let revoked = reporter
        .due(&after, &engines, start, OffsetDateTime::UNIX_EPOCH)
        .expect("a policy change is reported");
    assert!(revoked.read_only);
    reporter.confirm(&revoked, start);

    let engines_down = Engines {
        docker: EngineState::Unavailable,
        ..engines
    };
    let lost = reporter
        .due(&after, &engines_down, start, OffsetDateTime::UNIX_EPOCH)
        .expect("an engine change is reported");
    assert!(!lost.effective().docker_control);
    reporter.confirm(&lost, start);
    assert!(
        reporter
            .due(&after, &engines_down, start, OffsetDateTime::UNIX_EPOCH)
            .is_none()
    );
}

#[test]
fn reporter_repeats_at_least_once_per_hour() {
    let granted = policy("", legacy_flags());
    let engines = all_available();
    let mut reporter = Reporter::default();
    let start = Instant::now();
    let first = reporter
        .due(&granted, &engines, start, OffsetDateTime::UNIX_EPOCH)
        .unwrap();
    reporter.confirm(&first, start);
    let almost = start + REPORT_INTERVAL - Duration::from_secs(1);
    assert!(
        reporter
            .due(&granted, &engines, almost, OffsetDateTime::UNIX_EPOCH)
            .is_none()
    );
    assert!(
        reporter
            .due(
                &granted,
                &engines,
                start + REPORT_INTERVAL,
                OffsetDateTime::UNIX_EPOCH
            )
            .is_some()
    );
}
