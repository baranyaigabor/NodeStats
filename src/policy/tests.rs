use super::*;
use crate::config::CONFIG_FILE;
use std::fs;

const NO_ENV: fn(&str) -> Option<String> = |_| None;

fn file(text: &str) -> ConfigState {
    config::parse(text)
}

fn no_env() -> Result<FileConfig, String> {
    Ok(FileConfig::default())
}

fn host(file: &ConfigState, env: &Result<FileConfig, String>, flags: Flags) -> Policy {
    Policy::resolve(EntryPoint::Host, file, env, flags)
}

fn granted(policy: &Policy) -> Vec<&'static str> {
    [
        Capability::TaskManagement,
        Capability::WorkloadManagement,
        Capability::DockerControl,
        Capability::KubernetesControl,
        Capability::ProcessKill,
        Capability::LogRead,
        Capability::Benchmark,
        Capability::Updater,
        Capability::Cleanup,
        Capability::ServiceControl,
        Capability::RemoteExec,
    ]
    .into_iter()
    .filter(|capability| policy.permits(*capability))
    .map(Capability::name)
    .collect()
}

use crate::engines::FixedReachability as Fixed;

fn handle(dir: &tempfile::TempDir, entry: EntryPoint, flags: Flags) -> Arc<PolicyHandle> {
    PolicyHandle::load(entry, Some(dir.path().to_path_buf()), flags, &NO_ENV)
}

fn authority<'a>(
    policy: &'a PolicyHandle,
    reachability: &'a dyn Reachability,
    state_age_secs: u64,
) -> Authority<'a> {
    Authority {
        policy,
        reachability,
        freshness: Freshness {
            state_age: Duration::from_secs(state_age_secs),
            max_state_age: Duration::from_secs(5),
        },
    }
}

#[test]
fn host_defaults_allow_nothing() {
    let policy = host(&ConfigState::Missing, &no_env(), Flags::default());
    assert!(granted(&policy).is_empty());
    assert!(!policy.read_only());
}

#[test]
fn legacy_task_flag_maps_to_task_management_and_process_kill() {
    let flags = Flags {
        allow_task_management: true,
        ..Flags::default()
    };
    let policy = host(&ConfigState::Missing, &no_env(), flags);
    assert_eq!(granted(&policy), ["taskManagement", "processKill"]);
    assert!(policy.allows(Capability::ProcessRead));
    assert!(!Capability::ProcessRead.is_write());

    let read_only = host(&file("read_only = true\n"), &no_env(), flags);
    assert!(read_only.allows(Capability::ProcessRead));
    assert!(!read_only.allows(Capability::ProcessKill));

    let desktop = Policy::resolve(
        EntryPoint::DesktopLocal,
        &ConfigState::Missing,
        &no_env(),
        Flags::default(),
    );
    assert!(desktop.allows(Capability::ProcessRead));
}

#[test]
fn legacy_workload_flag_maps_to_workload_docker_kubernetes_and_logs() {
    let flags = Flags {
        allow_workload_management: true,
        ..Flags::default()
    };
    let policy = host(&ConfigState::Missing, &no_env(), flags);
    assert_eq!(
        granted(&policy),
        [
            "workloadManagement",
            "dockerControl",
            "kubernetesControl",
            "logRead"
        ]
    );
}

#[test]
fn new_capabilities_stay_off_when_both_legacy_flags_are_given() {
    let flags = Flags {
        allow_task_management: true,
        allow_workload_management: true,
        ..Flags::default()
    };
    let policy = host(&ConfigState::Missing, &no_env(), flags);
    for off in ["benchmark", "updater", "cleanup", "remoteExec"] {
        assert!(!granted(&policy).contains(&off), "{off}");
    }
}

#[test]
fn desktop_local_keeps_the_legacy_controls_and_leaves_new_ones_off() {
    let policy = Policy::resolve(
        EntryPoint::DesktopLocal,
        &ConfigState::Missing,
        &no_env(),
        Flags::default(),
    );
    assert_eq!(
        granted(&policy),
        [
            "taskManagement",
            "workloadManagement",
            "dockerControl",
            "kubernetesControl",
            "processKill",
            "logRead"
        ]
    );
}

#[test]
fn configuration_can_narrow_the_desktop_local_defaults() {
    let narrowed = file("allow_docker_control = false\nallow_process_kill = false\n");
    let policy = Policy::resolve(
        EntryPoint::DesktopLocal,
        &narrowed,
        &no_env(),
        Flags::default(),
    );
    assert!(!policy.permits(Capability::DockerControl));
    assert!(!policy.permits(Capability::ProcessKill));
    assert!(policy.permits(Capability::KubernetesControl));
}

