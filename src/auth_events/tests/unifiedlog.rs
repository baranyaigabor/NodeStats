use super::*;
use crate::auth_events::{
    classify::{Kind, Service},
    unifiedlog::{
        UnifiedLog,
        ndjson::{parse_events, parse_stamp},
    },
};
use time::UtcOffset;

fn local_stamp(epoch: i64) -> String {
    let at = OffsetDateTime::from_unix_timestamp(epoch)
        .unwrap()
        .to_offset(UtcOffset::from_hms(1, 0, 0).unwrap());
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.595721+0100",
        at.year(),
        u8::from(at.month()),
        at.day(),
        at.hour(),
        at.minute(),
        at.second()
    )
}

fn entry(trace: u64, epoch: i64, process: &str, message: &str) -> String {
    json!({
        "timezoneName": "",
        "messageType": "Default",
        "eventType": "logEvent",
        "subsystem": "",
        "processImagePath": format!("/usr/bin/{process}"),
        "timestamp": local_stamp(epoch),
        "machTimestamp": epoch * 1000,
        "eventMessage": message,
        "traceID": trace,
        "processID": 422,
    })
    .to_string()
}

#[test]
fn stamps_convert_with_their_offset() {
    let utc = NOW_EPOCH;
    assert_eq!(parse_stamp(&local_stamp(utc)), Some(utc));
    assert_eq!(
        parse_stamp("2026-12-14 02:44:33.595721+0100"),
        parse_stamp("2026-12-14 01:44:33.000000+0000")
    );
    assert_eq!(
        parse_stamp("2026-12-14 02:44:33.5-0830"),
        parse_stamp("2026-12-14 11:14:33.0+0000")
    );
    for bad in [
        "",
        "2026-12-14",
        "2026-13-14 02:44:33.5+0100",
        "2026-12-14 02:44:33",
        "x y+z",
    ] {
        assert_eq!(parse_stamp(bad), None, "{bad}");
    }
}

#[test]
fn log_lines_parse_into_events_and_noise_is_skipped() {
    let output = format!(
        "Filtering the log data using \"process == x\"\n{}\n{{broken\n{}\n{{\"timestamp\":\"2026-12-14 02:44:33.5+0100\"}}\n",
        entry(
            1,
            NOW_EPOCH - 10,
            "sudo",
            "boss : TTY=ttys001 ; USER=root ; COMMAND=/usr/bin/true"
        ),
        entry(
            2,
            NOW_EPOCH - 5,
            "loginwindow",
            "x ess_notify_lw_session_unlock"
        )
    );
    let events = parse_events(&output);
    assert_eq!(events.len(), 2);
    assert_eq!(
        (
            events[0].process.as_str(),
            events[0].at,
            events[0].key.as_str()
        ),
        (
            "sudo",
            NOW_EPOCH - 10,
            "1|{}|sudo"
                .replace("{}", &((NOW_EPOCH - 10) * 1000).to_string())
                .as_str()
        )
    );
    assert!(parse_events(&format!("{{\"x\":\"{}\"}}", "a".repeat(20_000))).is_empty());
}

