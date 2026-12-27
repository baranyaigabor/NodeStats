use super::*;
use crate::policy::PolicyHandle;

fn config(dir: &Path) -> Option<String> {
    fs::read_to_string(dir.join(CONFIG_FILE)).ok()
}

fn choice(dir: &Path) -> Option<String> {
    fs::read_to_string(dir.join(CHOICE_FILE)).ok()
}

fn layers_of(dir: &Path) -> Layers {
    Layers::load_for(dir, EntryPoint::Host)
}

fn policy_of(dir: &Path) -> Policy {
    resolved(&layers_of(dir)).0
}

#[test]
fn watching_only_writes_nothing_and_says_nothing() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(apply(dir.path(), &[]).unwrap(), None);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn every_choice_is_written_and_read_back_by_the_policy() {
    for &choice in Access::value_variants() {
        let dir = tempfile::tempdir().unwrap();
        let mut choices = vec![choice];
        if choice == Access::Cleanup {
            choices.push(Access::DockerControl);
        }
        let report = apply(dir.path(), &choices).unwrap().unwrap();
        assert!(report.starts_with("Access: wrote "), "{report}");
        let layers = layers_of(dir.path());
        assert!(self::choice(dir.path()).is_some(), "{}", choice.name());
        assert!(
            differences(&layers, &entries(&choices)).is_empty(),
            "{}",
            choice.name()
        );
    }
}

#[test]
fn no_choice_reaches_remote_exec_the_updater_or_force_quit() {
    let dir = tempfile::tempdir().unwrap();
    apply(dir.path(), Access::value_variants()).unwrap();
    let policy = policy_of(dir.path());
    for capability in [
        Capability::RemoteExec,
        Capability::Updater,
        Capability::ProcessKill,
        Capability::ServiceControl,
    ] {
        assert!(!policy.grants().get(capability), "{}", capability.name());
    }
    let text = choice(dir.path()).unwrap();
    assert!(!text.contains("allow_remote_exec"));
    assert!(!text.contains("allow_updater"));
    for name in ["remote-exec", "updater", "allow_updater", "process-kill"] {
        assert!(Access::from_str(name, true).is_err(), "{name}");
    }
}

#[test]
fn a_single_workload_choice_does_not_grant_the_others() {
    let dir = tempfile::tempdir().unwrap();
    apply(dir.path(), &[Access::Logs]).unwrap();
    let policy = policy_of(dir.path());
    assert!(policy.allows(Capability::LogRead));
    assert!(!policy.allows(Capability::DockerControl));
    assert!(!policy.allows(Capability::KubernetesControl));
}

#[test]
fn cleanup_needs_docker_control_and_is_refused_before_anything_is_written() {
    let dir = tempfile::tempdir().unwrap();
    let error = apply(dir.path(), &[Access::Cleanup]).unwrap_err();
    assert!(error.to_string().contains("docker-control"));
    assert_eq!(choice(dir.path()), None);
}

#[test]
fn an_existing_config_is_kept_byte_for_byte_and_the_difference_is_reported() {
    let dir = tempfile::tempdir().unwrap();
    let original = "# mine\nallow_log_read = false\n";
    fs::write(dir.path().join(CONFIG_FILE), original).unwrap();
    let report = apply(dir.path(), &[Access::Logs, Access::DockerControl])
        .unwrap()
        .unwrap();
    assert_eq!(config(dir.path()).as_deref(), Some(original));
    assert!(report.contains("changed nothing"), "{report}");
    assert!(
        report.contains("allow_log_read: off here, the command asked for on"),
        "{report}"
    );
    assert!(
        report.contains("allow_docker_control: off here"),
        "{report}"
    );
    assert!(report.contains("edit "), "{report}");
}

#[test]
fn an_existing_config_without_access_keys_is_still_not_touched() {
    let dir = tempfile::tempdir().unwrap();
    let original = "medium_interval_secs = 30\n";
    fs::write(dir.path().join(CONFIG_FILE), original).unwrap();
    apply(dir.path(), &[Access::Benchmark]).unwrap();
    assert_eq!(config(dir.path()).as_deref(), Some(original));
    assert!(!policy_of(dir.path()).allows(Capability::Benchmark));
}

#[test]
fn running_the_same_command_twice_keeps_the_file_and_says_it_matches() {
    let dir = tempfile::tempdir().unwrap();
    apply(dir.path(), &[Access::Processes]).unwrap();
    let written = choice(dir.path());
    let report = apply(dir.path(), &[Access::Processes]).unwrap().unwrap();
    assert!(report.contains("already match"), "{report}");
    assert_eq!(choice(dir.path()), written);
}

#[test]
fn a_choice_made_in_the_desktop_app_is_not_overridden() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join(OVERLAY_FILE), "allow_cleanup = false\n").unwrap();
    let report = apply(dir.path(), &[Access::DockerControl, Access::Cleanup])
        .unwrap()
        .unwrap();
    assert_eq!(choice(dir.path()), None);
    assert!(report.contains(OVERLAY_FILE), "{report}");
    assert!(report.contains("allow_cleanup: off here"), "{report}");
}

#[test]
fn settings_unrelated_to_access_do_not_stop_the_first_write() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join(OVERLAY_FILE), "medium_interval_secs = 30\n").unwrap();
    apply(dir.path(), &[Access::Benchmark]).unwrap();
    assert!(policy_of(dir.path()).allows(Capability::Benchmark));
}

