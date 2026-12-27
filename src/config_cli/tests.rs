use super::{Inputs, apply, show};
use crate::{
    config::{BACKGROUND_ACCESS_FILE, CONFIG_FILE, OVERLAY_FILE},
    policy::{EntryPoint, Flags},
};
use serde_json::{Value, json};
use std::{collections::HashMap, fs, path::Path};

fn inputs(dir: &Path, entry: EntryPoint, env: &[(&str, &str)], flags: Flags) -> Inputs {
    let map: HashMap<String, String> = env
        .iter()
        .map(|(name, value)| ((*name).into(), (*value).into()))
        .collect();
    Inputs {
        state_dir: dir.to_path_buf(),
        entry,
        flags,
        lookup: Box::new(move |name| map.get(name).cloned()),
    }
}

fn host(dir: &Path) -> Inputs {
    inputs(dir, EntryPoint::Host, &[], Flags::default())
}

fn key<'a>(document: &'a Value, name: &str) -> &'a Value {
    document["keys"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["key"] == name)
        .unwrap_or_else(|| panic!("{name} is not in the document"))
}

fn patch(inputs: &Inputs, patch: &Value) -> apply::Outcome {
    apply::run(inputs, &patch.to_string(), false)
}

fn errors(outcome: &apply::Outcome) -> Vec<(String, String)> {
    outcome.body["errors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|error| {
            (
                error["key"].as_str().unwrap().to_owned(),
                error["reason"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

fn overlay_text(dir: &Path) -> String {
    fs::read_to_string(dir.join(OVERLAY_FILE)).unwrap()
}

#[test]
fn show_reports_defaults_for_an_empty_state_directory() {
    let dir = tempfile::tempdir().unwrap();
    let document = show::document(&host(dir.path()));
    assert_eq!(document["schemaVersion"], 1);
    assert_eq!(document["entry"], "host");
    assert_eq!(document["files"]["overlay"]["state"], "missing");
    assert_eq!(document["files"]["file"]["state"], "missing");
    assert_eq!(document["policy"]["readOnly"], false);
    assert_eq!(document["policy"]["revision"].as_str().unwrap().len(), 64);
    assert_eq!(document["limits"]["uptime"]["maxChecks"], 32);
    assert_eq!(
        document["limits"]["uptime"]["intervalSecs"],
        json!({ "min": 10, "max": 86400, "default": 60 })
    );
    assert!(document["keys"].as_array().unwrap().len() > 25);
}

#[test]
fn show_golden_for_one_key_per_kind() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join(OVERLAY_FILE),
        "allow_traffic_summary = true\nmedium_interval_secs = 30\n",
    )
    .unwrap();
    fs::write(
        dir.path().join(CONFIG_FILE),
        "allow_traffic_summary = false\n[vpn]\nwireguard = false\n",
    )
    .unwrap();
    let document = show::document(&inputs(
        dir.path(),
        EntryPoint::Host,
        &[("NODESTATS_MEDIUM_INTERVAL_SECS", "5")],
        Flags::default(),
    ));
    assert_eq!(
        key(&document, "allow_traffic_summary"),
        &json!({
            "key": "allow_traffic_summary",
            "group": "network",
            "kind": "bool",
            "editable": true,
            "locked": true,
            "restartRequired": false,
            "raisesPrivilegeWhen": null,
            "layers": { "overlay": true, "background": null, "file": false, "env": null, "flag": null },
            "effective": false,
            "source": "file",
        })
    );
    assert_eq!(
        key(&document, "medium_interval_secs"),
        &json!({
            "key": "medium_interval_secs",
            "group": "sampling",
            "kind": "seconds",
            "editable": true,
            "locked": true,
            "restartRequired": false,
            "raisesPrivilegeWhen": null,
            "layers": { "overlay": 30, "background": null, "file": null, "env": 5, "flag": null },
            "effective": 5,
            "source": "env",
            "bounds": { "min": 2, "max": 120, "default": 10 },
        })
    );
    assert_eq!(
        key(&document, "vpn.tailscale"),
        &json!({
            "key": "vpn.tailscale",
            "group": "network",
            "kind": "bool",
            "editable": true,
            "locked": false,
            "restartRequired": false,
            "raisesPrivilegeWhen": null,
            "layers": { "overlay": null, "background": null, "file": null, "env": null, "flag": null },
            "effective": true,
            "source": "default",
        })
    );
    assert_eq!(
        key(&document, "allow_cleanup")["raisesPrivilegeWhen"],
        json!(true)
    );
    assert_eq!(
        key(&document, "read_only")["raisesPrivilegeWhen"],
        json!(false)
    );
}

#[test]
fn every_layer_can_be_the_source_and_flags_are_the_strongest() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join(OVERLAY_FILE), "allow_cleanup = true\n").unwrap();
    let overlay = show::document(&host(dir.path()));
    assert_eq!(key(&overlay, "allow_cleanup")["source"], "overlay");
    assert_eq!(key(&overlay, "allow_cleanup")["locked"], false);

    fs::write(dir.path().join(CONFIG_FILE), "allow_cleanup = false\n").unwrap();
    let file = show::document(&host(dir.path()));
    assert_eq!(key(&file, "allow_cleanup")["source"], "file");
    assert_eq!(key(&file, "allow_cleanup")["effective"], false);

    let env = show::document(&inputs(
        dir.path(),
        EntryPoint::Host,
        &[("NODESTATS_ALLOW_CLEANUP", "true")],
        Flags::default(),
    ));
    assert_eq!(key(&env, "allow_cleanup")["source"], "env");
    assert_eq!(key(&env, "allow_cleanup")["effective"], true);

    let flag = show::document(&inputs(
        dir.path(),
        EntryPoint::Host,
        &[],
        Flags {
            allow_workload_management: true,
            ..Flags::default()
        },
    ));
    assert_eq!(key(&flag, "allow_docker_control")["source"], "flag");
    assert_eq!(key(&flag, "allow_docker_control")["effective"], true);
    assert_eq!(key(&flag, "allow_docker_control")["locked"], true);
    assert_eq!(key(&flag, "allow_workload_management")["editable"], false);
}

