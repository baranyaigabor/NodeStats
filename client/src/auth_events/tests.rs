use super::{
    authlog::{FIRST_READ_BYTES, read_incremental},
    classify::{Kind, Service, classify},
    clock::local_epoch,
    journal::{classify_failure, parse_entries},
    ledger::{Ledger, Mark},
    sessions::{SessionSource, Sessions, parse_list, parse_show, parse_utmp},
    syslog::parse_line,
    tally::{BUCKET_SECS, Tally, WINDOW_SECS},
    *,
};
use crate::{
    config::CONFIG_FILE,
    policy::{self, EntryPoint, Flags},
};
use serde_json::json;
use std::{fs, net::IpAddr, path::Path};
use tempfile::TempDir;

const NOW_EPOCH: i64 = 1_797_249_600;

fn now() -> OffsetDateTime {
    OffsetDateTime::from_unix_timestamp(NOW_EPOCH).unwrap()
}

fn address(text: &str) -> Option<IpAddr> {
    Some(text.parse().unwrap())
}

#[test]
fn sshd_outcomes_are_classified_with_user_and_address() {
    let accepted = classify(
        "sshd",
        "Accepted publickey for alice from 203.0.113.9 port 51234 ssh2: ED25519 SHA256:abc",
    )
    .unwrap();
    assert_eq!(
        (accepted.kind, accepted.service),
        (Kind::LoginSuccess, Service::Sshd)
    );
    assert_eq!(
        (accepted.user.as_deref(), accepted.address),
        (Some("alice"), address("203.0.113.9"))
    );
    let failed = classify(
        "sshd-session",
        "Failed password for root from 2001:db8::7 port 22 ssh2",
    )
    .unwrap();
    assert_eq!(
        (failed.kind, failed.address),
        (Kind::LoginFailure, address("2001:db8::7"))
    );
    let invalid = classify("sshd", "Invalid user admin from 198.51.100.4 port 40022").unwrap();
    assert_eq!(
        (invalid.kind, invalid.user.as_deref()),
        (Kind::InvalidUser, Some("admin"))
    );
}

#[test]
fn an_attempt_on_an_invalid_user_is_counted_once() {
    assert!(
        classify(
            "sshd",
            "Failed password for invalid user admin from 198.51.100.4 port 40022 ssh2"
        )
        .is_none()
    );
    assert!(classify("sshd", "pam_unix(sshd:auth): authentication failure; logname= uid=0 euid=0 tty=ssh ruser= rhost=198.51.100.4").is_none());
    assert!(
        classify(
            "sshd",
            "Connection closed by authenticating user root 198.51.100.4 port 1 [preauth]"
        )
        .is_none()
    );
}

#[test]
fn a_crafted_user_name_cannot_move_the_address() {
    let crafted = classify(
        "sshd",
        "Invalid user bob from 10.0.0.1 from 203.0.113.9 port 22",
    )
    .unwrap();
    assert_eq!(crafted.address, address("203.0.113.9"));
    assert_eq!(crafted.user.as_deref(), Some("bob from 10.0.0.1"));
    let hostile = classify(
        "sshd",
        "Invalid user \u{1b}[31mred\u{7} from 203.0.113.9 port 22",
    )
    .unwrap();
    assert_eq!(hostile.user.as_deref(), Some("[31mred"));
    let no_address = classify("sshd", "Invalid user nobody from not-an-ip port 22").unwrap();
    assert_eq!(no_address.address, None);
}

#[test]
fn sudo_su_and_login_lines_are_classified_and_commands_are_ignored() {
    let command = classify(
        "sudo",
        "alice : TTY=pts/0 ; PWD=/home/alice ; USER=root ; COMMAND=/usr/bin/cat /etc/shadow",
    )
    .unwrap();
    assert_eq!(
        (command.kind, command.service, command.user.as_deref()),
        (Kind::PrivilegeUse, Service::Sudo, Some("alice"))
    );
    assert_eq!(
        classify(
            "sudo",
            "alice : 3 incorrect password attempts ; TTY=pts/0 ; COMMAND=/bin/ls"
        )
        .unwrap()
        .kind,
        Kind::LoginFailure
    );
    assert_eq!(
        classify(
            "sudo",
            "bob : user NOT in sudoers ; TTY=pts/1 ; COMMAND=/bin/ls"
        )
        .unwrap()
        .kind,
        Kind::LoginFailure
    );
    assert!(
        classify(
            "sudo",
            "pam_unix(sudo:session): session opened for user root(uid=0) by alice(uid=1000)"
        )
        .is_none()
    );
    assert_eq!(
        classify("su", "(to root) alice on pts/0")
            .unwrap()
            .user
            .as_deref(),
        Some("alice")
    );
    assert_eq!(
        classify("su", "Successful su for root by alice")
            .unwrap()
            .kind,
        Kind::PrivilegeUse
    );
    assert_eq!(
        classify("su", "FAILED su for root by alice").unwrap().kind,
        Kind::LoginFailure
    );
    assert_eq!(
        classify("su", "FAILED SU (to root) alice on pts/0")
            .unwrap()
            .user
            .as_deref(),
        Some("alice")
    );
    let failed = classify(
        "login",
        "FAILED LOGIN (1) on '/dev/tty1' FOR 'mallory', Authentication failure",
    )
    .unwrap();
    assert_eq!(
        (failed.kind, failed.user.as_deref()),
        (Kind::LoginFailure, Some("mallory"))
    );
    assert_eq!(
        classify("login", "LOGIN ON tty1 BY alice").unwrap().kind,
        Kind::LoginSuccess
    );
    assert!(
        classify(
            "cron",
            "Accepted publickey for alice from 203.0.113.9 port 1"
        )
        .is_none()
    );
    assert!(classify("sshd", "Server listening on 0.0.0.0 port 22.").is_none());
}

