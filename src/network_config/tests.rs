use super::*;
use crate::config::{self, FileConfig};

fn settings(text: &str) -> NetworkSettings {
    NetworkSettings::resolve(&config::parse(text))
}

#[test]
fn a_missing_or_invalid_file_means_no_checks_no_sources_and_both_adapters() {
    for state in [
        ConfigState::Missing,
        ConfigState::Invalid("broken".into()),
        ConfigState::Loaded(FileConfig::default()),
    ] {
        let resolved = NetworkSettings::resolve(&state);
        assert_eq!(resolved, NetworkSettings::default());
        assert!(resolved.vpn.wireguard && resolved.vpn.tailscale);
        assert_eq!(resolved.vpn.ping_interval, None);
        assert!(!resolved.audit.include_sources);
        assert!(resolved.uptime.checks.is_empty());
    }
}

#[test]
fn vpn_toggles_and_the_ping_schedule_resolve_and_clamp() {
    let resolved = settings(
        "[vpn]\nwireguard = false\ntailscale_ping = true\ntailscale_ping_interval_secs = 5\n",
    );
    assert!(!resolved.vpn.wireguard);
    assert!(resolved.vpn.tailscale);
    assert_eq!(resolved.vpn.ping_interval, Some(PING_INTERVAL_MIN));
    let default_ping = settings("[vpn]\ntailscale_ping = true\n");
    assert_eq!(default_ping.vpn.ping_interval, Some(PING_INTERVAL_DEFAULT));
    let off = settings("[vpn]\ntailscale_ping_interval_secs = 600\n");
    assert_eq!(off.vpn.ping_interval, None);
}

#[test]
fn audit_sources_are_off_unless_asked_for() {
    assert!(!settings("[audit]\n").audit.include_sources);
    assert!(
        settings("[audit]\ninclude_sources = true\n")
            .audit
            .include_sources
    );
}

const CHECKS: &str = r#"
[[uptime.check]]
name = "Website"
kind = "http"
target = "https://example.com/health"
interval_s = 5
timeout_s = 99
expect_status = 204

[[uptime.check]]
name = "Database"
kind = "tcp"
target = "db.internal:5432"
allow_private = true
failure_threshold = 50
"#;

#[test]
fn checks_resolve_with_defaults_and_every_number_clamped() {
    let resolved = settings(CHECKS).uptime;
    assert!(resolved.rejected.is_empty());
    let [website, database] = resolved.checks.as_slice() else {
        panic!("two checks expected");
    };
    assert_eq!(website.kind, CheckKind::Http);
    assert_eq!(website.target.host(), "example.com");
    assert_eq!(website.target.port(), 443);
    assert_eq!(website.interval, CHECK_INTERVAL_MIN);
    assert_eq!(website.timeout, CHECK_TIMEOUT_MAX);
    assert_eq!(website.expect_status, Some(204));
    assert!(!website.allow_private);
    assert_eq!(website.failure_threshold, FAILURE_THRESHOLD_DEFAULT);
    assert_eq!(
        database.target,
        Target::Socket {
            host: "db.internal".into(),
            port: 5432
        }
    );
    assert_eq!(database.interval, CHECK_INTERVAL_DEFAULT);
    assert_eq!(database.timeout, CHECK_TIMEOUT_DEFAULT);
    assert!(database.allow_private);
    assert_eq!(database.failure_threshold, FAILURE_THRESHOLD_MAX);
}

fn rejection(kind: &str, target: &str) -> String {
    let text =
        format!("[[uptime.check]]\nname = \"x\"\nkind = \"{kind}\"\ntarget = \"{target}\"\n");
    let resolved = settings(&text).uptime;
    assert!(resolved.checks.is_empty(), "{target}");
    resolved.rejected[0].reason.clone()
}

#[test]
fn unusable_targets_are_rejected_with_a_reason_and_never_run() {
    assert!(rejection("http", "ftp://example.com").contains("http or https"));
    assert!(rejection("http", "https://user:secret@example.com/").contains("credentials"));
    assert!(rejection("http", "not a url").contains("not a URL"));
    assert!(rejection("tcp", "example.com").contains("host:port"));
    assert!(rejection("tcp", "example.com:80/path").contains("only host:port"));
    assert!(rejection("tcp", "user@example.com:80").contains("only host:port"));
}

#[test]
fn an_ipv6_literal_target_loses_its_brackets_for_connecting() {
    let resolved = settings(
        "[[uptime.check]]\nname = \"v6\"\nkind = \"tcp\"\ntarget = \"[::1]:8080\"\nallow_private = true\n",
    )
    .uptime;
    assert_eq!(resolved.checks[0].target.host(), "::1");
    assert_eq!(resolved.checks[0].target.port(), 8080);
    let url = settings(
        "[[uptime.check]]\nname = \"v6\"\nkind = \"http\"\ntarget = \"http://[::1]:8080/\"\n",
    )
    .uptime;
    assert_eq!(url.checks[0].target.host(), "::1");
}

#[test]
fn duplicate_empty_and_surplus_checks_are_rejected() {
    let duplicate = "[[uptime.check]]\nname = \"a\"\nkind = \"tcp\"\ntarget = \"h:1\"\n\
        [[uptime.check]]\nname = \"a\"\nkind = \"tcp\"\ntarget = \"h:2\"\n\
        [[uptime.check]]\nname = \"  \"\nkind = \"tcp\"\ntarget = \"h:3\"\n";
    let resolved = settings(duplicate).uptime;
    assert_eq!(resolved.checks.len(), 1);
    assert_eq!(resolved.rejected.len(), 2);
    assert!(resolved.rejected[0].reason.contains("another check"));
    assert!(resolved.rejected[1].reason.contains("empty"));

    let mut many = String::new();
    for index in 0..=MAX_UPTIME_CHECKS {
        many.push_str(&format!(
            "[[uptime.check]]\nname = \"c{index}\"\nkind = \"tcp\"\ntarget = \"h:{}\"\n",
            index + 1
        ));
    }
    let resolved = settings(&many).uptime;
    assert_eq!(resolved.checks.len(), MAX_UPTIME_CHECKS);
    assert_eq!(resolved.rejected.len(), 1);
}

#[test]
fn unknown_keys_in_the_new_tables_fail_the_whole_file_closed() {
    for text in [
        "[vpn]\nwireguard_typo = true\n",
        "[audit]\ninclude_source = true\n",
        "[uptime]\nchecks = []\n",
        "[[uptime.check]]\nname = \"a\"\nkind = \"tcp\"\ntarget = \"h:1\"\nintervals = 5\n",
        "[[uptime.check]]\nname = \"a\"\nkind = \"smtp\"\ntarget = \"h:1\"\n",
    ] {
        assert!(
            matches!(config::parse(text), ConfigState::Invalid(_)),
            "{text}"
        );
    }
}

#[test]
fn the_capability_keys_parse_from_the_file_and_the_environment() {
    let ConfigState::Loaded(layer) = config::parse(
        "allow_network_inventory = true\nallow_vpn_inventory = true\nallow_audit_events = false\n",
    ) else {
        panic!("the capability keys must parse");
    };
    assert_eq!(layer.allow_network_inventory, Some(true));
    assert_eq!(layer.allow_vpn_inventory, Some(true));
    assert_eq!(layer.allow_audit_events, Some(false));
    let from_env = FileConfig::from_env(&|name| {
        (name == "NODESTATS_ALLOW_AUDIT_EVENTS").then(|| "on".to_owned())
    })
    .unwrap();
    assert_eq!(from_env.allow_audit_events, Some(true));
    assert_eq!(from_env.allow_network_inventory, None);
}
