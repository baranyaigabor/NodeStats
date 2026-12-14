//! Parsing of one classic or ISO-8601 syslog line into time, program and message.

use super::clock::local_epoch;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
const CLASSIC_STAMP_CHARS: usize = 15;
const FUTURE_SLACK_SECS: i64 = 24 * 60 * 60;

/// The parts of a syslog line the section needs.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Line<'a> {
    /// Seconds since the Unix epoch.
    pub at: i64,
    pub identifier: &'a str,
    pub message: &'a str,
}

/// Parses `line`. Classic stamps carry no year or zone, so they are read as local time in the year
/// that puts them closest before `now`.
pub(crate) fn parse_line(line: &str, now: OffsetDateTime) -> Option<Line<'_>> {
    let (at, rest) = iso_stamp(line).or_else(|| classic_stamp(line, now))?;
    let (_host, tail) = rest.trim_start().split_once(' ')?;
    let (head, message) = tail
        .split_once(": ")
        .or_else(|| tail.strip_suffix(':').map(|head| (head, "")))?;
    let identifier = head.split('[').next()?.trim();
    (!identifier.is_empty()).then_some(Line {
        at,
        identifier,
        message: message.trim_start(),
    })
}

fn iso_stamp(line: &str) -> Option<(i64, &str)> {
    let (token, rest) = line.split_once(' ')?;
    let parsed = OffsetDateTime::parse(token, &Rfc3339).ok()?;
    Some((parsed.unix_timestamp(), rest))
}

fn classic_stamp(line: &str, now: OffsetDateTime) -> Option<(i64, &str)> {
    let stamp = line.get(..CLASSIC_STAMP_CHARS)?;
    let rest = line.get(CLASSIC_STAMP_CHARS..)?;
    let mut parts = stamp.split_whitespace();
    let month_name = parts.next()?;
    let month = MONTHS.iter().position(|name| *name == month_name)? as u8 + 1;
    let day: u8 = parts.next()?.parse().ok()?;
    let mut clock = parts.next()?.split(':');
    let hour: u8 = clock.next()?.parse().ok()?;
    let minute: u8 = clock.next()?.parse().ok()?;
    let second: u8 = clock.next()?.parse().ok()?;
    let year = now.year();
    let this_year = local_epoch(year, month, day, hour, minute, second)?;
    let at = if this_year > now.unix_timestamp() + FUTURE_SLACK_SECS {
        local_epoch(year - 1, month, day, hour, minute, second)?
    } else {
        this_year
    };
    Some((at, rest))
}