#[test]
fn syslog_lines_parse_in_the_iso_and_the_classic_form() {
    let iso = parse_line("2026-12-14T11:30:05.123456+01:00 web1 sshd[812]: Failed password for root from 203.0.113.9 port 22 ssh2", now()).unwrap();
    assert_eq!(iso.at, 1_797_244_205);
    assert_eq!(
        (iso.identifier, iso.message),
        (
            "sshd",
            "Failed password for root from 203.0.113.9 port 22 ssh2"
        )
    );
    let classic = parse_line(
        "Dec 14 10:11:12 web1 sudo:   alice : TTY=pts/0 ; COMMAND=/bin/ls",
        now(),
    )
    .unwrap();
    assert_eq!(classic.at, local_epoch(2026, 12, 14, 10, 11, 12).unwrap());
    assert_eq!(
        (classic.identifier, classic.message),
        ("sudo", "alice : TTY=pts/0 ; COMMAND=/bin/ls")
    );
    let single_digit_day =
        parse_line("Dec  4 01:02:03 web1 su: (to root) alice on pts/0", now()).unwrap();
    assert_eq!(
        single_digit_day.at,
        local_epoch(2026, 12, 4, 1, 2, 3).unwrap()
    );
    assert!(parse_line("garbage", now()).is_none());
    assert!(parse_line("Dec 14 10:11:12 web1 kernel message without colon", now()).is_none());
}

#[test]
fn a_classic_stamp_from_the_end_of_last_year_belongs_to_last_year() {
    let new_year = OffsetDateTime::from_unix_timestamp(1_798_762_800).unwrap();
    let line = parse_line(
        "Dec 31 23:59:59 web1 sshd[1]: Accepted password for a from 192.0.2.1 port 1 ssh2",
        new_year,
    )
    .unwrap();
    assert_eq!(line.at, local_epoch(2026, 12, 31, 23, 59, 59).unwrap());
}

fn journal_line(cursor: &str, at: i64, identifier: &str, message: &str) -> String {
    json!({
        "__CURSOR": cursor,
        "__REALTIME_TIMESTAMP": (at * 1_000_000).to_string(),
        "SYSLOG_IDENTIFIER": identifier,
        "MESSAGE": message,
    })
    .to_string()
}

#[test]
fn journal_output_parses_and_skips_noise_and_cut_off_lines() {
    let bytes: Vec<u32> = "Failed password for root from 203.0.113.9 port 1 ssh2"
        .bytes()
        .map(u32::from)
        .collect();
    let binary = json!({"__CURSOR": "c2", "__REALTIME_TIMESTAMP": "1797249000000000", "_COMM": "sshd", "MESSAGE": bytes}).to_string();
    let cut = journal_line("c3", NOW_EPOCH, "sshd", "x");
    let output = format!(
        "-- No entries --\n{}\n{binary}\nnot json\n{{\"__CURSOR\": \"c9\"}}\n{}",
        journal_line("c1", NOW_EPOCH - 60, "sudo", "alice : COMMAND=/bin/ls"),
        &cut[..cut.len() - 5],
    );
    let entries = parse_entries(&output);
    assert_eq!(
        entries
            .iter()
            .map(|entry| entry.cursor.as_str())
            .collect::<Vec<_>>(),
        ["c1", "c2"]
    );
    assert_eq!(entries[0].at, NOW_EPOCH - 60);
    assert_eq!(
        (
            entries[1].identifier.as_str(),
            entries[1].message.starts_with("Failed password")
        ),
        ("sshd", true)
    );
}

#[test]
fn journal_failures_are_classified() {
    assert_eq!(
        classify_failure(
            "Hint: You are currently not seeing messages from other users and the system."
        ),
        SourceStatus::Denied
    );
    assert_eq!(
        classify_failure("Failed to open journal: Permission denied"),
        SourceStatus::Denied
    );
    assert_eq!(classify_failure("Failed to seek"), SourceStatus::Unknown);
}

