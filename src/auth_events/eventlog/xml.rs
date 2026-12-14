//! Reading the events `wevtutil qe /f:xml` prints, without a general XML parser.
//!
//! The output is a plain sequence of `<Event>` elements in a fixed, machine written layout, so a
//! scan for the few elements and `Data` fields the section needs is enough. Every event is bounded
//! before it is looked at, an event that does not parse is skipped, and the text of the event
//! message, which is localised, is never read.

use std::net::IpAddr;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const EVENT_END: &str = "</Event>";
const MAX_EVENT_BYTES: usize = 16 * 1024;
const MAX_VALUE_CHARS: usize = 256;

/// One security event reduced to the fields the section counts by.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Record {
    pub event_id: u32,
    pub record_id: u64,
    pub at: i64,
    pub logon_type: Option<u32>,
    pub logon_process: Option<String>,
    pub user: Option<String>,
    pub sid: Option<String>,
    pub logon_id: Option<String>,
    pub address: Option<IpAddr>,
    pub sub_status: Option<String>,
}

fn element<'a>(event: &'a str, name: &str) -> Option<&'a str> {
    let open = format!("<{name}");
    let start = event.find(&open)? + open.len();
    let rest = event.get(start..)?;
    if rest.starts_with('>') || rest.starts_with(' ') {
        let body = rest.get(rest.find('>')? + 1..)?;
        Some(&body[..body.find('<')?])
    } else {
        None
    }
}

fn attribute<'a>(event: &'a str, element: &str, name: &str) -> Option<&'a str> {
    let open = format!("<{element} ");
    let tag = event.get(event.find(&open)?..)?;
    let tag = &tag[..tag.find('>')?];
    for quote in ['\'', '"'] {
        let marker = format!("{name}={quote}");
        if let Some(at) = tag.find(&marker) {
            let value = &tag[at + marker.len()..];
            return value.get(..value.find(quote)?);
        }
    }
    None
}

fn data<'a>(event: &'a str, name: &str) -> Option<&'a str> {
    for quote in ['\'', '"'] {
        let marker = format!("<Data Name={quote}{name}{quote}>");
        if let Some(at) = event.find(&marker) {
            let body = &event[at + marker.len()..];
            return body.get(..body.find("</Data>")?);
        }
    }
    None
}

fn unescape(raw: &str) -> String {
    raw.chars()
        .take(MAX_VALUE_CHARS)
        .collect::<String>()
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn present(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|value| !value.is_empty() && *value != "-")
        .map(unescape)
}

fn number(raw: Option<&str>) -> Option<u32> {
    let text = raw?.trim();
    match text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
        Some(hex) => u32::from_str_radix(hex, 16).ok(),
        None => text.parse().ok(),
    }
}

fn parse_event(event: &str) -> Option<Record> {
    let at = OffsetDateTime::parse(attribute(event, "TimeCreated", "SystemTime")?, &Rfc3339)
        .ok()?
        .unix_timestamp();
    Some(Record {
        event_id: element(event, "EventID")?.trim().parse().ok()?,
        record_id: element(event, "EventRecordID")?.trim().parse().ok()?,
        at,
        logon_type: number(data(event, "LogonType")),
        logon_process: present(data(event, "LogonProcessName")),
        user: present(data(event, "TargetUserName")),
        sid: present(data(event, "TargetUserSid")),
        logon_id: present(data(event, "TargetLogonId")),
        address: present(data(event, "IpAddress")).and_then(|text| text.parse().ok()),
        sub_status: present(data(event, "SubStatus")),
    })
}

/// Parses every complete event of `output`, in the order printed. An event cut off by the output
/// limit is dropped, and so is one that is larger than the bound.
pub(crate) fn parse_records(output: &str) -> Vec<Record> {
    output
        .split_inclusive(EVENT_END)
        .filter(|chunk| chunk.ends_with(EVENT_END) && chunk.len() <= MAX_EVENT_BYTES)
        .filter_map(parse_event)
        .collect()
}
