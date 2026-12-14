//! The inventory of active login sessions, from `loginctl` or, without systemd, from utmp.
//!
//! A session never carries the account name or the remote host unless the caller asks for sources,
//! which is decided where the section is rendered.

use super::syslog::local_epoch;
use crate::{
    section_command::{self, Limits},
    section_wire::{SourceStatus, bounded_text},
};
use serde::Serialize;
use std::{
    ffi::OsStr,
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

/// The most sessions listed. Further sessions only raise the total.
pub(crate) const MAX_SESSIONS: usize = 64;
const BUDGET: Duration = Duration::from_secs(5);
const MAX_OUTPUT_BYTES: usize = 256 * 1024;
const MAX_UTMP_BYTES: u64 = 4 * 1024 * 1024;
const MAX_FIELD_CHARS: usize = 64;
const PROPERTIES: [&str; 9] = [
    "Id",
    "Name",
    "Type",
    "Class",
    "Remote",
    "RemoteHost",
    "Service",
    "State",
    "Timestamp",
];

const UTMP_RECORD: usize = 384;
const UTMP_USER_PROCESS: i16 = 7;
const UTMP_LINE: std::ops::Range<usize> = 8..40;
const UTMP_USER: std::ops::Range<usize> = 44..76;
const UTMP_HOST: std::ops::Range<usize> = 76..332;
const UTMP_SECONDS: std::ops::Range<usize> = 340..344;

/// Where the session list came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SessionSource {
    Loginctl,
    Utmp,
}

/// One login session.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Session {
    pub id: String,
    pub kind: Option<String>,
    pub class: Option<String>,
    pub remote: bool,
    pub service: Option<String>,
    pub state: Option<String>,
    pub started_at: Option<i64>,
    pub user: Option<String>,
    pub remote_host: Option<String>,
}

/// The sessions of one read.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Inventory {
    pub source: SessionSource,
    pub total: usize,
    pub sessions: Vec<Session>,
}

fn clean(value: &str) -> Option<String> {
    let cleaned = bounded_text(value, MAX_FIELD_CHARS);
    (!cleaned.is_empty()).then_some(cleaned)
}

/// The session ids of `loginctl list-sessions --no-legend`.
pub(crate) fn parse_list(output: &str) -> Vec<String> {
    output
        .lines()
        .filter_map(|line| line.split_whitespace().next())
        .filter(|id| id.chars().all(|c| c.is_ascii_alphanumeric()))
        .map(str::to_owned)
        .collect()
}

fn started_at(value: &str) -> Option<i64> {
    let mut tokens = value.split_whitespace();
    let date = tokens.find(|token| token.matches('-').count() == 2)?;
    let clock = tokens.next()?;
    let mut date_parts = date.split('-');
    let mut clock_parts = clock.split(':');
    local_epoch(
        date_parts.next()?.parse().ok()?,
        date_parts.next()?.parse().ok()?,
        date_parts.next()?.parse().ok()?,
        clock_parts.next()?.parse().ok()?,
        clock_parts.next()?.parse().ok()?,
        clock_parts.next()?.parse().ok()?,
    )
}

/// Parses the blocks of `loginctl show-session` output, which are separated by blank lines.
pub(crate) fn parse_show(output: &str) -> Vec<Session> {
    output
        .split("\n\n")
        .filter_map(|block| {
            let mut session = Session::default();
            for line in block.lines() {
                let Some((key, value)) = line.split_once('=') else {
                    continue;
                };
                match key {
                    "Id" => session.id = bounded_text(value, MAX_FIELD_CHARS),
                    "Name" => session.user = clean(value),
                    "Type" => session.kind = clean(value),
                    "Class" => session.class = clean(value),
                    "Remote" => session.remote = value.trim() == "yes",
                    "RemoteHost" => session.remote_host = clean(value),
                    "Service" => session.service = clean(value),
                    "State" => session.state = clean(value),
                    "Timestamp" => session.started_at = started_at(value),
                    _ => {}
                }
            }
            (!session.id.is_empty()).then_some(session)
        })
        .collect()
}

fn text_field(record: &[u8], range: std::ops::Range<usize>) -> String {
    let field = &record[range];
    let end = field
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(field.len());
    String::from_utf8_lossy(&field[..end]).into_owned()
}

