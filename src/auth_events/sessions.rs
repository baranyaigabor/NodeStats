//! The inventory of active login sessions, one reader per platform.
//!
//! A session never carries the account name or the remote host unless the caller asks for sources,
//! which is decided where the section is rendered.

#[cfg(any(windows, target_os = "macos", test))]
mod lister;
#[cfg(any(target_os = "linux", test))]
mod loginctl;
#[cfg(any(target_os = "macos", all(test, unix)))]
pub(super) mod who;
#[cfg(any(windows, test))]
pub(super) mod wts;

use crate::section_wire::bounded_text;
use serde::Serialize;

#[cfg(any(windows, target_os = "macos", test))]
pub(crate) use lister::Lister;
#[cfg(any(target_os = "linux", test))]
pub(crate) use loginctl::Sessions;
#[cfg(test)]
pub(crate) use loginctl::{parse_list, parse_show, parse_utmp};
#[cfg(target_os = "macos")]
pub(crate) use who::Who;
#[cfg(windows)]
pub(crate) use wts::Wts;

/// The most sessions listed. Further sessions only raise the total.
pub(crate) const MAX_SESSIONS: usize = 64;
const MAX_FIELD_CHARS: usize = 64;

/// Where the session list came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SessionSource {
    #[cfg(any(target_os = "linux", test))]
    Loginctl,
    #[cfg(any(target_os = "linux", test))]
    Utmp,
    #[cfg(any(target_os = "macos", all(test, unix)))]
    Who,
    #[cfg(any(windows, test))]
    Wts,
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

pub(super) fn clean(value: &str) -> Option<String> {
    let cleaned = bounded_text(value, MAX_FIELD_CHARS);
    (!cleaned.is_empty()).then_some(cleaned)
}
