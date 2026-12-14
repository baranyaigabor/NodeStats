//! The kinds and services of the section, and the classification of log messages into them.
//!
//! Only messages that describe one outcome of an authentication attempt are counted: the accepted
//! and failed lines of `sshd`, the `sudo` command and failure lines, the `su` result lines, the
//! `login` result lines and the session notifications of the macOS `loginwindow`. The PAM lines
//! that accompany them are ignored on purpose, so one attempt is not counted twice. The text of an
//! executed command is never read.

#[cfg(any(target_os = "linux", target_os = "macos", test))]
mod text;

use crate::section_wire::bounded_text;
use serde::{Deserialize, Serialize};
use std::net::IpAddr;

#[cfg(any(target_os = "linux", target_os = "macos", test))]
pub(crate) use text::classify;

const MAX_USER_CHARS: usize = 32;

/// What happened in one counted event.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Kind {
    /// A login was accepted.
    LoginSuccess,
    /// A login or password attempt for an existing account failed.
    LoginFailure,
    /// An attempt named an account that does not exist.
    InvalidUser,
    /// A privilege change succeeded, such as a `sudo` command or `su`.
    PrivilegeUse,
    /// A session ended, whether the user logged off or the system closed it.
    Logoff,
    /// The audit log itself was cleared, which hides what happened before.
    LogCleared,
}

/// The kind of program or channel that produced the event.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Service {
    Sshd,
    Sudo,
    Su,
    Login,
    /// A session at the machine itself: the graphical login, unlock and logoff.
    Console,
    /// A remote desktop session.
    Rdp,
    /// A network logon, such as a file share or a remote management call.
    Network,
    /// A logon the system makes for a batch job or a service account.
    System,
    /// Anything else, such as the clearing of the audit log.
    Other,
}

/// The user name as it may be reported: control characters removed and the length bounded.
pub(crate) fn user_text(raw: &str) -> Option<String> {
    let cleaned = bounded_text(raw, MAX_USER_CHARS);
    (!cleaned.is_empty()).then_some(cleaned)
}

/// One counted event, with the attacker-controlled parts still separate.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Classified {
    pub kind: Kind,
    pub service: Service,
    pub user: Option<String>,
    pub address: Option<IpAddr>,
}
