use super::*;
use crate::auth_events::{
    classify::{Classified, Kind, Service},
    eventlog::{
        events::{Initiated, count_worthy},
        xml::{Record, parse_records},
    },
};

const USER_SID: &str = "S-1-5-21-1-2-3-1001";

fn stamp(epoch: i64) -> String {
    OffsetDateTime::from_unix_timestamp(epoch)
        .unwrap()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap()
        .replace("+00:00", "Z")
}

fn event(id: u32, record: u64, epoch: i64, data: &[(&str, &str)]) -> String {
    let fields: String = data
        .iter()
        .map(|(name, value)| format!("<Data Name='{name}'>{value}</Data>"))
        .collect();
    format!(
        "<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System>\
         <Provider Name='Microsoft-Windows-Security-Auditing' Guid='{{54849625-5478-4994-a5ba-3e3b0328c30d}}'/>\
         <EventID>{id}</EventID><Version>0</Version><Level>0</Level><Task>12544</Task>\
         <TimeCreated SystemTime='{}'/><EventRecordID>{record}</EventRecordID>\
         <Channel>Security</Channel><Computer>Windows</Computer><Security/></System>\
         <EventData>{fields}</EventData></Event>",
        stamp(epoch)
    )
}

fn logon(record: u64, epoch: i64, logon_type: &str, user: &str) -> String {
    event(
        4624,
        record,
        epoch,
        &[
            ("TargetUserSid", USER_SID),
            ("TargetUserName", user),
            ("TargetLogonId", &format!("0x{record:x}")),
            ("LogonType", logon_type),
            ("LogonProcessName", "User32"),
            ("IpAddress", "-"),
        ],
    )
}

fn failure(record: u64, epoch: i64, logon_type: &str, sub_status: &str, address: &str) -> String {
    event(
        4625,
        record,
        epoch,
        &[
            ("TargetUserSid", "S-1-0-0"),
            ("TargetUserName", "mallory"),
            ("LogonType", logon_type),
            ("LogonProcessName", "NtLmSsp"),
            ("Status", "0xc000006d"),
            ("SubStatus", sub_status),
            ("IpAddress", address),
        ],
    )
}

fn classified(xml: &str) -> Vec<Classified> {
    count_worthy(&parse_records(xml), &mut Initiated::default())
        .into_iter()
        .map(|counted| counted.event)
        .collect()
}

#[test]
fn events_parse_with_their_ids_times_and_fields() {
    let xml = format!(
        "{}{}",
        logon(1592521, NOW_EPOCH - 30, "10", "a&amp;b"),
        failure(1592522, NOW_EPOCH - 20, "3", "0xc0000064", "203.0.113.9")
    );
    let records = parse_records(&xml);
    assert_eq!(records.len(), 2);
    assert_eq!(
        records[0],
        Record {
            event_id: 4624,
            record_id: 1592521,
            at: NOW_EPOCH - 30,
            logon_type: Some(10),
            logon_process: Some("User32".to_owned()),
            user: Some("a&b".to_owned()),
            sid: Some(USER_SID.to_owned()),
            logon_id: Some("0x184cc9".to_owned()),
            address: None,
            sub_status: None,
        }
    );
    assert_eq!(records[1].sub_status.as_deref(), Some("0xc0000064"));
    assert_eq!(records[1].address, Some("203.0.113.9".parse().unwrap()));
}

#[test]
fn a_cut_off_or_oversized_event_is_dropped_and_the_rest_is_read() {
    let good = logon(10, NOW_EPOCH, "2", "alice");
    let cut = &logon(11, NOW_EPOCH, "2", "bob")[..200];
    let huge = logon(12, NOW_EPOCH, "2", &"x".repeat(20_000));
    let records = parse_records(&format!("{good}{huge}{good}{cut}"));
    assert_eq!(records.len(), 2);
    assert!(records.iter().all(|record| record.record_id == 10));
    assert!(parse_records("not xml at all").is_empty());
}

#[test]
fn the_logon_type_decides_the_service() {
    let table = [
        ("2", Some(Service::Console)),
        ("7", Some(Service::Console)),
        ("11", Some(Service::Console)),
        ("10", Some(Service::Rdp)),
        ("3", Some(Service::Network)),
        ("4", Some(Service::System)),
        ("5", Some(Service::System)),
        ("0", None),
        ("9", None),
    ];
    for (logon_type, expected) in table {
        let events = classified(&logon(1, NOW_EPOCH, logon_type, "alice"));
        assert_eq!(
            events.first().map(|event| event.service),
            expected,
            "{logon_type}"
        );
    }
    let ssh = event(
        4624,
        2,
        NOW_EPOCH,
        &[
            ("TargetUserSid", USER_SID),
            ("TargetUserName", "alice"),
            ("LogonType", "3"),
            ("LogonProcessName", "sshd"),
        ],
    );
    assert_eq!(classified(&ssh)[0].service, Service::Sshd);
}