#[test]
fn the_setup_choice_is_a_source_of_the_background_agent_only() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join(BACKGROUND_ACCESS_FILE),
        "allow_cleanup = true\n",
    )
    .unwrap();
    fs::write(dir.path().join(OVERLAY_FILE), "allow_cleanup = false\n").unwrap();

    let background = show::document(&host(dir.path()));
    let entry = key(&background, "allow_cleanup");
    assert_eq!(entry["source"], "background");
    assert_eq!(entry["layers"]["background"], true);
    assert_eq!(entry["effective"], true);
    assert_eq!(entry["locked"], true);
    assert_eq!(background["files"]["background"]["state"], "loaded");

    let outcome = apply::run(&host(dir.path()), r#"{"allow_cleanup":false}"#, false);
    assert!(
        outcome.warnings[0].contains(BACKGROUND_ACCESS_FILE),
        "{:?}",
        outcome.warnings
    );

    let local = show::document(&inputs(
        dir.path(),
        EntryPoint::DesktopLocal,
        &[],
        Flags::default(),
    ));
    assert_eq!(key(&local, "allow_cleanup")["source"], "overlay");
    assert_eq!(key(&local, "allow_cleanup")["effective"], false);
    assert!(local["files"].get("background").is_none());
}

#[test]
fn desktop_local_defaults_differ_from_the_host_defaults() {
    let dir = tempfile::tempdir().unwrap();
    let local = show::document(&inputs(
        dir.path(),
        EntryPoint::DesktopLocal,
        &[],
        Flags::default(),
    ));
    assert_eq!(key(&local, "allow_docker_control")["effective"], true);
    assert_eq!(key(&local, "allow_docker_control")["source"], "default");
    let background = show::document(&host(dir.path()));
    assert_eq!(key(&background, "allow_docker_control")["effective"], false);
}