#[test]
fn macos_log_messages_are_classified() {
    let kind = |process: &str, message: &str| {
        classify(process, message).map(|event| (event.kind, event.service))
    };
    assert_eq!(
        kind(
            "loginwindow",
            "     loginwindow sending ess_notify_lw_session_unlock"
        ),
        Some((Kind::LoginSuccess, Service::Console))
    );
    assert_eq!(
        kind(
            "loginwindow",
            "-[X y] | loginwindow sending ess_notify_lw_session_login"
        ),
        Some((Kind::LoginSuccess, Service::Console))
    );
    assert_eq!(
        kind(
            "loginwindow",
            "loginwindow sending ess_notify_lw_session_logout"
        ),
        Some((Kind::Logoff, Service::Console))
    );
    assert_eq!(
        kind(
            "loginwindow",
            "loginwindow sending ess_notify_lw_session_lock"
        ),
        None
    );
    assert_eq!(
        kind("loginwindow", "Timer fired, writing a snapshot to disk"),
        None
    );
    assert_eq!(
        kind(
            "authd",
            "Failed to authorize right 'system.login.console' by client '/System/Library/CoreServices/loginwindow.app' [91796]"
        ),
        Some((Kind::LoginFailure, Service::Console))
    );
    assert_eq!(
        kind(
            "authd",
            "Failed to authorize right 'com.apple.ServiceManagement.daemons.modify' by client"
        ),
        None
    );
    assert_eq!(
        kind(
            "authd",
            "Succeeded authorizing right 'system.login.console' by client '/System/Library/CoreServices/loginwindow.app'"
        ),
        None
    );
    assert_eq!(
        kind(
            "sudo",
            "    boss : 1 incorrect password attempt ; PWD=/tmp ; USER=root ; COMMAND=/usr/bin/true"
        ),
        Some((Kind::LoginFailure, Service::Sudo))
    );
    assert_eq!(
        kind(
            "sudo",
            "    boss : TTY=ttys001 ; PWD=/tmp ; USER=root ; COMMAND=/usr/bin/true"
        ),
        Some((Kind::PrivilegeUse, Service::Sudo))
    );
    assert_eq!(
        kind(
            "sudo",
            "    boss : a password is required ; PWD=/tmp ; USER=root ; COMMAND=/bin/ls"
        ),
        Some((Kind::PrivilegeUse, Service::Sudo))
    );
    assert_eq!(kind("sudo", "Retrieve Group by ID"), None);
    assert_eq!(
        kind("su", "BAD SU boss to root on /dev/ttys001"),
        Some((Kind::LoginFailure, Service::Su))
    );
    assert_eq!(
        kind("su", "boss to root on /dev/ttys001"),
        Some((Kind::PrivilegeUse, Service::Su))
    );
    assert_eq!(
        kind("su", "(to root) boss on pts/0"),
        Some((Kind::PrivilegeUse, Service::Su))
    );
    assert_eq!(
        kind(
            "sshd-session",
            "Accepted publickey for boss from 10.0.0.9 port 5 ssh2"
        ),
        Some((Kind::LoginSuccess, Service::Sshd))
    );
    assert_eq!(kind("mdmclient", "Accepted something"), None);
}

#[cfg(unix)]
mod scripted {
    use super::*;
    use crate::auth_events::sessions::{Inventory, Lister};
    use std::{os::unix::fs::PermissionsExt, time::Duration};

    struct NoSessions;

    impl Lister for NoSessions {
        fn list(&self) -> Result<Inventory, SourceStatus> {
            Err(SourceStatus::Unsupported)
        }
    }

    fn script(dir: &Path) {
        let path = dir.join("log");
        let body = "#!/bin/sh\n\
            echo \"$@\" >> \"$0.args\"\n\
            n=$(cat \"$0.calls\" 2>/dev/null || echo 0); n=$((n+1)); echo $n > \"$0.calls\"\n\
            if [ -f \"$0.stderr\" ]; then cat \"$0.stderr\" >&2; exit 1; fi\n\
            cat \"$0.out.$n\" 2>/dev/null; exit 0\n";
        fs::write(&path, body).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn answer(dir: &Path, call: usize, lines: &[String]) {
        fs::write(dir.join(format!("log.out.{call}")), lines.join("\n")).unwrap();
    }

    fn arguments(dir: &Path) -> Vec<String> {
        fs::read_to_string(dir.join("log.args"))
            .unwrap_or_default()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    fn provider(rig: &Rig, interval: Duration) -> AuthEvents {
        AuthEvents::with_sources(
            Arc::clone(&rig.policy),
            UnifiedLog::new(vec![rig.dir.path().join("log")], NoSessions, interval),
        )
    }

    fn total(section: &Value, kind: &str, service: &str) -> u64 {
        section["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry["kind"] == kind && entry["service"] == service)
            .map(|entry| entry["count"].as_u64().unwrap())
            .sum()
    }

    #[test]
    fn the_first_read_is_short_and_a_restart_continues_from_the_cursor_without_duplicates() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(dir);
        let batch = [
            entry(
                1,
                NOW_EPOCH - 100,
                "sudo",
                "boss : 1 incorrect password attempt ; COMMAND=/usr/bin/true",
            ),
            entry(
                2,
                NOW_EPOCH - 60,
                "loginwindow",
                "loginwindow sending ess_notify_lw_session_unlock",
            ),
            entry(
                3,
                NOW_EPOCH - 10,
                "su",
                "BAD SU boss to root on /dev/ttys001",
            ),
        ];
        answer(dir, 1, &batch);
        let section = provider(&rig, Duration::ZERO).collect_at(now()).unwrap();
        assert_eq!(section["coverage"], "unifiedlog");
        assert_eq!(section["eventsStatus"], "ok");
        assert_eq!(section["sourceStatus"]["unifiedlog"], "ok");
        assert_eq!(total(&section, "loginFailure", "sudo"), 1);
        assert_eq!(total(&section, "loginSuccess", "console"), 1);
        assert_eq!(total(&section, "loginFailure", "su"), 1);
        let first = &arguments(dir)[0];
        assert!(
            first.contains(&format!("--start @{}", NOW_EPOCH - 15 * 60)),
            "{first}"
        );
        assert!(first.contains("--style ndjson"));
        assert!(first.contains("ess_notify_lw_session_"));

        let mut overlap = batch.to_vec();
        overlap.push(entry(
            4,
            NOW_EPOCH - 5,
            "su",
            "BAD SU boss to root on /dev/ttys001",
        ));
        answer(dir, 2, &overlap);
        let again = provider(&rig, Duration::ZERO).collect_at(now()).unwrap();
        assert!(arguments(dir)[1].contains(&format!("--start @{}", NOW_EPOCH - 15)));
        assert_eq!(total(&again, "loginFailure", "su"), 2);
        assert_eq!(total(&again, "loginFailure", "sudo"), 1);
        assert_eq!(total(&again, "loginSuccess", "console"), 1);
    }

    #[test]
    fn the_range_after_a_long_gap_is_capped() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(dir);
        provider(&rig, Duration::ZERO).collect_at(now()).unwrap();
        let later = now() + time::Duration::hours(6);
        provider(&rig, Duration::ZERO).collect_at(later).unwrap();
        assert!(
            arguments(dir)[1].contains(&format!("--start @{}", later.unix_timestamp() - 30 * 60))
        );
    }

    #[test]
    fn a_log_the_account_may_not_read_is_denied() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(dir);
        fs::write(
            dir.join("log.stderr"),
            "log: Failed to open the log store: Operation not permitted\n",
        )
        .unwrap();
        let section = provider(&rig, Duration::ZERO).collect_at(now()).unwrap();
        assert_eq!(section["coverage"], "none");
        assert_eq!(section["eventsStatus"], "denied");
        assert_eq!(section["sourceStatus"]["unifiedlog"], "denied");
        assert_eq!(section["events"], json!([]));
    }