fn write_lines(path: &Path, lines: &[&str]) {
    let mut text = String::new();
    for line in lines {
        text.push_str(line);
        text.push('\n');
    }
    fs::write(path, text).unwrap();
}

fn append(path: &Path, text: &str) {
    use std::io::Write;
    fs::OpenOptions::new()
        .append(true)
        .open(path)
        .unwrap()
        .write_all(text.as_bytes())
        .unwrap();
}

fn texts(batch: &authlog::Batch) -> Vec<&str> {
    batch.lines.iter().map(|line| line.text.as_str()).collect()
}

#[test]
fn a_log_is_read_incrementally_and_a_partial_line_waits_for_its_newline() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("auth.log");
    write_lines(&log, &["one", "two"]);
    let first = read_incremental(std::slice::from_ref(&log), None).unwrap();
    assert_eq!(texts(&first), ["one", "two"]);
    append(&log, "three");
    let second = read_incremental(std::slice::from_ref(&log), first.resume_at()).unwrap();
    assert!(second.lines.is_empty());
    assert_eq!(second.resume_at(), first.resume_at());
    append(&log, "\nfour\n");
    let third = read_incremental(std::slice::from_ref(&log), second.resume_at()).unwrap();
    assert_eq!(texts(&third), ["three", "four"]);
    assert_eq!(third.lines[0].offset, 8);
    let idle = read_incremental(&[log], third.resume_at()).unwrap();
    assert!(idle.lines.is_empty());
}

#[cfg(unix)]
#[test]
fn rotation_reads_the_old_tail_first_and_then_the_new_file() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("auth.log");
    write_lines(&log, &["a1", "a2"]);
    let before = read_incremental(std::slice::from_ref(&log), None).unwrap();
    append(&log, "a3\n");
    fs::rename(&log, dir.path().join("auth.log.1")).unwrap();
    write_lines(&log, &["b1", "b2"]);
    let after = read_incremental(std::slice::from_ref(&log), before.resume_at()).unwrap();
    assert_eq!(texts(&after), ["a3", "b1", "b2"]);
    assert_eq!(after.marks.len(), 2);
    assert_ne!(after.marks[0].inode, after.marks[1].inode);
    let next = read_incremental(&[log], after.resume_at()).unwrap();
    assert!(next.lines.is_empty());
}

#[cfg(unix)]
#[test]
fn rotation_with_a_dated_name_is_found_by_its_identity() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("secure");
    write_lines(&log, &["s1"]);
    let before = read_incremental(std::slice::from_ref(&log), None).unwrap();
    append(&log, "s2\n");
    fs::rename(&log, dir.path().join("secure-20261214")).unwrap();
    fs::write(dir.path().join("secure-20261213.gz"), b"compressed").unwrap();
    write_lines(&log, &["s3"]);
    let after = read_incremental(&[log], before.resume_at()).unwrap();
    assert_eq!(texts(&after), ["s2", "s3"]);
}

#[cfg(unix)]
#[test]
fn a_vanished_old_file_or_a_truncated_log_restarts_from_the_beginning() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("auth.log");
    write_lines(&log, &["a1", "a2", "a3"]);
    let before = read_incremental(std::slice::from_ref(&log), None).unwrap();
    let elsewhere = tempfile::tempdir().unwrap();
    fs::rename(&log, elsewhere.path().join("gone")).unwrap();
    write_lines(&log, &["n1", "n2", "n3"]);
    let replaced = read_incremental(std::slice::from_ref(&log), before.resume_at()).unwrap();
    assert_eq!(texts(&replaced), ["n1", "n2", "n3"]);
    fs::write(&log, "t1\n").unwrap();
    let truncated = read_incremental(&[log], replaced.resume_at()).unwrap();
    assert_eq!(texts(&truncated), ["t1"]);
}

#[test]
fn the_first_read_of_a_large_log_starts_on_a_line_boundary() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("auth.log");
    let line =
        "Dec 14 10:11:12 host sshd[1]: Failed password for root from 203.0.113.9 port 22 ssh2";
    let count = (FIRST_READ_BYTES as usize * 3 / 2) / (line.len() + 1);
    write_lines(&log, &vec![line; count]);
    let batch = read_incremental(&[log], None).unwrap();
    assert!(batch.lines.len() < count);
    assert!(batch.lines.iter().all(|entry| entry.text == line));
}

#[test]
fn a_missing_log_is_unsupported_and_an_unreadable_one_is_denied() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("auth.log");
    assert_eq!(
        read_incremental(std::slice::from_ref(&missing), None).unwrap_err(),
        SourceStatus::Unsupported
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        write_lines(&missing, &["x"]);
        fs::set_permissions(&missing, fs::Permissions::from_mode(0o000)).unwrap();
        let readable_anyway = fs::File::open(&missing).is_ok();
        let result = read_incremental(&[missing], None);
        if !readable_anyway {
            assert_eq!(result.unwrap_err(), SourceStatus::Denied);
        }
    }
}

