//! Reading the events `log show --style ndjson` prints: one JSON object per line.
//!
//! Only the time, the program and the message text of an event are read. A line that is not an
//! event, is oversized or does not parse is skipped.

use serde::Deserialize;
use time::{Date, Month, PrimitiveDateTime, Time, UtcOffset};

const MAX_LINE_BYTES: usize = 16 * 1024;
const MAX_MESSAGE_CHARS: usize = 4096;
const STAMP_DATE_CHARS: usize = 10;

/// One log entry reduced to what the section needs.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct LogEvent {
    pub key: String,
    pub at: i64,
    pub process: String,
    pub message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Line {
    timestamp: String,
    process_image_path: Option<String>,
    event_message: Option<String>,
    trace_i_d: Option<u64>,
    mach_timestamp: Option<u64>,
}

fn number<T: std::str::FromStr>(text: &str) -> Option<T> {
    text.parse().ok()
}

/// Converts `2026-12-14 02:44:33.595721+0100` to seconds since the Unix epoch.
pub(crate) fn parse_stamp(text: &str) -> Option<i64> {
    let (date, rest) = text.split_once(' ')?;
    if date.len() != STAMP_DATE_CHARS {
        return None;
    }
    let sign_at = rest.rfind(['+', '-'])?;
    let (clock, offset) = rest.split_at(sign_at);
    let mut date_parts = date.split('-');
    let mut clock_parts = clock.split(':');
    let day = Date::from_calendar_date(
        number(date_parts.next()?)?,
        Month::try_from(number::<u8>(date_parts.next()?)?).ok()?,
        number(date_parts.next()?)?,
    )
    .ok()?;
    let hour = number(clock_parts.next()?)?;
    let minute = number(clock_parts.next()?)?;
    let second = number::<f64>(clock_parts.next()?)? as u8;
    let moment = PrimitiveDateTime::new(day, Time::from_hms(hour, minute, second).ok()?);
    let sign = if offset.starts_with('-') { -1 } else { 1 };
    let digits = offset.get(1..)?;
    let hours: i8 = number(digits.get(..2)?)?;
    let minutes: i8 = number(digits.get(2..4)?)?;
    let zone = UtcOffset::from_hms(sign * hours, sign * minutes, 0).ok()?;
    Some(moment.assume_offset(zone).unix_timestamp())
}

fn program(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn to_event(line: &str) -> Option<LogEvent> {
    let parsed: Line = serde_json::from_str(line).ok()?;
    let process = program(parsed.process_image_path.as_deref()?).to_owned();
    Some(LogEvent {
        key: format!(
            "{}|{}|{process}",
            parsed.trace_i_d.unwrap_or_default(),
            parsed.mach_timestamp.unwrap_or_default()
        ),
        at: parse_stamp(&parsed.timestamp)?,
        process,
        message: parsed
            .event_message?
            .chars()
            .take(MAX_MESSAGE_CHARS)
            .collect(),
    })
}

/// Parses every event line of `output`, in the order printed.
pub(crate) fn parse_events(output: &str) -> Vec<LogEvent> {
    output
        .lines()
        .filter(|line| line.starts_with('{') && line.len() <= MAX_LINE_BYTES)
        .filter_map(to_event)
        .collect()
}