    #[test]
    fn another_failure_is_unknown_and_stale_after_a_good_read() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(dir);
        let mut reader = provider(&rig, Duration::ZERO);
        let ok = reader.collect_at(now()).unwrap();
        assert_eq!(ok["eventsStatus"], "ok");
        fs::write(dir.join("log.stderr"), "log: something went wrong\n").unwrap();
        let stale = reader.collect_at(now()).unwrap();
        assert_eq!(stale["eventsStatus"], "stale");
        assert!(stale["lastOkAt"].is_string());
        let fresh = Rig::new(ENABLED);
        script(fresh.dir.path());
        fs::write(
            fresh.dir.path().join("log.stderr"),
            "log: something went wrong\n",
        )
        .unwrap();
        let unknown = provider(&fresh, Duration::ZERO).collect_at(now()).unwrap();
        assert_eq!(unknown["eventsStatus"], "unknown");
    }

    #[test]
    fn a_missing_tool_is_unsupported() {
        let rig = Rig::new(ENABLED);
        let section = provider(&rig, Duration::ZERO).collect_at(now()).unwrap();
        assert_eq!(section["eventsStatus"], "unsupported");
        assert_eq!(section["coverage"], "none");
    }

    #[test]
    fn the_slow_log_is_not_read_again_within_the_interval() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(dir);
        answer(
            dir,
            1,
            &[entry(
                1,
                NOW_EPOCH - 10,
                "su",
                "BAD SU boss to root on /dev/ttys001",
            )],
        );
        let mut provider = provider(&rig, Duration::from_secs(60));
        let first = provider.collect_at(now()).unwrap();
        let second = provider.collect_at(now()).unwrap();
        assert_eq!(arguments(dir).len(), 1);
        assert_eq!(first["events"], second["events"]);
        assert_eq!(second["eventsStatus"], "ok");
    }

    #[test]
    fn names_appear_only_with_the_audit_include_sources_option() {
        let line = entry(
            1,
            NOW_EPOCH - 10,
            "sshd",
            "Failed password for mallory from 203.0.113.9 port 22 ssh2",
        );
        let plain = Rig::new(ENABLED);
        script(plain.dir.path());
        answer(plain.dir.path(), 1, std::slice::from_ref(&line));
        let section = provider(&plain, Duration::ZERO).collect_at(now()).unwrap();
        let text = section.to_string();
        assert!(!text.contains("mallory") && !text.contains("203.0.113.9"));
        assert_eq!(total(&section, "loginFailure", "sshd"), 1);

        let open = Rig::new("allow_audit_events = true\n[audit]\ninclude_sources = true\n");
        script(open.dir.path());
        answer(open.dir.path(), 1, std::slice::from_ref(&line));
        let with = provider(&open, Duration::ZERO).collect_at(now()).unwrap();
        assert_eq!(with["events"][0]["users"][0]["name"], "mallory");
    }
}