fn sshd_failure(at: i64, user: &str, source: &str) -> (i64, String, String) {
    (
        at,
        "sshd".into(),
        format!("Failed password for {user} from {source} port 22 ssh2"),
    )
}

fn journal_entries(items: &[(i64, String, String)], first_cursor: usize) -> Vec<journal::Entry> {
    items
        .iter()
        .enumerate()
        .map(|(index, (at, identifier, message))| journal::Entry {
            cursor: format!("cursor-{}", first_cursor + index),
            at: *at,
            identifier: identifier.clone(),
            message: message.clone(),
        })
        .collect()
}

#[test]
fn journal_entries_are_counted_per_bucket_and_a_replay_adds_nothing() {
    let mut ledger = Ledger::load(None);
    let items = [
        sshd_failure(NOW_EPOCH - 100, "root", "203.0.113.9"),
        sshd_failure(NOW_EPOCH - 90, "root", "203.0.113.9"),
        (
            NOW_EPOCH - 80,
            "sshd".into(),
            "Accepted password for alice from 192.0.2.7 port 22 ssh2".into(),
        ),
    ];
    let entries = journal_entries(&items, 0);
    assert_eq!(ledger.ingest_journal(&entries, now(), false), 3);
    assert_eq!(ledger.ingest_journal(&entries, now(), false), 0);
    assert_eq!(ledger.journal_cursor(), Some("cursor-2"));
    let (buckets, dropped) = ledger.tally().newest(10);
    assert_eq!(dropped, 0);
    let failures: u32 = buckets
        .iter()
        .filter(|bucket| bucket.kind == Kind::LoginFailure)
        .map(|bucket| bucket.count)
        .sum();
    let successes: u32 = buckets
        .iter()
        .filter(|bucket| bucket.kind == Kind::LoginSuccess)
        .map(|bucket| bucket.count)
        .sum();
    assert_eq!((failures, successes), (2, 1));
    assert!(buckets.iter().all(|bucket| bucket.start % BUCKET_SECS == 0));
}

#[cfg(unix)]
#[test]
fn log_lines_replayed_after_a_rotation_are_not_counted_again() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("auth.log");
    let stamp = "2026-12-14T11:55:00+00:00 host sshd[1]:";
    write_lines(
        &log,
        &[&format!(
            "{stamp} Failed password for root from 203.0.113.9 port 22 ssh2"
        )],
    );
    let first = read_incremental(std::slice::from_ref(&log), None).unwrap();
    let mut ledger = Ledger::load(None);
    assert_eq!(ledger.ingest_authlog(&first, now(), false), 1);
    append(
        &log,
        &format!("{stamp} Failed password for root from 203.0.113.9 port 22 ssh2\n"),
    );
    fs::rename(&log, dir.path().join("auth.log.1")).unwrap();
    write_lines(
        &log,
        &[&format!("{stamp} Invalid user x from 203.0.113.9 port 22")],
    );
    let rotated = read_incremental(&[log], ledger.authlog_mark()).unwrap();
    assert_eq!(rotated.lines.len(), 2);
    assert_eq!(ledger.ingest_authlog(&rotated, now(), false), 2);
    assert_eq!(ledger.ingest_authlog(&rotated, now(), false), 0);
    assert_eq!(ledger.ingest_authlog(&first, now(), false), 0);
    let total: u32 = ledger
        .tally()
        .newest(10)
        .0
        .iter()
        .map(|bucket| bucket.count)
        .sum();
    assert_eq!(total, 3);
}

#[test]
fn old_and_future_events_are_ignored_and_the_window_is_pruned() {
    let mut tally = Tally::default();
    let event = || {
        classify(
            "sshd",
            "Failed password for root from 203.0.113.9 port 22 ssh2",
        )
        .unwrap()
    };
    assert!(tally.record(NOW_EPOCH - 10, event(), NOW_EPOCH, false));
    assert!(!tally.record(NOW_EPOCH - WINDOW_SECS - 1, event(), NOW_EPOCH, false));
    assert!(!tally.record(NOW_EPOCH + 3_600, event(), NOW_EPOCH, false));
    tally.prune(NOW_EPOCH + WINDOW_SECS + 2 * BUCKET_SECS);
    assert_eq!(tally.len(), 0);
}