#[test]
fn failures_split_into_invalid_users_and_wrong_credentials() {
    let events = classified(&format!(
        "{}{}",
        failure(1, NOW_EPOCH, "3", "0xc0000064", "198.51.100.4"),
        failure(2, NOW_EPOCH, "10", "0xC000006A", "-")
    ));
    assert_eq!(
        events
            .iter()
            .map(|event| (event.kind, event.service))
            .collect::<Vec<_>>(),
        [
            (Kind::InvalidUser, Service::Network),
            (Kind::LoginFailure, Service::Rdp)
        ]
    );
    assert_eq!(events[0].address, Some("198.51.100.4".parse().unwrap()));
    assert_eq!(events[1].address, None);
}

#[test]
fn logons_of_the_system_and_of_machine_accounts_are_not_counted() {
    let noise = [
        ("S-1-5-18", "WINDOWS$"),
        ("S-1-5-19", "LOCAL SERVICE"),
        ("S-1-5-20", "NETWORK SERVICE"),
        ("S-1-5-90-0-1", "DWM-1"),
        ("S-1-5-96-0-0", "UMFD-0"),
        (USER_SID, "SERVER$"),
    ];
    for (sid, name) in noise {
        let xml = event(
            4624,
            1,
            NOW_EPOCH,
            &[
                ("TargetUserSid", sid),
                ("TargetUserName", name),
                ("LogonType", "5"),
            ],
        );
        assert!(classified(&xml).is_empty(), "{name}");
    }
}

#[test]
fn virtual_service_accounts_are_noise_but_failed_batch_logons_are_not() {
    let virtual_account = event(
        4624,
        1,
        NOW_EPOCH,
        &[
            ("TargetUserSid", "S-1-5-111-3847866527-469524349-8248"),
            ("TargetUserName", "sshd_8248"),
            ("LogonType", "5"),
        ],
    );
    let task_account = event(
        4624,
        2,
        NOW_EPOCH,
        &[
            ("TargetUserSid", USER_SID),
            ("TargetUserName", "deploy"),
            ("LogonType", "4"),
        ],
    );
    let failed_batch = event(
        4625,
        3,
        NOW_EPOCH,
        &[
            ("TargetUserSid", "S-1-0-0"),
            ("TargetUserName", "deploy"),
            ("LogonType", "4"),
            ("SubStatus", "0x0"),
        ],
    );
    let events = classified(&format!("{virtual_account}{task_account}{failed_batch}"));
    assert_eq!(
        events
            .iter()
            .map(|event| (event.kind, event.service))
            .collect::<Vec<_>>(),
        [
            (Kind::LoginSuccess, Service::System),
            (Kind::LoginFailure, Service::System)
        ]
    );
}

#[test]
fn a_logoff_announced_by_the_user_is_counted_once() {
    let started = event(
        4647,
        1,
        NOW_EPOCH,
        &[
            ("TargetUserSid", USER_SID),
            ("TargetUserName", "alice"),
            ("TargetLogonId", "0xabc"),
        ],
    );
    let ended = event(
        4634,
        2,
        NOW_EPOCH,
        &[
            ("TargetUserSid", USER_SID),
            ("TargetUserName", "alice"),
            ("TargetLogonId", "0xabc"),
            ("LogonType", "2"),
        ],
    );
    let other = event(
        4634,
        3,
        NOW_EPOCH,
        &[
            ("TargetUserSid", USER_SID),
            ("TargetUserName", "alice"),
            ("TargetLogonId", "0xdef"),
            ("LogonType", "3"),
        ],
    );
    let events = classified(&format!("{started}{ended}{other}"));
    assert_eq!(
        events
            .iter()
            .map(|event| (event.kind, event.service))
            .collect::<Vec<_>>(),
        [
            (Kind::Logoff, Service::Console),
            (Kind::Logoff, Service::Network)
        ]
    );
}

#[test]
fn clearing_the_log_is_an_event_of_its_own() {
    let cleared = "<Event><System><EventID>1102</EventID><TimeCreated SystemTime='2026-12-14T02:00:00.1234567Z'/>\
        <EventRecordID>77</EventRecordID></System><UserData><LogFileCleared><SubjectUserName>admin</SubjectUserName>\
        </LogFileCleared></UserData></Event>";
    let events = classified(cleared);
    assert_eq!(
        events,
        [Classified {
            kind: Kind::LogCleared,
            service: Service::Other,
            user: None,
            address: None
        }]
    );
}

