use super::*;
use crate::config::{CONFIG_FILE, OVERLAY_FILE};
use std::fs;

const NO_ENV: fn(&str) -> Option<String> = |_| None;

fn state(text: &str) -> ConfigState {
    config::parse(text)
}

fn no_env() -> Result<FileConfig, String> {
    Ok(FileConfig::default())
}

fn layered(overlay: &ConfigState, file: &ConfigState, flags: Flags) -> Policy {
    let layers = crate::config::Layers {
        overlay: overlay.clone(),
        background: ConfigState::Missing,
        file: file.clone(),
    };
    Policy::resolve_layered(EntryPoint::Host, &layers, &no_env(), flags)
}

#[test]
fn the_overlay_grants_what_it_names() {
    let policy = layered(
        &state("allow_traffic_summary = true\nallow_cleanup = true\n"),
        &ConfigState::Missing,
        Flags::default(),
    );
    assert!(policy.allows(Capability::TrafficSummary));
    assert!(policy.allows(Capability::Cleanup));
    assert!(!policy.allows(Capability::Benchmark));
}

#[test]
fn config_toml_beats_the_overlay_and_flags_beat_both() {
    let overlay = state("allow_traffic_summary = true\nallow_cleanup = true\n");
    let file = state("allow_traffic_summary = false\n");
    let policy = layered(&overlay, &file, Flags::default());
    assert!(!policy.allows(Capability::TrafficSummary));
    assert!(policy.allows(Capability::Cleanup));

    let widened = layered(
        &state("allow_docker_control = false\n"),
        &state("allow_workload_management = true\n"),
        Flags::default(),
    );
    assert!(widened.allows(Capability::DockerControl));

    let flagged = layered(
        &state("allow_workload_management = false\n"),
        &ConfigState::Missing,
        Flags {
            allow_workload_management: true,
            ..Flags::default()
        },
    );
    assert!(flagged.allows(Capability::DockerControl));
}

#[test]
fn a_broken_overlay_does_not_invalidate_config_toml() {
    let policy = layered(
        &ConfigState::Invalid("desktop-settings.toml: broken".into()),
        &state("allow_cleanup = true\n"),
        Flags::default(),
    );
    assert!(policy.invalid_reason().is_none());
    assert!(policy.allows(Capability::Cleanup));
    assert!(!policy.read_only());
}

#[test]
fn a_broken_config_file_still_forces_read_only_with_a_good_overlay() {
    let policy = layered(
        &state("allow_cleanup = true\n"),
        &ConfigState::Invalid("config.toml is unreadable".into()),
        Flags::default(),
    );
    assert!(policy.read_only());
    assert!(!policy.permits(Capability::Cleanup));
}

#[test]
fn read_only_from_the_overlay_is_sticky() {
    let policy = layered(
        &state("read_only = true\n"),
        &state("read_only = false\nallow_cleanup = true\n"),
        Flags::default(),
    );
    assert!(policy.read_only());
    assert!(!policy.permits(Capability::Cleanup));
}

#[test]
fn the_handle_follows_the_overlay_without_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let handle = PolicyHandle::load(
        EntryPoint::Host,
        Some(dir.path().to_path_buf()),
        Flags::default(),
        &NO_ENV,
    );
    assert!(!handle.fresh().allows(Capability::TrafficSummary));

    fs::write(
        dir.path().join(OVERLAY_FILE),
        "allow_traffic_summary = true\nmedium_interval_secs = 30\n[vpn]\nwireguard = false\n",
    )
    .unwrap();
    assert!(handle.fresh().allows(Capability::TrafficSummary));
    assert_eq!(handle.sampling().medium, Duration::from_secs(30));
    assert!(!handle.network().vpn.wireguard);

    fs::write(
        dir.path().join(CONFIG_FILE),
        "allow_traffic_summary = false\n",
    )
    .unwrap();
    assert!(!handle.fresh().allows(Capability::TrafficSummary));

    fs::remove_file(dir.path().join(CONFIG_FILE)).unwrap();
    fs::write(dir.path().join(OVERLAY_FILE), "allow_traffic_summary = \n").unwrap();
    let after_break = handle.fresh();
    assert!(!after_break.allows(Capability::TrafficSummary));
    assert!(after_break.invalid_reason().is_none());
}