#[test]
fn read_only_in_a_higher_layer_is_the_source_even_below_a_lower_false() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join(OVERLAY_FILE), "read_only = true\n").unwrap();
    fs::write(dir.path().join(CONFIG_FILE), "read_only = false\n").unwrap();
    let document = show::document(&host(dir.path()));
    assert_eq!(key(&document, "read_only")["effective"], true);
    assert_eq!(key(&document, "read_only")["source"], "overlay");
    assert_eq!(document["policy"]["readOnly"], true);
}

#[test]
fn show_names_an_invalid_overlay_and_keeps_the_policy_valid() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join(OVERLAY_FILE), "nonsense = 1\n").unwrap();
    fs::write(dir.path().join(CONFIG_FILE), "allow_cleanup = true\n").unwrap();
    let document = show::document(&host(dir.path()));
    assert_eq!(document["files"]["overlay"]["state"], "invalid");
    assert!(
        document["files"]["overlay"]["invalidReason"]
            .as_str()
            .unwrap()
            .contains("nonsense")
    );
    assert_eq!(document["policy"]["invalidReason"], Value::Null);
    assert_eq!(key(&document, "allow_cleanup")["effective"], true);
}

#[test]
fn show_names_a_malformed_environment() {
    let dir = tempfile::tempdir().unwrap();
    let document = show::document(&inputs(
        dir.path(),
        EntryPoint::Host,
        &[("NODESTATS_READ_ONLY", "maybe")],
        Flags::default(),
    ));
    assert!(
        document["envInvalidReason"]
            .as_str()
            .unwrap()
            .contains("NODESTATS_READ_ONLY")
    );
    assert_eq!(document["policy"]["readOnly"], true);
}

#[test]
fn apply_writes_a_private_file_atomically_and_reports_the_new_state() {
    let dir = tempfile::tempdir().unwrap();
    let outcome = patch(
        &host(dir.path()),
        &json!({ "allow_traffic_summary": true, "vpn": { "wireguard": false } }),
    );
    assert!(outcome.ok, "{}", outcome.body);
    assert_eq!(outcome.body["restartRequired"], false);
    assert_eq!(outcome.body["clamped"], json!([]));
    assert_ne!(
        outcome.body["previousPolicyRevision"],
        outcome.body["state"]["policy"]["revision"]
    );
    assert_eq!(
        key(&outcome.body["state"], "allow_traffic_summary")["effective"],
        true
    );
    let text = overlay_text(dir.path());
    assert!(text.contains("allow_traffic_summary = true"), "{text}");
    assert!(text.contains("wireguard = false"), "{text}");
    let leftovers: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(leftovers, vec![OVERLAY_FILE.to_owned()]);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(dir.path().join(OVERLAY_FILE))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}

#[test]
fn apply_merges_into_the_existing_overlay_and_null_removes() {
    let dir = tempfile::tempdir().unwrap();
    let inputs = host(dir.path());
    assert!(
        patch(
            &inputs,
            &json!({ "allow_cleanup": true, "vpn": { "wireguard": false, "tailscale": false } })
        )
        .ok
    );
    assert!(
        patch(
            &inputs,
            &json!({ "vpn": { "tailscale": null }, "enable_smart": true })
        )
        .ok
    );
    let text = overlay_text(dir.path());
    assert!(text.contains("allow_cleanup = true"), "{text}");
    assert!(text.contains("wireguard = false"), "{text}");
    assert!(!text.contains("tailscale"), "{text}");
    assert!(text.contains("enable_smart = true"), "{text}");

    assert!(patch(&inputs, &json!({ "vpn": null })).ok);
    assert!(!overlay_text(dir.path()).contains("[vpn]"));

    assert!(
        patch(
            &inputs,
            &json!({ "allow_cleanup": null, "enable_smart": null })
        )
        .ok
    );
    assert!(!dir.path().join(OVERLAY_FILE).exists());
}

