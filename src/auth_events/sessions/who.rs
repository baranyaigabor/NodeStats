//! Sessions on macOS, from the `who` command, which reads the utmpx database.

use super::{Inventory, Lister, MAX_SESSIONS, Session, SessionSource, clean};
use crate::{
    auth_events::clock::local_epoch,
    section_command::{self, Limits},
    section_wire::SourceStatus,
};
use std::{path::PathBuf, time::Duration};
use time::OffsetDateTime;

const BUDGET: Duration = Duration::from_secs(5);
const MAX_OUTPUT_BYTES: usize = 256 * 1024;
const FUTURE_SLACK_SECS: i64 = 24 * 60 * 60;
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
const CONSOLE: &str = "console";

fn started_at(words: &[&str], now: OffsetDateTime) -> Option<i64> {
    let [month, day, clock] = words else {
        return None;
    };
    let month = u8::try_from(MONTHS.iter().position(|name| name == month)? + 1).ok()?;
    let (hour, minute) = clock.split_once(':')?;
    let at = |year: i32| {
        local_epoch(
            year,
            month,
            day.parse().ok()?,
            hour.parse().ok()?,
            minute.parse().ok()?,
            0,
        )
    };
    let this_year = at(now.year())?;
    if this_year > now.unix_timestamp() + FUTURE_SLACK_SECS {
        at(now.year() - 1)
    } else {
        Some(this_year)
    }
}

/// Parses the lines of `who`: user, terminal, the month, day and time of the login and, for a
/// remote login, the host in parentheses. The year is not printed, so a time in the future means
/// last year.
pub(crate) fn parse_who(output: &str, now: OffsetDateTime) -> Vec<Session> {
    output
        .lines()
        .filter_map(|line| {
            let words: Vec<&str> = line.split_whitespace().collect();
            let [user, tty, stamp @ ..] = words.as_slice() else {
                return None;
            };
            let (stamp, host) = match stamp {
                [month, day, clock] => ([*month, *day, *clock], None),
                [month, day, clock, host] => ([*month, *day, *clock], Some(*host)),
                _ => return None,
            };
            let host = host.map(|host| host.trim_matches(['(', ')']));
            let kind = if *tty == CONSOLE { CONSOLE } else { "tty" };
            Some(Session {
                id: clean(tty)?,
                kind: Some(kind.to_owned()),
                class: Some("user".to_owned()),
                remote: host.is_some_and(|host| !host.is_empty()),
                started_at: started_at(&stamp, now),
                user: clean(user),
                remote_host: host.and_then(clean),
                ..Session::default()
            })
        })
        .collect()
}

/// A reader over the `who` command.
pub(crate) struct Who {
    tool: Vec<PathBuf>,
}

impl Who {
    /// The standard location of `who`.
    #[cfg(target_os = "macos")]
    pub(crate) fn system() -> Self {
        Self::new(vec![PathBuf::from("/usr/bin/who")])
    }

    /// A reader over the given locations of `who`.
    pub(crate) fn new(tool: Vec<PathBuf>) -> Self {
        Self { tool }
    }
}

impl Lister for Who {
    fn list(&self) -> Result<Inventory, SourceStatus> {
        let tool = self
            .tool
            .iter()
            .find(|path| path.is_file())
            .ok_or(SourceStatus::Unsupported)?;
        let outcome = section_command::run(
            tool.as_os_str(),
            std::iter::empty::<&str>(),
            Limits::new(BUDGET, MAX_OUTPUT_BYTES),
        )
        .map_err(|_| SourceStatus::Unknown)?;
        if !outcome.succeeded() {
            return Err(SourceStatus::Unknown);
        }
        let mut sessions = parse_who(
            &String::from_utf8_lossy(&outcome.stdout),
            OffsetDateTime::now_utc(),
        );
        let total = sessions.len();
        sessions.truncate(MAX_SESSIONS);
        Ok(Inventory {
            source: SessionSource::Who,
            total,
            sessions,
        })
    }
}
