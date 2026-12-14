use super::*;
use crate::auth_events::sessions::wts::{
    Facts, inventory, kind_name, state_name, unix_from_filetime,
};

#[cfg(unix)]
mod who {
    use super::*;
    use crate::auth_events::sessions::{
        Lister,
        who::{Who, parse_who},
    };
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn who_lines_become_console_and_terminal_sessions() {
        let now = OffsetDateTime::from_unix_timestamp(local_epoch(2026, 12, 14, 12, 0, 0).unwrap())
            .unwrap();
        let sessions = parse_who(
            "boss             console      Dec  9 22:30 \nalice            ttys001      Dec 14 01:18 (203.0.113.9)\n\nbroken\n",
            now,
        );
        assert_eq!(sessions.len(), 2);
        assert_eq!(
            (
                sessions[0].id.as_str(),
                sessions[0].kind.as_deref(),
                sessions[0].remote,
                sessions[0].user.as_deref()
            ),
            ("console", Some("console"), false, Some("boss"))
        );
        assert_eq!(sessions[0].started_at, local_epoch(2026, 12, 9, 22, 30, 0));
        assert_eq!(
            (
                sessions[1].kind.as_deref(),
                sessions[1].remote,
                sessions[1].remote_host.as_deref()
            ),
            (Some("tty"), true, Some("203.0.113.9"))
        );
    }

    #[test]
    fn a_who_time_after_now_belongs_to_the_previous_year() {
        let now =
            OffsetDateTime::from_unix_timestamp(local_epoch(2026, 1, 2, 9, 0, 0).unwrap()).unwrap();
        let sessions = parse_who("boss console Dec 30 08:00\n", now);
        assert_eq!(sessions[0].started_at, local_epoch(2025, 12, 30, 8, 0, 0));
    }

    #[test]
    fn the_who_command_is_read_and_a_missing_one_is_unsupported() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("who");
        fs::write(&path, "#!/bin/sh\necho 'boss console Dec  9 22:30'\necho 'alice ttys001 Dec 14 01:18 (203.0.113.9)'\n").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        let found = Who::new(vec![path]).list().unwrap();
        assert_eq!(
            (found.source, found.total, found.sessions.len()),
            (SessionSource::Who, 2, 2)
        );
        let missing = Who::new(vec![dir.path().join("nope")]).list();
        assert_eq!(missing.unwrap_err(), SourceStatus::Unsupported);
    }
}

#[test]
fn windows_sessions_without_a_user_are_not_logins() {
    let facts = |id: u32, user: &str, protocol: u16, state: i32| Facts {
        id,
        station: if protocol == 2 {
            "rdp-tcp#0"
        } else {
            "Console"
        }
        .to_owned(),
        user: user.to_owned(),
        client: if protocol == 2 { "LAPTOP" } else { "" }.to_owned(),
        state,
        protocol,
        logon_ticks: 133_800_000_000_000_000,
    };
    let found = inventory(vec![
        facts(0, "", 0, 4),
        facts(1, "alice", 0, 0),
        facts(2, "bob", 2, 4),
        facts(65536, "", 0, 6),
    ]);
    assert_eq!(found.source, SessionSource::Wts);
    assert_eq!(found.total, 2);
    assert_eq!(found.sessions[0].kind.as_deref(), Some("console"));
    assert_eq!(found.sessions[0].state.as_deref(), Some("active"));
    assert!(!found.sessions[0].remote);
    assert_eq!(found.sessions[1].kind.as_deref(), Some("rdp"));
    assert_eq!(found.sessions[1].state.as_deref(), Some("disconnected"));
    assert_eq!(found.sessions[1].remote_host.as_deref(), Some("LAPTOP"));
    assert!(found.sessions[1].started_at.is_some());
}

#[test]
fn session_vocabulary_and_filetimes_convert() {
    assert_eq!(
        (state_name(0), state_name(4), state_name(99)),
        ("active", "disconnected", "unknown")
    );
    assert_eq!(
        (kind_name(0), kind_name(2), kind_name(1)),
        ("console", "rdp", "other")
    );
    assert_eq!(unix_from_filetime(0), None);
    assert_eq!(unix_from_filetime(116_444_736_000_000_000), Some(0));
}