#[test]
fn apply_refuses_reserved_updater_and_app_managed_keys() {
    let dir = tempfile::tempdir().unwrap();
    let outcome = patch(
        &host(dir.path()),
        &json!({
            "allow_remote_exec": true,
            "allow_updater": true,
            "allow_task_management": true,
            "allow_workload_management": true,
            "allow_cleanup": true,
        }),
    );
    assert!(!outcome.ok);
    let keys: Vec<String> = errors(&outcome).into_iter().map(|(key, _)| key).collect();
    assert_eq!(
        keys,
        [
            "allow_remote_exec",
            "allow_task_management",
            "allow_updater",
            "allow_workload_management"
        ]
    );
    assert!(errors(&outcome)[0].1.contains("reserved"));
    assert!(!dir.path().join(OVERLAY_FILE).exists());
    assert_eq!(
        outcome.body["state"]["files"]["overlay"]["state"],
        "missing"
    );
}

#[test]
fn apply_reports_unknown_keys_and_wrong_types_per_key_and_writes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let inputs = host(dir.path());
    assert!(patch(&inputs, &json!({ "allow_cleanup": true })).ok);
    let before = overlay_text(dir.path());

    let outcome = patch(
        &inputs,
        &json!({
            "allow_benchmark": "yes",
            "vpn": { "wireguard": 3, "colour": true },
            "bogus": 1,
            "audit": 5,
        }),
    );
    assert!(!outcome.ok);
    let found = errors(&outcome);
    let keys: Vec<&str> = found.iter().map(|(key, _)| key.as_str()).collect();
    assert_eq!(keys, ["audit", "bogus", "vpn.colour"]);
    assert_eq!(overlay_text(dir.path()), before);

    let typed = patch(
        &inputs,
        &json!({ "allow_benchmark": "yes", "vpn": { "wireguard": 3 }, "medium_interval_secs": -4 }),
    );
    let found = errors(&typed);
    let keys: Vec<&str> = found.iter().map(|(key, _)| key.as_str()).collect();
    assert_eq!(
        keys,
        ["allow_benchmark", "medium_interval_secs", "vpn.wireguard"]
    );
    assert_eq!(overlay_text(dir.path()), before);
}

#[test]
fn apply_rejects_bad_json_and_non_objects() {
    let dir = tempfile::tempdir().unwrap();
    for text in ["not json", "[1]", "\"x\"", ""] {
        let outcome = apply::run(&host(dir.path()), text, false);
        assert!(!outcome.ok, "{text}");
        assert_eq!(errors(&outcome).len(), 1);
    }
    let large = format!(
        "{{\"allow_cleanup\": true, \"pad\": \"{}\"}}",
        "x".repeat(70_000)
    );
    assert!(!apply::run(&host(dir.path()), &large, false).ok);
    assert!(!dir.path().join(OVERLAY_FILE).exists());
}

#[test]
fn apply_clamps_numbers_into_the_agent_ranges_and_says_so() {
    let dir = tempfile::tempdir().unwrap();
    let outcome = patch(
        &host(dir.path()),
        &json!({
            "medium_interval_secs": 1,
            "slow_interval_secs": 99999,
            "vpn": { "tailscale_ping_interval_secs": 5 },
            "registry_check": { "enabled": true, "interval_secs": 60 },
        }),
    );
    assert!(outcome.ok, "{}", outcome.body);
    let mut clamped: Vec<(String, u64, u64)> = outcome.body["clamped"]
        .as_array()
        .unwrap()
        .iter()
        .map(|clamp| {
            (
                clamp["key"].as_str().unwrap().to_owned(),
                clamp["requested"].as_u64().unwrap(),
                clamp["applied"].as_u64().unwrap(),
            )
        })
        .collect();
    clamped.sort();
    assert_eq!(
        clamped,
        [
            ("medium_interval_secs".to_owned(), 1, 2),
            ("registry_check.interval_secs".to_owned(), 60, 3600),
            ("slow_interval_secs".to_owned(), 99999, 3600),
            ("vpn.tailscale_ping_interval_secs".to_owned(), 5, 60),
        ]
    );
    let text = overlay_text(dir.path());
    assert!(text.contains("medium_interval_secs = 2"), "{text}");
    assert!(text.contains("interval_secs = 3600"), "{text}");
    let state = &outcome.body["state"];
    assert_eq!(key(state, "slow_interval_secs")["effective"], 3600);
}