#[test]
fn a_broken_config_is_left_alone_and_named() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join(CONFIG_FILE), "allow_typo = true\n").unwrap();
    for choices in [&[Access::Logs][..], &[]] {
        let report = apply(dir.path(), choices).unwrap().unwrap();
        assert!(report.contains("read-only"), "{report}");
    }
    assert_eq!(config(dir.path()).as_deref(), Some("allow_typo = true\n"));
}

#[test]
fn setup_without_a_choice_names_what_the_host_already_allows() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join(CONFIG_FILE),
        "allow_workload_management = true\n",
    )
    .unwrap();
    let report = apply(dir.path(), &[]).unwrap().unwrap();
    assert!(report.contains("Docker control"), "{report}");
    assert!(report.contains("did not change"), "{report}");
}

#[cfg(unix)]
#[test]
fn the_written_config_is_private_to_its_owner() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    apply(dir.path(), &[Access::Logs]).unwrap();
    let mode = fs::metadata(dir.path().join(CHOICE_FILE))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o600);
}

/// The dashboard builds `--allow` from the names in its own list, so both must agree.
#[test]
fn the_dashboard_offers_exactly_the_names_this_agent_accepts() {
    let source = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../frontend/src/app/(main)/downloads/access-profile.ts");
    let Ok(source) = fs::read_to_string(source) else {
        // The container build copies only the client directory.
        return;
    };
    let offered: Vec<&str> = source
        .lines()
        .filter_map(|line| line.trim().strip_prefix("id: '")?.split('\'').next())
        .collect();
    let accepted: Vec<String> = Access::value_variants()
        .iter()
        .map(|choice| choice.name())
        .collect();
    assert_eq!(offered, accepted);
}

/// The policy the desktop app's own collector resolves from the same directory.
fn desktop_policy_of(dir: &Path) -> std::sync::Arc<Policy> {
    PolicyHandle::load(
        EntryPoint::DesktopLocal,
        Some(dir.to_owned()),
        Flags::default(),
        &|_| None,
    )
    .fresh()
}

fn host_policy_of(dir: &Path) -> std::sync::Arc<Policy> {
    PolicyHandle::load(
        EntryPoint::Host,
        Some(dir.to_owned()),
        Flags::default(),
        &|_| None,
    )
    .fresh()
}

/// The Windows service has a state directory of its own, so there the choice stays in `config.toml`.
#[cfg(not(target_os = "windows"))]
#[test]
fn the_choice_binds_the_background_agent_and_not_the_desktop_app() {
    for choices in [&[Access::Processes][..], &[Access::Logs]] {
        let dir = tempfile::tempdir().unwrap();
        apply(dir.path(), choices).unwrap();

        let desktop = desktop_policy_of(dir.path());
        for capability in [
            Capability::ProcessKill,
            Capability::DockerControl,
            Capability::KubernetesControl,
            Capability::LogRead,
        ] {
            assert!(desktop.allows(capability), "{}", capability.name());
        }
        let host = host_policy_of(dir.path());
        assert!(!host.allows(Capability::ProcessKill), "{choices:?}");
        assert!(!host.allows(Capability::DockerControl), "{choices:?}");
        assert_eq!(config(dir.path()), None, "config.toml is the person's own");
        assert!(choice(dir.path()).is_some());
    }
}

#[test]
fn a_report_that_matches_the_command_still_lists_what_else_is_allowed() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join(CONFIG_FILE),
        "allow_benchmark = true\nallow_stress = true\nallow_workload_management = true\nenable_smart = true\n",
    )
    .unwrap();
    let report = apply(dir.path(), &[Access::Benchmark]).unwrap().unwrap();
    assert!(!report.contains("already match"), "{report}");
    assert!(
        report.contains("This machine also allows Docker control, Kubernetes control, workload logs, stress tests, drive health."),
        "{report}"
    );
    assert!(report.contains("edit "), "{report}");
}

/// What the app saves for its own collector must not lift what the person chose for the background agent.
#[cfg(not(target_os = "windows"))]
#[test]
fn the_app_switches_its_own_collector_without_lifting_the_choice() {
    let dir = tempfile::tempdir().unwrap();
    apply(dir.path(), &[Access::Processes]).unwrap();
    fs::write(dir.path().join(OVERLAY_FILE), "allow_process_kill = true\n").unwrap();
    assert!(desktop_policy_of(dir.path()).allows(Capability::ProcessKill));
    assert!(!host_policy_of(dir.path()).allows(Capability::ProcessKill));
}

#[cfg(not(target_os = "windows"))]
#[test]
fn config_toml_still_outranks_the_choice() {
    let dir = tempfile::tempdir().unwrap();
    apply(dir.path(), &[Access::Benchmark]).unwrap();
    fs::write(dir.path().join(CONFIG_FILE), "allow_benchmark = false\n").unwrap();
    assert!(!host_policy_of(dir.path()).allows(Capability::Benchmark));
}

#[test]
fn a_choice_file_with_other_settings_fails_closed() {
    let dir = tempfile::tempdir().unwrap();
    let text = "allow_benchmark = true\nmedium_interval_secs = 5\n";
    fs::write(dir.path().join(BACKGROUND_ACCESS_FILE), text).unwrap();
    assert!(host_policy_of(dir.path()).read_only());
    assert!(!desktop_policy_of(dir.path()).read_only());
    let report = apply(dir.path(), &[Access::Logs]).unwrap().unwrap();
    assert!(report.contains(BACKGROUND_ACCESS_FILE), "{report}");
    assert!(report.contains("read-only"), "{report}");
}