#[test]
fn flags_beat_environment_beats_file_beats_defaults() {
    let from_file = file("allow_cleanup = true\nallow_benchmark = true\nallow_updater = true\n");
    let from_env = Ok(FileConfig {
        allow_benchmark: Some(false),
        allow_cleanup: Some(false),
        ..FileConfig::default()
    });
    let flags = Flags {
        allow_workload_management: true,
        ..Flags::default()
    };
    let policy = host(&from_file, &from_env, flags);
    assert!(policy.permits(Capability::Updater));
    assert!(!policy.permits(Capability::Benchmark));
    assert!(!policy.permits(Capability::Cleanup));
    assert!(policy.permits(Capability::DockerControl));
}

#[test]
fn specific_keys_refine_a_legacy_switch_of_the_same_layer() {
    let policy = host(
        &file("allow_workload_management = true\nallow_docker_control = false\n"),
        &no_env(),
        Flags::default(),
    );
    assert!(!policy.permits(Capability::DockerControl));
    assert!(policy.permits(Capability::KubernetesControl));
    assert!(policy.permits(Capability::LogRead));
}

#[test]
fn global_read_only_overrides_every_write_capability_but_keeps_reads() {
    let flags = Flags {
        allow_task_management: true,
        allow_workload_management: true,
        ..Flags::default()
    };
    let policy = host(
        &file("read_only = true\nallow_benchmark = true\n"),
        &no_env(),
        flags,
    );
    assert!(policy.read_only());
    assert_eq!(
        granted(&policy),
        ["taskManagement", "workloadManagement", "logRead"]
    );
    assert!(policy.grants().get(Capability::DockerControl));
}

#[test]
fn read_only_is_sticky_across_sources() {
    let from_env = Ok(FileConfig {
        read_only: Some(false),
        ..FileConfig::default()
    });
    let policy = host(&file("read_only = true\n"), &from_env, Flags::default());
    assert!(policy.read_only());
    let flag_only = Flags {
        read_only: true,
        allow_workload_management: true,
        ..Flags::default()
    };
    let policy = host(&ConfigState::Missing, &no_env(), flag_only);
    assert!(!policy.permits(Capability::DockerControl));
}

#[test]
fn invalid_configuration_fails_closed_and_names_the_reason() {
    let flags = Flags {
        allow_task_management: true,
        allow_workload_management: true,
        ..Flags::default()
    };
    let policy = host(&file("allow_docker_contol = true\n"), &no_env(), flags);
    assert!(policy.read_only());
    assert!(policy.invalid_reason().unwrap().contains("line 1"));
    assert_eq!(granted(&policy), ["taskManagement", "workloadManagement"]);
}

#[test]
fn a_broken_file_does_not_bring_back_log_reading_on_the_desktop() {
    let read = |text: &str| {
        Policy::resolve(
            EntryPoint::DesktopLocal,
            &file(text),
            &no_env(),
            Flags::default(),
        )
        .allows(Capability::LogRead)
    };
    assert!(read(""));
    assert!(!read("allow_log_read = false\n"));
    assert!(!read(
        "allow_log_read = false\nallow_docker_contol = true\n"
    ));
}

#[test]
fn malformed_environment_and_unreadable_file_fail_closed() {
    let flags = Flags {
        allow_workload_management: true,
        ..Flags::default()
    };
    let policy = host(
        &ConfigState::Missing,
        &Err("NODESTATS_READ_ONLY must be true or false".into()),
        flags,
    );
    assert!(policy.read_only());
    assert!(!policy.permits(Capability::DockerControl));
    let policy = host(
        &ConfigState::Invalid("config.toml is unreadable".into()),
        &no_env(),
        flags,
    );
    assert!(policy.read_only());
}

#[test]
fn remote_exec_is_reserved_and_never_granted() {
    let policy = host(
        &file("allow_remote_exec = true\n"),
        &no_env(),
        Flags::default(),
    );
    assert!(!policy.grants().get(Capability::RemoteExec));
    assert!(policy.read_only());
    assert!(policy.invalid_reason().unwrap().contains("reserved"));
    let explicit_off = host(
        &file("allow_remote_exec = false\n"),
        &no_env(),
        Flags::default(),
    );
    assert!(!explicit_off.read_only());
}

#[test]
fn revision_is_a_stable_sha256_of_the_canonical_policy() {
    let first = host(&ConfigState::Missing, &no_env(), Flags::default());
    let same = host(&ConfigState::Missing, &no_env(), Flags::default());
    let changed = host(&file("allow_cleanup = true\n"), &no_env(), Flags::default());
    let read_only = host(&file("read_only = true\n"), &no_env(), Flags::default());
    assert_eq!(first.revision().len(), 64);
    assert!(
        first
            .revision()
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    );
    assert_eq!(first.revision(), same.revision());
    assert_ne!(first.revision(), changed.revision());
    assert_ne!(first.revision(), read_only.revision());
}