#[test]
fn apply_validates_nut_settings_per_field() {
    let dir = tempfile::tempdir().unwrap();
    let inputs = host(dir.path());
    let bad_host = patch(
        &inputs,
        &json!({ "nut": { "host": "bad host!", "port": 3493 } }),
    );
    assert_eq!(errors(&bad_host)[0].0, "nut.host");
    let bad_port = patch(
        &inputs,
        &json!({ "nut": { "host": "ups.local", "port": 0 } }),
    );
    assert_eq!(errors(&bad_port)[0].0, "nut.port");
    let bad_ups = patch(
        &inputs,
        &json!({ "nut": { "host": "ups.local", "ups": "my ups" } }),
    );
    assert_eq!(errors(&bad_ups)[0].0, "nut.ups");
    let missing_host = patch(&inputs, &json!({ "nut": { "port": 3493 } }));
    assert_eq!(errors(&missing_host)[0].0, "nut");
    let good = patch(
        &inputs,
        &json!({ "nut": { "host": "ups.local", "ups": "myups" } }),
    );
    assert!(good.ok, "{}", good.body);
    assert_eq!(
        key(&good.body["state"], "nut.host")["effective"],
        "ups.local"
    );
    assert_eq!(key(&good.body["state"], "nut.port")["effective"], 3493);
}

#[test]
fn apply_reports_rejected_uptime_checks_by_row_and_keeps_the_good_ones_out_of_a_failed_write() {
    let dir = tempfile::tempdir().unwrap();
    let inputs = host(dir.path());
    let outcome = patch(
        &inputs,
        &json!({ "uptime": { "check": [
            { "name": "web", "kind": "http", "target": "https://example.com" },
            { "name": "db", "kind": "tcp", "target": "no-port" },
            { "name": "web", "kind": "http", "target": "https://example.org" },
            { "name": "", "kind": "tcp", "target": "a:1" },
        ] } }),
    );
    assert!(!outcome.ok);
    let found = errors(&outcome);
    let keys: Vec<&str> = found.iter().map(|(key, _)| key.as_str()).collect();
    assert_eq!(
        keys,
        ["uptime.check[1]", "uptime.check[2]", "uptime.check[3]"]
    );
    assert!(found[0].1.contains("host:port"), "{}", found[0].1);
    assert!(found[1].1.contains("used by another"), "{}", found[1].1);
    assert!(!dir.path().join(OVERLAY_FILE).exists());

    let unknown_kind = patch(
        &inputs,
        &json!({ "uptime": { "check": [{ "name": "odd", "kind": "ftp", "target": "a:1" }] } }),
    );
    assert_eq!(errors(&unknown_kind)[0].0, "uptime.check[0]");
}