#[test]
fn sources_are_stored_only_on_request_and_can_be_stripped() {
    let items = [sshd_failure(NOW_EPOCH - 60, "mallory", "203.0.113.9")];
    let mut plain = Ledger::load(None);
    plain.ingest_journal(&journal_entries(&items, 0), now(), false);
    assert!(plain.tally().newest(5).0[0].users.is_empty());
    let mut detailed = Ledger::load(None);
    detailed.ingest_journal(&journal_entries(&items, 0), now(), true);
    let bucket = detailed.tally().newest(5).0[0];
    assert_eq!(
        (
            bucket.users[0].name.as_str(),
            bucket.addresses[0].name.as_str()
        ),
        ("mallory", "203.0.113.9")
    );
    detailed.strip_sources();
    assert!(detailed.tally().newest(5).0[0].users.is_empty());
}

#[test]
fn state_survives_a_restart_and_a_damaged_file_is_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let items = [sshd_failure(NOW_EPOCH - 60, "root", "203.0.113.9")];
    let entries = journal_entries(&items, 0);
    let mut first = Ledger::load(Some(dir.path()));
    first.ingest_journal(&entries, now(), false);
    assert!(first.is_dirty());
    first.save().unwrap();
    assert!(!first.is_dirty());
    let mut restarted = Ledger::load(Some(dir.path()));
    assert_eq!(restarted.journal_cursor(), Some("cursor-0"));
    assert_eq!(restarted.ingest_journal(&entries, now(), false), 0);
    assert_eq!(restarted.tally().newest(5).0[0].count, 1);
    let leftovers: Vec<_> = fs::read_dir(dir.path()).unwrap().flatten().collect();
    assert_eq!(leftovers.len(), 1);
    fs::write(dir.path().join("auth-events.json"), "{ not json").unwrap();
    assert_eq!(Ledger::load(Some(dir.path())).journal_cursor(), None);
    fs::write(
        dir.path().join("auth-events.json"),
        r#"{"version":99,"journal_cursor":"x","seen":[],"authlog":[],"buckets":[]}"#,
    )
    .unwrap();
    assert_eq!(Ledger::load(Some(dir.path())).journal_cursor(), None);
}

const SHOW_SESSION: &str = "Id=3\nName=alice\nType=tty\nClass=user\nRemote=yes\nRemoteHost=203.0.113.9\nService=sshd\nState=active\nTimestamp=Mon 2026-12-14 10:11:12 UTC\n\nId=c1\nName=bob\nType=wayland\nClass=user\nRemote=no\nRemoteHost=\nService=gdm-password\nState=online\nTimestamp=\n";

#[test]
fn loginctl_output_parses_into_sessions() {
    assert_eq!(
        parse_list("      3 1000 alice seat0 pts/0\n     c1 1001 bob   seat0 tty2\n"),
        ["3", "c1"]
    );
    let sessions = parse_show(SHOW_SESSION);
    assert_eq!(sessions.len(), 2);
    assert_eq!(
        (
            sessions[0].id.as_str(),
            sessions[0].remote,
            sessions[0].service.as_deref()
        ),
        ("3", true, Some("sshd"))
    );
    assert_eq!(
        sessions[0].started_at,
        Some(local_epoch(2026, 12, 14, 10, 11, 12).unwrap())
    );
    assert_eq!(
        (
            sessions[1].remote,
            sessions[1].remote_host.clone(),
            sessions[1].started_at
        ),
        (false, None, None)
    );
}

fn utmp_record(kind: i16, line: &str, user: &str, host: &str, seconds: i32) -> Vec<u8> {
    let mut record = vec![0u8; 384];
    record[0..2].copy_from_slice(&kind.to_ne_bytes());
    record[8..8 + line.len()].copy_from_slice(line.as_bytes());
    record[44..44 + user.len()].copy_from_slice(user.as_bytes());
    record[76..76 + host.len()].copy_from_slice(host.as_bytes());
    record[340..344].copy_from_slice(&seconds.to_ne_bytes());
    record
}

#[test]
fn utmp_records_give_user_sessions_only() {
    let mut bytes = utmp_record(2, "~", "reboot", "6.1.0", 1_797_000_000);
    bytes.extend(utmp_record(
        7,
        "pts/0",
        "alice",
        "203.0.113.9",
        1_797_200_000,
    ));
    bytes.extend(utmp_record(8, "pts/1", "bob", "", 1_797_200_100));
    bytes.extend(utmp_record(7, "tty1", "carol", "", 1_797_200_200));
    bytes.extend([0u8; 100]);
    let sessions = parse_utmp(&bytes);
    assert_eq!(sessions.len(), 2);
    assert_eq!(
        (
            sessions[0].id.as_str(),
            sessions[0].remote,
            sessions[0].user.as_deref()
        ),
        ("pts/0", true, Some("alice"))
    );
    assert_eq!(
        (
            sessions[1].id.as_str(),
            sessions[1].remote,
            sessions[1].started_at
        ),
        ("tty1", false, Some(1_797_200_200))
    );
}