#[cfg(unix)]
mod scripted {
    use super::*;
    use crate::auth_events::{
        eventlog::EventLog,
        sessions::{Inventory, Lister},
    };
    use std::os::unix::fs::PermissionsExt;

    struct NoSessions;

    impl Lister for NoSessions {
        fn list(&self) -> Result<Inventory, SourceStatus> {
            Err(SourceStatus::Unsupported)
        }
    }

    const INFO: &str = "creationTime: 2025-02-20T22:10:03.4894659Z\nfileSize: 20975616\nattributes: 2080\nnumberOfLogRecords: ";

    fn script(dir: &Path) {
        let path = dir.join("wevtutil");
        let body = "#!/bin/sh\n\
            case \"$1\" in\n\
            gli) cat \"$0.info\"; exit 0;;\n\
            qe)\n\
              echo \"$@\" >> \"$0.args\"\n\
              n=$(cat \"$0.calls\" 2>/dev/null || echo 0); n=$((n+1)); echo $n > \"$0.calls\"\n\
              if [ -f \"$0.deny\" ]; then echo 'Access is denied.' >&2; exit 5; fi\n\
              cat \"$0.out.$n\" 2>/dev/null; exit 0;;\n\
            esac\n";
        fs::write(&path, body).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn answer(dir: &Path, call: usize, events: &[String]) {
        fs::write(dir.join(format!("wevtutil.out.{call}")), events.concat()).unwrap();
    }

    fn log_info(dir: &Path, records: u64, oldest: u64) {
        fs::write(
            dir.join("wevtutil.info"),
            format!("{INFO}{records}\noldestRecordNumber: {oldest}\n"),
        )
        .unwrap();
    }

    fn arguments(dir: &Path) -> Vec<String> {
        fs::read_to_string(dir.join("wevtutil.args"))
            .unwrap_or_default()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    fn provider(rig: &Rig) -> AuthEvents {
        AuthEvents::with_sources(
            Arc::clone(&rig.policy),
            EventLog::new(vec![rig.dir.path().join("wevtutil")], NoSessions),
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
    fn the_first_read_takes_the_newest_events_of_the_last_day_and_a_restart_resumes_after_the_bookmark()
     {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(dir);
        log_info(dir, 100, 1);
        let history = [
            failure(40, NOW_EPOCH - 400, "3", "0xc000006a", "203.0.113.9"),
            failure(41, NOW_EPOCH - 390, "3", "0xc000006a", "203.0.113.9"),
            logon(42, NOW_EPOCH - 380, "2", "alice"),
        ];
        answer(dir, 1, &history[..2]);
        answer(dir, 2, &history[2..]);
        let section = provider(&rig).collect_at(now()).unwrap();
        assert_eq!(section["coverage"], "eventlog");
        assert_eq!(section["eventsStatus"], "ok");
        assert_eq!(section["sourceStatus"]["eventlog"], "ok");
        assert_eq!(total(&section, "loginFailure", "network"), 2);
        assert_eq!(total(&section, "loginSuccess", "console"), 1);
        assert!(arguments(dir)[0].contains("timediff(@SystemTime) <= 86400000"));
        assert!(arguments(dir)[0].contains("EventID=4625 or EventID=1102"));
        assert!(arguments(dir)[0].contains("/rd:true"));
        assert!(arguments(dir)[1].contains("EventID=4624 or EventID=4634 or EventID=4647"));

        log_info(dir, 100, 1);
        answer(dir, 3, &history);
        let again = provider(&rig).collect_at(now()).unwrap();
        assert!(arguments(dir)[2].contains("EventRecordID>100"));
        assert!(arguments(dir)[2].contains("/rd:false"));
        assert_eq!(again["events"], section["events"]);
    }

    #[test]
    fn events_after_the_bookmark_are_added_and_replayed_ones_are_not() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(dir);
        log_info(dir, 50, 1);
        answer(
            dir,
            1,
            &[failure(30, NOW_EPOCH - 600, "10", "0xc000006a", "-")],
        );
        let mut first = provider(&rig);
        first.collect_at(now()).unwrap();
        log_info(dir, 52, 1);
        answer(
            dir,
            3,
            &[
                failure(30, NOW_EPOCH - 600, "10", "0xc000006a", "-"),
                failure(51, NOW_EPOCH - 100, "10", "0xc000006a", "-"),
                failure(52, NOW_EPOCH - 90, "10", "0xc000006a", "-"),
            ],
        );
        let section = first.collect_at(now()).unwrap();
        assert_eq!(total(&section, "loginFailure", "rdp"), 3);
        let stored: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("auth-events.json")).unwrap())
                .unwrap();
        assert_eq!(stored["eventlog_bookmark"], 52);
    }

    #[test]
    fn a_log_that_was_recreated_is_read_from_the_start_again() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(dir);
        log_info(dir, 1000, 1);
        answer(
            dir,
            1,
            &[failure(900, NOW_EPOCH - 600, "3", "0xc000006a", "-")],
        );
        let mut provider = provider(&rig);
        provider.collect_at(now()).unwrap();
        log_info(dir, 3, 1);
        answer(
            dir,
            3,
            &[
                event(1102, 1, NOW_EPOCH - 60, &[]),
                failure(2, NOW_EPOCH - 50, "3", "0xc000006a", "-"),
            ],
        );
        let section = provider.collect_at(now()).unwrap();
        assert!(arguments(dir)[2].contains("timediff"));
        assert_eq!(total(&section, "logCleared", "other"), 1);
        assert_eq!(total(&section, "loginFailure", "network"), 2);
    }