#[test]
fn apply_stores_valid_checks_with_clamped_numbers_and_the_agent_accepts_them() {
    let dir = tempfile::tempdir().unwrap();
    let outcome = patch(
        &host(dir.path()),
        &json!({ "uptime": { "check": [
            { "name": "web", "kind": "http", "target": "https://example.com",
              "interval_s": 1, "timeout_s": 99, "failure_threshold": 50, "expect_status": 204 },
            { "name": "db", "kind": "tcp", "target": "127.0.0.1:5432" },
        ] } }),
    );
    assert!(outcome.ok, "{}", outcome.body);
    let keys: Vec<&str> = outcome.body["clamped"]
        .as_array()
        .unwrap()
        .iter()
        .map(|clamp| clamp["key"].as_str().unwrap())
        .collect();
    assert_eq!(
        keys,
        [
            "uptime.check[0].interval_s",
            "uptime.check[0].timeout_s",
            "uptime.check[0].failure_threshold"
        ]
    );
    let state = &outcome.body["state"];
    assert_eq!(state["uptimeRejected"], json!([]));
    let checks = key(state, "uptime.check")["effective"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(checks.len(), 2);
    assert_eq!(checks[0]["interval_s"], 10);
    assert_eq!(checks[0]["timeout_s"], 30);
    assert_eq!(checks[0]["failure_threshold"], 10);
    assert_eq!(checks[0]["expect_status"], 204);
}

#[test]
fn apply_limits_the_number_and_the_name_length_of_checks() {
    let dir = tempfile::tempdir().unwrap();
    let many: Vec<Value> = (0..33)
        .map(|index| json!({ "name": format!("c{index}"), "kind": "tcp", "target": "a:1" }))
        .collect();
    let outcome = patch(&host(dir.path()), &json!({ "uptime": { "check": many } }));
    assert_eq!(errors(&outcome)[0].0, "uptime.check");
    let long = patch(
        &host(dir.path()),
        &json!({ "uptime": { "check": [{ "name": "n".repeat(65), "kind": "tcp", "target": "a:1" }] } }),
    );
    assert_eq!(errors(&long)[0].0, "uptime.check[0]");
    assert!(errors(&long)[0].1.contains("64"));
}

#[test]
fn apply_replaces_an_invalid_overlay_and_says_so() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join(OVERLAY_FILE), "garbage = [\n").unwrap();
    let outcome = patch(&host(dir.path()), &json!({ "allow_cleanup": true }));
    assert!(outcome.ok, "{}", outcome.body);
    assert_eq!(outcome.body["replacedInvalidOverlay"], true);
    assert_eq!(outcome.body["state"]["files"]["overlay"]["state"], "loaded");
}

#[test]
fn a_key_pinned_by_config_toml_is_written_but_reported_locked() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join(CONFIG_FILE),
        "allow_traffic_summary = false\n",
    )
    .unwrap();
    let outcome = patch(&host(dir.path()), &json!({ "allow_traffic_summary": true }));
    assert!(outcome.ok);
    let entry = key(&outcome.body["state"], "allow_traffic_summary");
    assert_eq!(entry["effective"], false);
    assert_eq!(entry["locked"], true);
    assert_eq!(entry["layers"]["overlay"], true);
}

#[test]
fn only_a_background_agent_needs_a_restart_for_the_smart_switch() {
    let dir = tempfile::tempdir().unwrap();
    let background = patch(&host(dir.path()), &json!({ "enable_smart": true }));
    assert_eq!(background.body["restartRequired"], true);
    assert_eq!(
        key(&background.body["state"], "enable_smart")["restartRequired"],
        true
    );

    let other = tempfile::tempdir().unwrap();
    let local = patch(
        &inputs(
            other.path(),
            EntryPoint::DesktopLocal,
            &[],
            Flags::default(),
        ),
        &json!({ "enable_smart": true }),
    );
    assert_eq!(local.body["restartRequired"], false);

    let unchanged = patch(&host(dir.path()), &json!({ "enable_smart": true }));
    assert_eq!(unchanged.body["restartRequired"], false);
}