#[test]
fn handle_follows_config_changes_and_revocation_applies_to_the_next_check() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(CONFIG_FILE);
    let handle = handle(&dir, EntryPoint::Host, Flags::default());
    assert!(!handle.fresh().permits(Capability::DockerControl));

    fs::write(&path, "allow_docker_control = true\n").unwrap();
    assert!(handle.fresh().permits(Capability::DockerControl));

    fs::write(&path, "allow_docker_control = true\nread_only = true\n").unwrap();
    assert!(!handle.fresh().permits(Capability::DockerControl));

    fs::write(&path, "allow_docker_control = true\n").unwrap();
    assert!(handle.fresh().permits(Capability::DockerControl));
    fs::write(&path, "broken = = =\n").unwrap();
    assert!(!handle.fresh().permits(Capability::DockerControl));

    fs::remove_file(&path).unwrap();
    assert!(!handle.fresh().permits(Capability::DockerControl));
}

#[test]
fn cached_view_is_reused_until_the_reload_window_passes() {
    let dir = tempfile::tempdir().unwrap();
    let handle = handle(&dir, EntryPoint::Host, Flags::default());
    fs::write(dir.path().join(CONFIG_FILE), "allow_cleanup = true\n").unwrap();
    assert!(!handle.allows(Capability::Cleanup));
    assert!(handle.fresh().allows(Capability::Cleanup));
    assert!(handle.allows(Capability::Cleanup));
}

#[test]
fn authority_accepts_a_granted_fresh_command_on_a_reachable_engine() {
    let dir = tempfile::tempdir().unwrap();
    let flags = Flags {
        allow_workload_management: true,
        ..Flags::default()
    };
    let handle = handle(&dir, EntryPoint::Host, flags);
    let engine = Fixed(EngineState::Available);
    let result = authority(&handle, &engine, 1).authorize(
        Capability::DockerControl,
        Some(EngineKind::Docker),
        Some(OffsetDateTime::now_utc() + Duration::from_secs(30)),
    );
    assert_eq!(result, Ok(()));
}

#[test]
fn authority_rejects_ungranted_capabilities_and_read_only_writes() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Fixed(EngineState::Available);
    let off = handle(&dir, EntryPoint::Host, Flags::default());
    assert_eq!(
        authority(&off, &engine, 0).authorize(Capability::ProcessKill, None, None),
        Err(Denial::NotGranted(Capability::ProcessKill))
    );

    let flags = Flags {
        allow_task_management: true,
        ..Flags::default()
    };
    let locked = handle(&dir, EntryPoint::Host, flags);
    assert_eq!(
        authority(&locked, &engine, 0).authorize(Capability::ProcessKill, None, None),
        Ok(())
    );
    fs::write(dir.path().join(CONFIG_FILE), "read_only = true\n").unwrap();
    assert_eq!(
        authority(&locked, &engine, 0).authorize(Capability::ProcessKill, None, None),
        Err(Denial::ReadOnly(Capability::ProcessKill))
    );
}

#[test]
fn authority_rejects_expired_commands_and_stale_state() {
    let dir = tempfile::tempdir().unwrap();
    let flags = Flags {
        allow_task_management: true,
        ..Flags::default()
    };
    let handle = handle(&dir, EntryPoint::Host, flags);
    let engine = Fixed(EngineState::Available);
    let past = OffsetDateTime::now_utc() - Duration::from_secs(1);
    assert_eq!(
        authority(&handle, &engine, 0).authorize(Capability::ProcessKill, None, Some(past)),
        Err(Denial::Expired)
    );
    assert_eq!(
        authority(&handle, &engine, 6).authorize(Capability::ProcessKill, None, None),
        Err(Denial::StaleState)
    );
    assert_eq!(
        authority(&handle, &engine, 5).authorize(Capability::ProcessKill, None, None),
        Ok(())
    );
}

#[test]
fn authority_rejects_an_engine_that_became_unreachable() {
    let dir = tempfile::tempdir().unwrap();
    let flags = Flags {
        allow_workload_management: true,
        ..Flags::default()
    };
    let handle = handle(&dir, EntryPoint::Host, flags);
    for state in [
        EngineState::Unavailable,
        EngineState::Denied,
        EngineState::Unknown,
    ] {
        let engine = Fixed(state);
        assert_eq!(
            authority(&handle, &engine, 0).authorize(
                Capability::DockerControl,
                Some(EngineKind::Docker),
                None
            ),
            Err(Denial::EngineUnreachable(EngineKind::Docker, state))
        );
    }
}