    #[test]
    fn a_clearing_of_the_log_that_keeps_the_numbering_is_counted_and_reading_goes_on() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(dir);
        log_info(dir, 10, 91);
        answer(
            dir,
            1,
            &[failure(100, NOW_EPOCH - 600, "3", "0xc000006a", "-")],
        );
        let mut provider = provider(&rig);
        provider.collect_at(now()).unwrap();
        log_info(dir, 2, 101);
        answer(
            dir,
            3,
            &[
                event(1102, 101, NOW_EPOCH - 60, &[]),
                failure(102, NOW_EPOCH - 50, "3", "0xc000006a", "-"),
            ],
        );
        let section = provider.collect_at(now()).unwrap();
        assert!(arguments(dir)[2].contains("EventRecordID>100"));
        assert_eq!(total(&section, "logCleared", "other"), 1);
        assert_eq!(total(&section, "loginFailure", "network"), 2);
    }

    #[test]
    fn a_full_page_is_followed_by_the_next_one() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(dir);
        log_info(dir, 1, 1);
        answer(
            dir,
            1,
            &[failure(1, NOW_EPOCH - 3000, "3", "0xc000006a", "-")],
        );
        let mut provider = provider(&rig);
        provider.collect_at(now()).unwrap();
        let page: Vec<String> = (2..=501)
            .map(|record| failure(record, NOW_EPOCH - 2000, "3", "0xc000006a", "-"))
            .collect();
        answer(dir, 3, &page);
        answer(
            dir,
            4,
            &[failure(502, NOW_EPOCH - 100, "3", "0xc000006a", "-")],
        );
        log_info(dir, 502, 1);
        let section = provider.collect_at(now()).unwrap();
        let calls = arguments(dir);
        assert_eq!(calls.len(), 4);
        assert!(calls[3].contains("EventRecordID>501"));
        assert_eq!(total(&section, "loginFailure", "network"), 502);
    }

    #[test]
    fn without_rights_the_log_is_denied_and_nothing_is_reported_as_read() {
        let rig = Rig::new(ENABLED);
        let dir = rig.dir.path();
        script(dir);
        log_info(dir, 10, 1);
        fs::write(dir.join("wevtutil.deny"), "").unwrap();
        let section = provider(&rig).collect_at(now()).unwrap();
        assert_eq!(section["coverage"], "none");
        assert_eq!(section["eventsStatus"], "denied");
        assert_eq!(section["sourceStatus"]["eventlog"], "denied");
        assert_eq!(section["events"], json!([]));
        assert_eq!(section["sessions"]["status"], "unsupported");
    }

    #[test]
    fn a_missing_tool_is_unsupported() {
        let rig = Rig::new(ENABLED);
        let section = provider(&rig).collect_at(now()).unwrap();
        assert_eq!(section["eventsStatus"], "unsupported");
        assert_eq!(section["coverage"], "none");
    }

    #[test]
    fn names_and_addresses_appear_only_with_the_audit_include_sources_option() {
        let history = [failure(
            5,
            NOW_EPOCH - 100,
            "3",
            "0xc0000064",
            "203.0.113.9",
        )];
        let plain = Rig::new(ENABLED);
        script(plain.dir.path());
        log_info(plain.dir.path(), 5, 1);
        answer(plain.dir.path(), 1, &history);
        let section = provider(&plain).collect_at(now()).unwrap();
        let text = section.to_string();
        assert!(!text.contains("mallory") && !text.contains("203.0.113.9"));
        assert_eq!(section["includeSources"], false);

        let open = Rig::new("allow_audit_events = true\n[audit]\ninclude_sources = true\n");
        script(open.dir.path());
        log_info(open.dir.path(), 5, 1);
        answer(open.dir.path(), 1, &history);
        let with = provider(&open).collect_at(now()).unwrap();
        assert_eq!(with["events"][0]["users"][0]["name"], "mallory");
        assert_eq!(with["events"][0]["addresses"][0]["name"], "203.0.113.9");
    }
}