/// Parses a binary utmp file (glibc and musl layout, 384 byte records) into its user sessions.
pub(crate) fn parse_utmp(bytes: &[u8]) -> Vec<Session> {
    (0..bytes.len() / UTMP_RECORD)
        .map(|index| &bytes[index * UTMP_RECORD..(index + 1) * UTMP_RECORD])
        .filter(|record| i16::from_ne_bytes([record[0], record[1]]) == UTMP_USER_PROCESS)
        .filter_map(|record| {
            let host = text_field(record, UTMP_HOST);
            let seconds = <[u8; 4]>::try_from(&record[UTMP_SECONDS]).ok()?;
            Some(Session {
                id: clean(&text_field(record, UTMP_LINE))?,
                kind: Some("tty".into()),
                remote: !host.is_empty(),
                state: Some("active".into()),
                started_at: Some(i64::from(i32::from_ne_bytes(seconds))),
                user: clean(&text_field(record, UTMP_USER)),
                remote_host: clean(&host),
                ..Session::default()
            })
        })
        .collect()
}

/// Reads sessions from the first available source.
pub(crate) struct Sessions {
    loginctl: Vec<PathBuf>,
    utmp: Vec<PathBuf>,
}

impl Sessions {
    /// A reader over the given `loginctl` and utmp locations.
    pub(crate) fn new(loginctl: Vec<PathBuf>, utmp: Vec<PathBuf>) -> Self {
        Self { loginctl, utmp }
    }

    /// Lists the sessions, or says why it could not.
    pub(crate) fn read(&self) -> Result<Inventory, SourceStatus> {
        match self.loginctl.iter().find(|path| path.is_file()) {
            Some(tool) => self.list_with_loginctl(tool),
            None => self.list_with_utmp(),
        }
    }

    fn list_with_loginctl(&self, tool: &Path) -> Result<Inventory, SourceStatus> {
        let limits = || Limits::new(BUDGET, MAX_OUTPUT_BYTES);
        let listed = section_command::run(
            tool.as_os_str(),
            ["list-sessions", "--no-legend", "--no-pager"].map(OsStr::new),
            limits(),
        )
        .map_err(|_| SourceStatus::Unknown)?;
        if !listed.succeeded() {
            return Err(SourceStatus::Unknown);
        }
        let ids = parse_list(&String::from_utf8_lossy(&listed.stdout));
        let total = ids.len();
        if ids.is_empty() {
            return Ok(Inventory {
                source: SessionSource::Loginctl,
                total,
                sessions: Vec::new(),
            });
        }
        let mut args: Vec<String> = vec!["show-session".into(), "--no-pager".into()];
        args.extend(PROPERTIES.iter().map(|name| format!("--property={name}")));
        args.extend(ids.into_iter().take(MAX_SESSIONS));
        let shown = section_command::run(
            tool.as_os_str(),
            args.iter().map(|arg| OsStr::new(arg.as_str())),
            limits(),
        )
        .map_err(|_| SourceStatus::Unknown)?;
        if !shown.succeeded() {
            return Err(SourceStatus::Unknown);
        }
        Ok(Inventory {
            source: SessionSource::Loginctl,
            total,
            sessions: parse_show(&String::from_utf8_lossy(&shown.stdout)),
        })
    }

    fn list_with_utmp(&self) -> Result<Inventory, SourceStatus> {
        let path = self
            .utmp
            .iter()
            .find(|path| path.is_file())
            .ok_or(SourceStatus::Unsupported)?;
        let mut bytes = Vec::new();
        fs::File::open(path)
            .and_then(|file| file.take(MAX_UTMP_BYTES).read_to_end(&mut bytes))
            .map_err(|error| match error.kind() {
                std::io::ErrorKind::PermissionDenied => SourceStatus::Denied,
                _ => SourceStatus::Unknown,
            })?;
        let mut sessions = parse_utmp(&bytes);
        let total = sessions.len();
        sessions.truncate(MAX_SESSIONS);
        Ok(Inventory {
            source: SessionSource::Utmp,
            total,
            sessions,
        })
    }
}