#[test]
fn without_loginctl_the_sessions_come_from_utmp_and_without_both_they_are_unsupported() {
    let dir = tempfile::tempdir().unwrap();
    let utmp = dir.path().join("utmp");
    fs::write(
        &utmp,
        utmp_record(7, "pts/0", "alice", "203.0.113.9", 1_797_200_000),
    )
    .unwrap();
    let found = Sessions::new(vec![dir.path().join("nope")], vec![utmp])
        .read()
        .unwrap();
    assert_eq!(
        (found.source, found.total, found.sessions.len()),
        (SessionSource::Utmp, 1, 1)
    );
    let none = Sessions::new(vec![], vec![dir.path().join("nope")]).read();
    assert_eq!(none.unwrap_err(), SourceStatus::Unsupported);
}

struct Rig {
    dir: TempDir,
    policy: Arc<PolicyHandle>,
}

impl Rig {
    fn new(config: &str) -> Self {
        let (dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
        fs::write(dir.path().join(CONFIG_FILE), config).unwrap();
        policy.fresh();
        Self { dir, policy }
    }

    fn provider(&self, journal: &str, log: &str) -> AuthEvents {
        let missing = self.dir.path().join("missing");
        AuthEvents::with_sources(
            Arc::clone(&self.policy),
            Sources::new(
                vec![self.dir.path().join(journal)],
                vec![self.dir.path().join(log)],
                vec![missing.clone()],
                vec![missing],
            ),
        )
    }
}

const ENABLED: &str = "allow_audit_events = true\n";

#[test]
fn nothing_is_read_without_the_audit_events_capability() {
    let rig = Rig::new("");
    assert_eq!(
        rig.provider("journalctl", "auth.log").grant(),
        Grant::Withheld
    );
    assert!(
        rig.provider("journalctl", "auth.log")
            .collect_at(now())
            .is_none()
    );
    let granted = Rig::new(ENABLED);
    assert_eq!(
        granted.provider("journalctl", "auth.log").grant(),
        Grant::Given
    );
}

#[test]
fn without_any_source_the_section_says_unsupported_and_covers_nothing() {
    let rig = Rig::new(ENABLED);
    let section = rig
        .provider("journalctl", "auth.log")
        .collect_at(now())
        .unwrap();
    assert_eq!(section["coverage"], "none");
    assert_eq!(section["eventsStatus"], "unsupported");
    assert_eq!(section["events"], json!([]));
    assert_eq!(section["sessions"]["status"], "unsupported");
}

#[test]
fn the_log_file_serves_when_there_is_no_journal_and_stays_free_of_sources_by_default() {
    let rig = Rig::new(ENABLED);
    write_lines(
        &rig.dir.path().join("auth.log"),
        &[
            "2026-12-14T11:55:00+00:00 host sshd[1]: Failed password for mallory from 203.0.113.9 port 22 ssh2",
        ],
    );
    let mut provider = rig.provider("journalctl", "auth.log");
    let section = provider.collect_at(now()).unwrap();
    assert_eq!(section["coverage"], "authlog");
    assert_eq!(section["eventsStatus"], "ok");
    assert_eq!(
        section["sourceStatus"],
        json!({"journal": "unsupported", "authlog": "ok"})
    );
    assert_eq!(section["includeSources"], false);
    assert_eq!(
        section["events"],
        json!([{"kind": "loginFailure", "service": "sshd", "bucketStart": "2026-12-14T11:55:00Z", "count": 1}])
    );
    let text = section.to_string();
    assert!(!text.contains("mallory") && !text.contains("203.0.113.9"));
    assert_eq!(provider.collect_at(now()).unwrap()["events"][0]["count"], 1);
}

#[test]
fn a_state_file_that_cannot_be_written_makes_the_status_unknown_with_a_reason() {
    let rig = Rig::new(ENABLED);
    fs::create_dir(rig.dir.path().join("auth-events.json")).unwrap();
    write_lines(
        &rig.dir.path().join("auth.log"),
        &[
            "2026-12-14T11:55:00+00:00 host sshd[1]: Failed password for mallory from 203.0.113.9 port 22 ssh2",
        ],
    );
    let section = rig
        .provider("journalctl", "auth.log")
        .collect_at(now())
        .unwrap();
    assert_eq!(section["eventsStatus"], "unknown");
    assert_eq!(section["eventsReason"], "stateNotWritable");
    assert_eq!(section["coverage"], "authlog");
    let healthy = Rig::new(ENABLED);
    write_lines(
        &healthy.dir.path().join("auth.log"),
        &[
            "2026-12-14T11:55:00+00:00 host sshd[1]: Failed password for mallory from 203.0.113.9 port 22 ssh2",
        ],
    );
    let section = healthy
        .provider("journalctl", "auth.log")
        .collect_at(now())
        .unwrap();
    assert_eq!(section["eventsStatus"], "ok");
    assert!(section.get("eventsReason").is_none());
}

#[test]
fn sources_appear_only_with_the_audit_include_sources_option() {
    let rig = Rig::new("allow_audit_events = true\n[audit]\ninclude_sources = true\n");
    write_lines(
        &rig.dir.path().join("auth.log"),
        &[
            "2026-12-14T11:55:00+00:00 host sshd[1]: Failed password for mallory from 203.0.113.9 port 22 ssh2",
        ],
    );
    let section = rig
        .provider("journalctl", "auth.log")
        .collect_at(now())
        .unwrap();
    assert_eq!(section["includeSources"], true);
    assert_eq!(
        section["events"][0]["users"],
        json!([{"name": "mallory", "count": 1}])
    );
    assert_eq!(
        section["events"][0]["addresses"],
        json!([{"name": "203.0.113.9", "count": 1}])
    );
}

#[cfg(unix)]
mod scripted {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn script(dir: &Path, name: &str, body: &str) {
        let path = dir.join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn journal_script(dir: &Path, lines: &[String]) {
        let body = lines.join("\n");
        script(
            dir,
            "journalctl",
            &format!("echo \"$@\" >> \"$0.args\"\ncat <<'JSON'\n{body}\nJSON"),
        );
    }

