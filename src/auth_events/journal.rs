//! Reading authentication entries from the systemd journal through `journalctl`.
//!
//! The query selects the `auth` and `authpriv` syslog facilities, so the result matches what a
//! classic `auth.log` would hold. Every entry carries its own cursor, which the caller persists to
//! resume after the last entry it has seen.
//!
//! Without a cursor the reader looks back 24 hours. One run keeps at most
//! [`MAX_OUTPUT_BYTES`] of output; when the journal holds more, the run is a page that ends at the
//! last complete entry and the caller reads the next page from that entry's cursor. A cut is
//! therefore progress and never a failure.

use crate::{
    section_command::{self, Limits},
    section_wire::SourceStatus,
};
use serde_json::Value;
use std::{ffi::OsString, io, path::PathBuf, time::Duration};

const BUDGET: Duration = Duration::from_secs(15);
/// The most output one `journalctl` run keeps, in bytes.
pub(crate) const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
/// How far back the first read without a cursor looks: the last 24 hours.
const FIRST_READ_SINCE: &str = "--since=-24h";
const FIELDS: &str = "--output-fields=MESSAGE,SYSLOG_IDENTIFIER,_COMM";
const FACILITIES: [&str; 2] = ["SYSLOG_FACILITY=4", "SYSLOG_FACILITY=10"];
const DENIED_MARKERS: [&str; 3] = [
    "not seeing messages from other users",
    "permission denied",
    "no journal files were opened",
];
const MAX_MESSAGE_BYTES: usize = 4096;

/// One journal entry reduced to what the section needs.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Entry {
    pub cursor: String,
    pub at: i64,
    pub identifier: String,
    pub message: String,
}

fn field_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.chars().take(MAX_MESSAGE_BYTES).collect()),
        Value::Array(bytes) => {
            let raw: Vec<u8> = bytes
                .iter()
                .take(MAX_MESSAGE_BYTES)
                .filter_map(|byte| byte.as_u64().and_then(|byte| u8::try_from(byte).ok()))
                .collect();
            Some(String::from_utf8_lossy(&raw).into_owned())
        }
        _ => None,
    }
}

fn to_entry(line: &str) -> Option<Entry> {
    let value: Value = serde_json::from_str(line).ok()?;
    let micros: i64 = value.get("__REALTIME_TIMESTAMP")?.as_str()?.parse().ok()?;
    let identifier = value
        .get("SYSLOG_IDENTIFIER")
        .or_else(|| value.get("_COMM"))
        .and_then(field_text)?;
    Some(Entry {
        cursor: value.get("__CURSOR")?.as_str()?.to_owned(),
        at: micros / 1_000_000,
        identifier,
        message: value.get("MESSAGE").and_then(field_text)?,
    })
}

/// Parses `journalctl -o json` output. Lines that are not complete entries are skipped, which also
/// drops a final line cut off by the output limit.
pub(crate) fn parse_entries(output: &str) -> Vec<Entry> {
    output
        .lines()
        .filter(|line| line.starts_with('{'))
        .filter_map(to_entry)
        .collect()
}

/// What one `journalctl` run delivered.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Page {
    /// The complete entries of the run, oldest first.
    pub entries: Vec<Entry>,
    /// Whether the run was cut short by the output limit or the time budget, so more entries wait
    /// after the last one.
    pub more: bool,
}

/// Classifies a failed `journalctl` run from its error text.
pub(crate) fn classify_failure(stderr: &str) -> SourceStatus {
    let lowered = stderr.to_ascii_lowercase();
    if DENIED_MARKERS.iter().any(|marker| lowered.contains(marker)) {
        SourceStatus::Denied
    } else {
        SourceStatus::Unknown
    }
}

/// The journal reader.
pub(crate) struct Journal {
    candidates: Vec<PathBuf>,
    max_output: usize,
}

impl Journal {
    /// A reader that tries the given `journalctl` locations in order.
    pub(crate) fn new(candidates: Vec<PathBuf>) -> Self {
        Self {
            candidates,
            max_output: MAX_OUTPUT_BYTES,
        }
    }

    /// The same reader with a smaller page size, so tests can cut a run without megabytes of data.
    #[cfg(all(test, unix))]
    pub(crate) fn with_output_limit(mut self, bytes: usize) -> Self {
        self.max_output = bytes;
        self
    }

    /// Reads one page of entries after `cursor`, or of the last day when there is no cursor yet.
    ///
    /// A run that was cut by the output limit or the time budget still delivers the complete
    /// entries it produced and sets [`Page::more`]. Only a run without any complete entry, or one
    /// that failed, is an error.
    pub(crate) fn read(&self, cursor: Option<&str>) -> Result<Page, SourceStatus> {
        let tool = self
            .candidates
            .iter()
            .find(|path| path.is_file())
            .ok_or(SourceStatus::Unsupported)?;
        let position = cursor.map_or_else(
            || OsString::from(FIRST_READ_SINCE),
            |cursor| OsString::from(format!("--after-cursor={cursor}")),
        );
        let mut args: Vec<OsString> = ["-o", "json", "--no-pager", FIELDS]
            .iter()
            .map(OsString::from)
            .collect();
        args.push(position);
        args.extend(FACILITIES.iter().map(OsString::from));
        let outcome = section_command::run(
            tool.as_os_str(),
            args.iter().map(OsString::as_os_str),
            Limits::new(BUDGET, self.max_output),
        )
        .map_err(|error| match error.kind() {
            io::ErrorKind::PermissionDenied => SourceStatus::Denied,
            io::ErrorKind::NotFound => SourceStatus::Unsupported,
            _ => SourceStatus::Unknown,
        })?;
        let entries = parse_entries(&String::from_utf8_lossy(&outcome.stdout));
        let verdict = classify_failure(&outcome.stderr_text());
        let cut = outcome.truncated || outcome.timed_out;
        if outcome.code != Some(0) && !outcome.timed_out {
            return Err(verdict);
        }
        if entries.is_empty() && (cut || verdict == SourceStatus::Denied) {
            return Err(verdict);
        }
        Ok(Page { entries, more: cut })
    }
}
