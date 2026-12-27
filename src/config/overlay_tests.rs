use super::*;

fn loaded(text: &str) -> FileConfig {
    let ConfigState::Loaded(layer) = parse(text) else {
        panic!("the text must parse");
    };
    layer
}

fn write(dir: &Path, name: &str, text: &str) {
    fs::write(dir.join(name), text).unwrap();
}

#[test]
fn missing_overlay_and_file_merge_to_missing() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(load_overlay(dir.path()), ConfigState::Missing);
    assert_eq!(load_merged(dir.path()), ConfigState::Missing);
}

#[test]
fn the_file_wins_key_by_key_and_the_overlay_fills_the_rest() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        OVERLAY_FILE,
        "allow_audit_events = true\nallow_cleanup = true\nmedium_interval_secs = 30\n",
    );
    write(
        dir.path(),
        CONFIG_FILE,
        "allow_audit_events = false\nslow_interval_secs = 900\n",
    );
    let ConfigState::Loaded(merged) = load_merged(dir.path()) else {
        panic!("both files are valid");
    };
    assert_eq!(merged.allow_audit_events, Some(false));
    assert_eq!(merged.allow_cleanup, Some(true));
    assert_eq!(merged.medium_interval_secs, Some(30));
    assert_eq!(merged.slow_interval_secs, Some(900));
}

#[test]
fn vpn_and_audit_tables_merge_key_by_key_and_other_tables_are_taken_whole() {
    let low = loaded(
        "[vpn]\nwireguard = false\ntailscale_ping = true\n[audit]\ninclude_sources = true\n\
         [nut]\nhost = \"low\"\nport = 1\n[registry_check]\nenabled = true\n\
         [[uptime.check]]\nname = \"a\"\nkind = \"tcp\"\ntarget = \"a:1\"\n",
    );
    let high = loaded(
        "[vpn]\nwireguard = true\n[nut]\nhost = \"high\"\n[registry_check]\ninterval_secs = 7200\n\
         [[uptime.check]]\nname = \"b\"\nkind = \"tcp\"\ntarget = \"b:2\"\n",
    );
    let merged = low.overridden_by(&high);
    let vpn = merged.vpn.unwrap();
    assert_eq!(vpn.wireguard, Some(true));
    assert_eq!(vpn.tailscale_ping, Some(true));
    assert_eq!(merged.audit.unwrap().include_sources, Some(true));
    let nut = merged.nut.unwrap();
    assert_eq!((nut.host.as_str(), nut.port), ("high", None));
    assert!(!merged.registry_check.unwrap().enabled);
    let checks = merged.uptime.unwrap().check;
    assert_eq!(checks.len(), 1);
    assert_eq!(checks[0].name, "b");
}

#[test]
fn a_broken_overlay_drops_out_and_leaves_the_file_valid() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), OVERLAY_FILE, "allow_cleanup = \"yes\"\n");
    write(dir.path(), CONFIG_FILE, "allow_audit_events = true\n");
    let ConfigState::Invalid(reason) = load_overlay(dir.path()) else {
        panic!("the overlay is broken");
    };
    assert!(reason.starts_with(OVERLAY_FILE), "{reason}");
    assert!(reason.contains("line 1"), "{reason}");
    let ConfigState::Loaded(merged) = load_merged(dir.path()) else {
        panic!("config.toml must stay valid");
    };
    assert_eq!(merged.allow_audit_events, Some(true));
    assert_eq!(merged.allow_cleanup, None);
}

#[test]
fn a_broken_config_file_stays_broken_whatever_the_overlay_says() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), OVERLAY_FILE, "allow_cleanup = true\n");
    write(dir.path(), CONFIG_FILE, "allow_cleanup = \n");
    assert!(matches!(load_merged(dir.path()), ConfigState::Invalid(_)));
    assert!(matches!(load_overlay(dir.path()), ConfigState::Loaded(_)));
}

#[test]
fn the_overlay_cannot_carry_reserved_or_updater_keys() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), OVERLAY_FILE, "allow_remote_exec = true\n");
    assert!(matches!(
        load_overlay(dir.path()),
        ConfigState::Invalid(reason) if reason.contains("reserved")
    ));
    write(dir.path(), OVERLAY_FILE, "allow_updater = true\n");
    assert!(matches!(
        load_overlay(dir.path()),
        ConfigState::Invalid(reason) if reason.contains("allow_updater")
    ));
    write(dir.path(), OVERLAY_FILE, "allow_remote_exec = false\n");
    assert!(matches!(load_overlay(dir.path()), ConfigState::Loaded(_)));
}

#[test]
fn an_oversized_overlay_is_invalid() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join(OVERLAY_FILE), vec![b'#'; 70_000]).unwrap();
    assert!(matches!(
        load_overlay(dir.path()),
        ConfigState::Invalid(reason) if reason.contains("larger")
    ));
}