    fn arguments(dir: &Path) -> Vec<String> {
        fs::read_to_string(dir.join("journalctl.args"))
            .unwrap_or_default()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn the_journal_is_read_with_a_cursor_and_a_restart_resumes_without_duplicates() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        journal_script(
            dir,
            &[
                journal_line(
                    "c1",
                    NOW_EPOCH - 120,
                    "sshd",
                    "Failed password for root from 203.0.113.9 port 22 ssh2",
                ),
                journal_line(
                    "c2",
                    NOW_EPOCH - 110,
                    "sshd",
                    "Failed password for root from 203.0.113.9 port 22 ssh2",
                ),
            ],
        );
        let mut provider = rig.provider("journalctl", "auth.log");
        let section = provider.collect_at(now()).unwrap();
        assert_eq!(section["coverage"], "journal");
        assert_eq!(section["events"][0]["count"], 2);
        assert!(arguments(dir)[0].contains("--since=-24h"));
        assert!(arguments(dir)[0].contains("SYSLOG_FACILITY=4 SYSLOG_FACILITY=10"));

        let mut restarted = rig.provider("journalctl", "auth.log");
        let again = restarted.collect_at(now()).unwrap();
        assert!(arguments(dir)[1].contains("--after-cursor=c2"));
        assert_eq!(again["events"][0]["count"], 2);
        assert_eq!(again["events"], section["events"]);
    }

    #[test]
    fn a_journal_the_account_may_not_read_is_denied_and_falls_back_to_the_log() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(
            dir,
            "journalctl",
            "echo 'Hint: You are currently not seeing messages from other users and the system.' >&2",
        );
        let mut provider = rig.provider("journalctl", "auth.log");
        let denied = provider.collect_at(now()).unwrap();
        assert_eq!(denied["coverage"], "none");
        assert_eq!(denied["eventsStatus"], "denied");
        assert_eq!(denied["sourceStatus"]["journal"], "denied");
        write_lines(
            &dir.join("auth.log"),
            &[
                "2026-12-14T11:55:00+00:00 host sudo: alice : TTY=pts/0 ; PWD=/ ; USER=root ; COMMAND=/bin/ls",
            ],
        );
        let served = provider.collect_at(now()).unwrap();
        assert_eq!(
            (served["coverage"].as_str(), served["eventsStatus"].as_str()),
            (Some("authlog"), Some("ok"))
        );
        assert_eq!(served["sourceStatus"]["journal"], "denied");
        assert_eq!(served["events"][0]["kind"], "privilegeUse");
    }

    #[test]
    fn a_quiet_but_readable_journal_yields_to_a_log_file_with_data() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(dir, "journalctl", "exit 0");
        write_lines(
            &dir.join("auth.log"),
            &[
                "2026-12-14T11:55:00+00:00 host sshd[1]: Accepted password for alice from 192.0.2.7 port 22 ssh2",
            ],
        );
        let section = rig
            .provider("journalctl", "auth.log")
            .collect_at(now())
            .unwrap();
        assert_eq!(section["coverage"], "authlog");
        assert_eq!(section["events"][0]["kind"], "loginSuccess");
        std::fs::remove_file(dir.join("auth.log")).unwrap();
        let quiet = rig
            .provider("journalctl", "auth.log")
            .collect_at(now())
            .unwrap();
        assert_eq!(quiet["coverage"], "journal");
        assert_eq!(quiet["eventsStatus"], "ok");
    }

