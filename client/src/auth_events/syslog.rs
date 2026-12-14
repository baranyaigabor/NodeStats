//! Parsing of one classic or ISO-8601 syslog line into time, program and message.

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

/// Converts a local wall clock reading to seconds since the Unix epoch.
///
/// The `tm` value handed to `mktime` is zero-initialised and then filled field by field, which is
/// a valid state for the plain data struct. The conversion of the result is only an identity on
/// targets whose `time_t` is already 64 bits wide.
#[cfg(unix)]
#[allow(clippy::useless_conversion)]
pub(crate) fn local_epoch(
    year: i32,
    month: u8,
    day: u8,
    hour: u8,
    minute: u8,
    second: u8,
) -> Option<i64> {
    let mut parts: libc::tm = unsafe { std::mem::zeroed() };
    parts.tm_year = year - 1900;
    parts.tm_mon = i32::from(month) - 1;
    parts.tm_mday = i32::from(day);
    parts.tm_hour = i32::from(hour);
    parts.tm_min = i32::from(minute);
    parts.tm_sec = i32::from(second);
    parts.tm_isdst = -1;
    let epoch = unsafe { libc::mktime(&mut parts) };
    (epoch != -1).then_some(i64::from(epoch))
}

/// Without a local zone database the reading is taken as UTC.
#[cfg(not(unix))]
pub(crate) fn local_epoch(
    year: i32,
    month: u8,
    day: u8,
    hour: u8,
    minute: u8,
    second: u8,
) -> Option<i64> {
    let date =
        time::Date::from_calendar_date(year, time::Month::try_from(month).ok()?, day).ok()?;
    let clock = time::Time::from_hms(hour, minute, second).ok()?;
    Some(date.with_time(clock).assume_utc().unix_timestamp())
}
