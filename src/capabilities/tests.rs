use super::*;
use crate::{
    config::{self, ConfigState, FileConfig, Sampling},
    policy::{self, EntryPoint, Flags},
    scheduler::{Provider, Registration, Scheduler},
    sections::Prepared,
};
use serde_json::json;
use std::{
    sync::{Mutex, mpsc},
    thread,
    time::Instant,
};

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
            "features": ["readOnlyVolumes"],
            "policyRevision": policy.revision(),
            "readOnly": false,
            "policy": {
                "taskManagement": false,
                "workloadManagement": false,
                "dockerControl": false,
                "kubernetesControl": false,
                "processRead": false,
                "processKill": false,
                "logRead": false,
                "benchmark": false,
                "stress": false,
                "updater": false,
                "cleanup": false,
                "remoteExec": false,
                "networkInventory": false,
                "vpnInventory": false,
                "auditEvents": false,
                "trafficSummary": false,
                "startupInventory": false,
                "serviceControl": false
            },
            "engines": {
                "docker": "available",
                "kubernetes": "unavailable",
                "processes": "available"
            },
            "effective": {
                "processRead": false,
                "processKill": false,
                "dockerControl": false,
                "kubernetesControl": false,
                "logRead": false,
                "benchmark": false,
                "stress": false,
                "updater": false,
                "cleanup": false,
                "serviceControl": false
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
    assert!(effective.process_read);
    assert!(effective.log_read);

    let read_only = policy("read_only = true\n", legacy_flags());
    let effective = Effective::compute(&read_only, &all_available());
    assert!(!effective.docker_control);
    assert!(!effective.kubernetes_control);
    assert!(!effective.process_kill);
    assert!(effective.process_read);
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

fn fixed_engines(engines: Engines) -> Handle<Engines> {
    struct Fixed(Engines);

    impl Provider for Fixed {
        type Output = Engines;

        fn collect(&mut self, _context: &Context) -> Engines {
            self.0
        }
    }

    let scheduler = Scheduler::new(Duration::from_secs(1), &Sampling::default());
    let handle = scheduler.register(Registration::new("engines", Tier::Medium), Fixed(engines));
    let deadline = Instant::now() + Duration::from_secs(5);
    while handle.read().value.is_none() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(2));
    }
    handle
}

fn section(flags: Flags, engines: Engines) -> (tempfile::TempDir, CapabilitiesSection) {
    let (dir, policy) = policy::testing::handle(EntryPoint::Host, flags);
    (
        dir,
        CapabilitiesSection::new(policy, fixed_engines(engines)),
    )
}

fn prepared(section: &mut CapabilitiesSection) -> Prepared {
    let context = Context {
        interval: Duration::from_secs(1),
    };
    let value = section.collect(&context).expect("a report");
    let Delivery::OnChange { ignore, .. } = section.delivery() else {
        panic!("the report is delivered on change");
    };
    Prepared::new(value, ignore).unwrap()
}

#[test]
fn the_section_is_a_fast_on_change_provider_that_repeats_hourly() {
    let (_dir, section) = section(Flags::default(), all_available());
    assert_eq!(section.name(), "capabilities");
    assert_eq!(section.tier(), Tier::Fast);
    assert!(!section.partial());
    assert_eq!(
        section.delivery(),
        Delivery::OnChange {
            ignore: &["reportedAt"],
            refresh: REPORT_INTERVAL
        }
    );
    assert_eq!(REPORT_INTERVAL, Duration::from_secs(3600));
}

#[test]
fn the_section_is_the_contract_report_of_the_live_policy_and_engines() {
    let (_dir, mut section) = section(legacy_flags(), all_available());
    let context = Context {
        interval: Duration::from_secs(1),
    };
    let value = section.collect(&context).unwrap();
    let (_other, policy) = policy::testing::handle(EntryPoint::Host, legacy_flags());
    let expected = serde_json::to_value(Capabilities::new(
        &policy.current(),
        &all_available(),
        OffsetDateTime::UNIX_EPOCH,
    ))
    .unwrap();
    let mut actual = value.clone();
    actual["reportedAt"] = expected["reportedAt"].clone();
    assert_eq!(actual, expected);
    assert_eq!(value["effective"]["dockerControl"], true);
    assert!(value["reportedAt"].is_string());
}

struct NeverProbed(Mutex<mpsc::Receiver<()>>);

impl Provider for NeverProbed {
    type Output = Engines;

    fn collect(&mut self, _context: &Context) -> Engines {
        let _ = self.0.lock().unwrap().recv();
        Engines::default()
    }
}

#[test]
fn engines_that_were_not_probed_yet_are_reported_as_unknown() {
    let scheduler = Scheduler::new(Duration::from_secs(1), &Sampling::default());
    let (_hold, gate) = mpsc::channel();
    let handle = scheduler.register(
        Registration::new("engines", Tier::Medium),
        NeverProbed(Mutex::new(gate)),
    );
    let (_dir, policy) = policy::testing::handle(EntryPoint::Host, legacy_flags());
    let mut section = CapabilitiesSection::new(policy, handle);
    let context = Context {
        interval: Duration::from_secs(1),
    };
    let value = section.collect(&context).unwrap();
    assert_eq!(value["engines"]["docker"], "unknown");
    assert_eq!(value["effective"]["dockerControl"], false);
}

#[test]
fn only_a_policy_or_engine_change_changes_the_fingerprint_not_the_report_time() {
    let (_dir, mut first) = section(legacy_flags(), all_available());
    let (_same_dir, mut same) = section(legacy_flags(), all_available());
    let (_ro_dir, mut revoked) = section(
        Flags {
            read_only: true,
            ..legacy_flags()
        },
        all_available(),
    );
    let (_down_dir, mut engine_down) = section(
        legacy_flags(),
        Engines {
            docker: EngineState::Unavailable,
            ..all_available()
        },
    );
    let baseline = prepared(&mut first);
    thread::sleep(Duration::from_millis(5));
    assert_eq!(baseline.fingerprint(), prepared(&mut same).fingerprint());
    assert_ne!(baseline.fingerprint(), prepared(&mut revoked).fingerprint());
    assert_ne!(
        baseline.fingerprint(),
        prepared(&mut engine_down).fingerprint()
    );
}