    #[test]
    fn a_failing_journal_after_a_good_read_is_reported_stale() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        journal_script(
            dir,
            &[journal_line(
                "c1",
                NOW_EPOCH - 60,
                "sshd",
                "Failed password for root from 203.0.113.9 port 22 ssh2",
            )],
        );
        let mut provider = rig.provider("journalctl", "auth.log");
        provider.collect_at(now()).unwrap();
        script(dir, "journalctl", "echo boom >&2; exit 1");
        let later = OffsetDateTime::from_unix_timestamp(NOW_EPOCH + 30).unwrap();
        let stale = provider.collect_at(later).unwrap();
        assert_eq!(stale["eventsStatus"], "stale");
        assert_eq!(stale["lastOkAt"], "2026-12-14T12:00:00Z");
        assert_eq!(stale["events"][0]["count"], 1);
    }

    #[test]
    fn sessions_come_from_loginctl_without_names_unless_sources_are_enabled() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(
            dir,
            "loginctl",
            &format!(
                "case \"$1\" in list-sessions) echo '3 1000 alice seat0 pts/0';; show-session) cat <<'TXT'\n{SHOW_SESSION}\nTXT\n;; esac"
            ),
        );
        let sources = |_: ()| {
            Sources::new(
                vec![],
                vec![dir.join("auth.log")],
                vec![dir.join("loginctl")],
                vec![],
            )
        };
        let mut provider = AuthEvents::with_sources(Arc::clone(&rig.policy), sources(()));
        let section = provider.collect_at(now()).unwrap();
        assert_eq!(section["sessions"]["source"], "loginctl");
        assert_eq!(section["sessions"]["total"], 1);
        assert_eq!(section["sessions"]["items"][0]["service"], "sshd");
        let text = section["sessions"].to_string();
        assert!(!text.contains("alice") && !text.contains("203.0.113.9"));

        fs::write(
            dir.join(CONFIG_FILE),
            "allow_audit_events = true\n[audit]\ninclude_sources = true\n",
        )
        .unwrap();
        rig.policy.fresh();
        let detailed = provider.collect_at(now()).unwrap();
        assert_eq!(detailed["sessions"]["items"][0]["user"], "alice");
        assert_eq!(
            detailed["sessions"]["items"][0]["remoteHost"],
            "203.0.113.9"
        );
    }
}

#[test]
fn a_crowded_report_with_sources_loses_the_oldest_buckets_and_stays_within_the_budget() {
    let config = "allow_audit_events = true\n[audit]\ninclude_sources = true\n";
    let rig = Rig::new(config);
    let stamp = |epoch: i64| {
        OffsetDateTime::from_unix_timestamp(epoch)
            .unwrap()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap()
            .replace('Z', "+00:00")
    };
    let messages = [
        "Failed password for {user} from {address} port 22 ssh2",
        "Invalid user {user} from {address} port 22",
        "Accepted password for {user} from {address} port 22 ssh2",
    ];
    let mut text = String::new();
    for bucket in 0..(WINDOW_SECS / BUCKET_SECS) {
        for member in 0..8 {
            for message in messages {
                let message = message
                    .replace("{user}", &format!("{}{member:02}", "u".repeat(32)))
                    .replace("{address}", &format!("10.{}.{member}.1", bucket % 200));
                text.push_str(&format!(
                    "{} host sshd[1]: {message}\n",
                    stamp(NOW_EPOCH - 60 - bucket * BUCKET_SECS)
                ));
            }
        }
    }
    fs::write(rig.dir.path().join("auth.log"), text).unwrap();
    let section = rig
        .provider("journalctl", "auth.log")
        .collect_at(now())
        .unwrap();
    let events = section["events"].as_array().unwrap();
    let total = (WINDOW_SECS / BUCKET_SECS) as usize * messages.len();
    assert!(!events.is_empty() && events.len() < total);
    assert_eq!(
        section["eventsDropped"].as_u64().unwrap() as usize + events.len(),
        total
    );
    assert!(
        serde_json::to_vec(&section).unwrap().len() <= crate::section_wire::SECTION_BUDGET_BYTES
    );
    let newest_start = (NOW_EPOCH - 60) - (NOW_EPOCH - 60) % BUCKET_SECS;
    let reported = events.last().unwrap()["bucketStart"].as_str().unwrap();
    assert_eq!(reported, stamp(newest_start).replace("+00:00", "Z"));
}

#[test]
fn the_section_is_a_medium_on_change_section() {
    let rig = Rig::new("");
    let provider = rig.provider("journalctl", "auth.log");
    assert_eq!(provider.name(), "authEvents");
    assert_eq!(provider.tier(), Tier::Medium);
    assert_eq!(
        provider.delivery(),
        Delivery::OnChange {
            ignore: &[],
            refresh: REFRESH
        }
    );
}

#[test]
fn marks_carry_the_inode_and_the_offset() {
    let mark = Mark {
        inode: 7,
        offset: 9,
    };
    assert_eq!(
        serde_json::to_value(mark).unwrap(),
        json!({"inode": 7, "offset": 9})
    );
}

mod eventlog;
#[cfg(unix)]
mod paging;
mod sessions;
#[cfg(unix)]
mod unifiedlog;
