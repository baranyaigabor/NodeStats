use super::*;
use std::os::unix::fs::PermissionsExt;

const FAILURE: &str = "Failed password for root from 203.0.113.9 port 22 ssh2";

fn entry_line(number: usize) -> String {
    let at = NOW_EPOCH - 10 - i64::try_from(number).unwrap();
    journal_line(&format!("c{number}"), at, "sshd", FAILURE)
}

/// Writes a `journalctl` stand-in that prints every entry after the cursor it is given, the way
/// the real tool does, and counts its runs in `journalctl.args`.
fn paged_journal(dir: &Path, total: usize) {
    let mut arms = String::new();
    for after in (1..=total).rev() {
        let rest: Vec<String> = (after + 1..=total).map(entry_line).collect();
        arms.push_str(&format!(
            "*\"--after-cursor=c{after} \"*) cat <<'JSON'\n{}\nJSON\n;;\n",
            rest.join("\n")
        ));
    }
    let everything: Vec<String> = (1..=total).map(entry_line).collect();
    let body = format!(
        "echo \"$@ \" >> \"$0.args\"\ncase \"$* \" in\n{arms}*) cat <<'JSON'\n{}\nJSON\n;;\nesac",
        everything.join("\n")
    );
    let path = dir.join("journalctl");
    fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
}

fn runs(dir: &Path) -> usize {
    fs::read_to_string(dir.join("journalctl.args"))
        .unwrap_or_default()
        .lines()
        .count()
}

fn paged_provider(rig: &Rig, page_bytes: usize) -> AuthEvents {
    let missing = rig.dir.path().join("missing");
    AuthEvents::with_sources(
        Arc::clone(&rig.policy),
        Sources::new(
            vec![rig.dir.path().join("journalctl")],
            vec![missing.clone()],
            vec![missing.clone()],
            vec![missing],
        )
        .with_journal_page_limit(page_bytes),
    )
}

fn page_of(entries: usize) -> usize {
    entry_line(1).len() * entries + entry_line(1).len() / 2
}

fn counted(section: &serde_json::Value) -> u64 {
    section["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|bucket| bucket["count"].as_u64().unwrap())
        .sum()
}

#[test]
fn a_first_read_larger_than_one_page_is_counted_page_by_page_within_one_pass() {
    let rig = Rig::new(ENABLED);
    paged_journal(rig.dir.path(), 5);
    let mut provider = paged_provider(&rig, page_of(2));
    let section = provider.collect_at(now()).unwrap();
    assert_eq!(section["coverage"], "journal");
    assert_eq!(section["eventsStatus"], "ok");
    assert_eq!(section["sourceStatus"]["journal"], "ok");
    assert_eq!(counted(&section), 5);
    assert_eq!(runs(rig.dir.path()), 3);
}

#[test]
fn a_cut_page_ends_at_the_last_complete_entry_and_the_next_one_continues_there() {
    let rig = Rig::new(ENABLED);
    paged_journal(rig.dir.path(), 5);
    provider_pass(&rig, page_of(2));
    let arguments = fs::read_to_string(rig.dir.path().join("journalctl.args")).unwrap();
    let lines: Vec<&str> = arguments.lines().collect();
    assert!(lines[0].contains("--since=-24h"));
    assert!(lines[1].contains("--after-cursor=c2 "));
    assert!(lines[2].contains("--after-cursor=c4 "));
}

fn provider_pass(rig: &Rig, page_bytes: usize) {
    paged_provider(rig, page_bytes).collect_at(now()).unwrap();
}

#[test]
fn a_journal_larger_than_the_pages_of_one_pass_is_finished_by_the_next_passes() {
    let rig = Rig::new(ENABLED);
    paged_journal(rig.dir.path(), 12);
    let mut provider = paged_provider(&rig, page_of(2));
    let first = provider.collect_at(now()).unwrap();
    assert_eq!(first["eventsStatus"], "ok");
    assert_eq!(counted(&first), 8);
    assert_eq!(runs(rig.dir.path()), 4);
    let second = provider.collect_at(now()).unwrap();
    assert_eq!(second["eventsStatus"], "ok");
    assert_eq!(counted(&second), 12);
    assert_eq!(runs(rig.dir.path()), 6);
    let third = provider.collect_at(now()).unwrap();
    assert_eq!(counted(&third), 12);
    assert_eq!(runs(rig.dir.path()), 7);
}

#[test]
fn a_restart_between_passes_resumes_from_the_saved_cursor_without_counting_twice() {
    let rig = Rig::new(ENABLED);
    paged_journal(rig.dir.path(), 12);
    provider_pass(&rig, page_of(2));
    let restarted = paged_provider(&rig, page_of(2)).collect_at(now()).unwrap();
    assert_eq!(counted(&restarted), 12);
    let arguments = fs::read_to_string(rig.dir.path().join("journalctl.args")).unwrap();
    assert!(
        arguments
            .lines()
            .nth(4)
            .unwrap()
            .contains("--after-cursor=c8 ")
    );
}

#[test]
fn a_single_entry_larger_than_a_page_is_unknown_and_never_loops() {
    let rig = Rig::new(ENABLED);
    paged_journal(rig.dir.path(), 3);
    let mut provider = paged_provider(&rig, entry_line(1).len() / 2);
    let section = provider.collect_at(now()).unwrap();
    assert_eq!(section["eventsStatus"], "unknown");
    assert_eq!(section["coverage"], "none");
    assert_eq!(section["sourceStatus"]["journal"], "unknown");
    assert_eq!(runs(rig.dir.path()), 1);
}

#[test]
fn a_later_page_that_fails_keeps_what_the_earlier_pages_counted() {
    let rig = Rig::new(ENABLED);
    let dir = rig.dir.path();
    let first: Vec<String> = (1..=3).map(entry_line).collect();
    let body = format!(
        "case \"$* \" in *\"--after-cursor=\"*) echo boom >&2; exit 1;; esac\ncat <<'JSON'\n{}\nJSON",
        first.join("\n")
    );
    let path = dir.join("journalctl");
    fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    let section = paged_provider(&rig, page_of(2)).collect_at(now()).unwrap();
    assert_eq!(section["eventsStatus"], "ok");
    assert_eq!(counted(&section), 2);
}