#[test]
fn denials_have_readable_messages() {
    assert_eq!(
        Denial::ReadOnly(Capability::Cleanup).to_string(),
        "cleanup is blocked by read-only mode"
    );
    assert_eq!(
        Denial::ReadOnly(Capability::ServiceControl).to_string(),
        "serviceControl is blocked by read-only mode"
    );
    assert_eq!(
        Denial::NotGranted(Capability::DockerControl).to_string(),
        "dockerControl is not granted by the policy"
    );
    assert_eq!(Denial::Expired.to_string(), "the command expired");
    assert_eq!(
        Denial::EngineUnreachable(EngineKind::Kubernetes, EngineState::Denied).to_string(),
        "the kubernetes engine is Denied"
    );
}

#[test]
fn a_specific_capability_needs_its_master_switch() {
    let policy = host(
        &file("allow_docker_control = true\nallow_process_kill = true\n"),
        &no_env(),
        Flags::default(),
    );
    assert!(policy.permits(Capability::DockerControl));
    assert!(!policy.allows(Capability::DockerControl));
    assert!(!policy.allows(Capability::ProcessKill));
    let with_masters = host(
        &file("allow_docker_control = true\nallow_workload_management = false\n"),
        &no_env(),
        Flags {
            allow_workload_management: true,
            ..Flags::default()
        },
    );
    assert!(with_masters.allows(Capability::DockerControl));
}

#[test]
fn authority_reports_the_missing_master_switch() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join(CONFIG_FILE),
        "allow_docker_control = true\n",
    )
    .unwrap();
    let handle = handle(&dir, EntryPoint::Host, Flags::default());
    let engine = Fixed(EngineState::Available);
    assert_eq!(
        authority(&handle, &engine, 0).authorize(Capability::DockerControl, None, None),
        Err(Denial::NotGranted(Capability::WorkloadManagement))
    );
}

#[test]
fn handle_without_a_state_directory_uses_the_entry_defaults() {
    let handle = PolicyHandle::load(EntryPoint::DesktopLocal, None, Flags::default(), &NO_ENV);
    assert!(handle.allows(Capability::DockerControl));
    let handle = PolicyHandle::load(EntryPoint::Host, None, Flags::default(), &NO_ENV);
    assert!(!handle.allows(Capability::DockerControl));
}

#[test]
fn handle_reads_the_environment_once_at_startup() {
    let lookup = |name: &str| (name == "NODESTATS_READ_ONLY").then(|| "1".to_string());
    let handle = PolicyHandle::load(EntryPoint::DesktopLocal, None, Flags::default(), &lookup);
    assert!(handle.fresh().read_only());
    assert!(!handle.allows(Capability::DockerControl));
    assert!(handle.allows(Capability::LogRead));
    assert!(handle.allows(Capability::StartupInventory));
}

#[test]
fn startup_inventory_is_off_for_host_and_on_for_desktop_local_and_survives_read_only() {
    let host_policy = host(&ConfigState::Missing, &no_env(), Flags::default());
    assert!(!host_policy.allows(Capability::StartupInventory));

    let host_enabled = host(
        &file("allow_startup_inventory = true\nread_only = true\n"),
        &no_env(),
        Flags::default(),
    );
    assert!(host_enabled.allows(Capability::StartupInventory));

    let local_default = Policy::resolve(
        EntryPoint::DesktopLocal,
        &ConfigState::Missing,
        &no_env(),
        Flags::default(),
    );
    assert!(local_default.allows(Capability::StartupInventory));

    let local_disabled = Policy::resolve(
        EntryPoint::DesktopLocal,
        &file("allow_startup_inventory = false\n"),
        &no_env(),
        Flags::default(),
    );
    assert!(!local_disabled.allows(Capability::StartupInventory));
}

#[test]
fn sampling_cadences_follow_the_configuration_file() {
    let dir = tempfile::tempdir().unwrap();
    let handle = handle(&dir, EntryPoint::Host, Flags::default());
    assert_eq!(handle.sampling(), Sampling::default());

    fs::write(
        dir.path().join(CONFIG_FILE),
        "medium_interval_secs = 15\nslow_interval_secs = 600\nenable_smart = true\n",
    )
    .unwrap();
    handle.fresh();
    let sampling = handle.sampling();
    assert_eq!(sampling.medium, Duration::from_secs(15));
    assert_eq!(sampling.slow, Duration::from_secs(600));
    assert!(sampling.smart);
}