#[test]
fn the_revision_changes_when_a_grant_changes_and_not_for_other_keys() {
    let dir = tempfile::tempdir().unwrap();
    let inputs = host(dir.path());
    let first = patch(&inputs, &json!({ "medium_interval_secs": 20 }));
    assert_eq!(
        first.body["previousPolicyRevision"],
        first.body["state"]["policy"]["revision"]
    );
    let second = patch(&inputs, &json!({ "allow_audit_events": true }));
    assert_ne!(
        second.body["previousPolicyRevision"],
        second.body["state"]["policy"]["revision"]
    );
}

#[test]
fn the_overlay_the_apply_writes_loads_back_without_changes() {
    let dir = tempfile::tempdir().unwrap();
    let inputs = host(dir.path());
    let outcome = patch(
        &inputs,
        &json!({
            "allow_network_inventory": true,
            "allow_vpn_inventory": true,
            "audit": { "include_sources": true },
            "registry_check": { "enabled": true, "interval_secs": 7200 },
            "nut": { "host": "10.0.0.5", "port": 3494, "ups": "rack" },
            "uptime": { "check": [
                { "name": "api", "kind": "http", "target": "https://api.example.com/health",
                  "interval_s": 30, "timeout_s": 5, "expect_status": 200,
                  "allow_private": false, "failure_threshold": 3 },
            ] },
        }),
    );
    assert!(outcome.ok, "{}", outcome.body);
    let state = &outcome.body["state"];
    assert_eq!(state["files"]["overlay"]["state"], "loaded");
    assert_eq!(key(state, "audit.include_sources")["effective"], true);
    assert_eq!(
        key(state, "registry_check.interval_secs")["effective"],
        7200
    );
    assert_eq!(key(state, "nut.port")["effective"], 3494);
    assert_eq!(
        key(state, "uptime.check")["effective"][0]["target"],
        "https://api.example.com/health"
    );
    let written = overlay_text(dir.path());
    let again = patch(&inputs, &json!({}));
    assert!(again.ok);
    assert_eq!(overlay_text(dir.path()), written);
}

#[test]
fn the_master_switches_are_accepted_only_when_asked_for() {
    let dir = tempfile::tempdir().unwrap();
    let patch = json!({ "allow_task_management": true, "allow_process_kill": false }).to_string();
    assert!(!apply::run(&host(dir.path()), &patch, false).ok);
    let outcome = apply::run(&host(dir.path()), &patch, true);
    assert!(outcome.ok, "{}", outcome.body);
    assert!(outcome.warnings.is_empty());
    let state = &outcome.body["state"];
    assert_eq!(key(state, "allow_task_management")["effective"], true);
    assert_eq!(key(state, "allow_process_kill")["effective"], false);
    for reserved in ["allow_remote_exec", "allow_updater"] {
        let patch = json!({ reserved: true }).to_string();
        assert!(
            !apply::run(&host(dir.path()), &patch, true).ok,
            "{reserved}"
        );
    }
}

#[test]
fn a_saved_switch_that_config_toml_overrides_is_named() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join(CONFIG_FILE),
        "allow_audit_events = false\n[vpn]\nwireguard = false\n",
    )
    .unwrap();
    let outcome = patch(
        &host(dir.path()),
        &json!({ "allow_audit_events": true, "vpn": { "wireguard": true }, "allow_cleanup": true }),
    );
    assert!(outcome.ok);
    assert_eq!(outcome.warnings.len(), 2, "{:?}", outcome.warnings);
    for name in ["allow_audit_events", "vpn.wireguard"] {
        assert!(
            outcome
                .warnings
                .iter()
                .any(|warning| warning.starts_with(name) && warning.contains("config.toml")),
            "{name}"
        );
    }
}

#[test]
fn the_startup_inventory_can_be_switched_on() {
    let dir = tempfile::tempdir().unwrap();
    let outcome = patch(
        &host(dir.path()),
        &json!({ "allow_startup_inventory": true }),
    );
    assert!(outcome.ok, "{}", outcome.body);
    assert_eq!(
        key(&outcome.body["state"], "allow_startup_inventory")["effective"],
        true
    );
}
