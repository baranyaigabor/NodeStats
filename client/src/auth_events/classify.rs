//! Classification of authentication log messages into the event kinds of the section.
//!
//! Only messages that describe one outcome of an authentication attempt are counted: the accepted
//! and failed lines of `sshd`, the `sudo` command and failure lines, the `su` result lines and the
//! `login` result lines. The PAM lines that accompany them are ignored on purpose, so one attempt
//! is not counted twice. The text of an executed command is never read.

use crate::section_wire::bounded_text;
use serde::{Deserialize, Serialize};
use std::net::IpAddr;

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
}

/// The kind of program that wrote the event.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Service {
    Sshd,
    Sudo,
    Su,
    Login,
}

/// One counted event, with the attacker-controlled parts still separate.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Classified {
    pub kind: Kind,
    pub service: Service,
    pub user: Option<String>,
    pub address: Option<IpAddr>,
}

/// Maps the syslog identifier of a program to the service it counts as.
pub(crate) fn service_of(identifier: &str) -> Option<Service> {
    match identifier {
        "sshd" | "sshd-session" => Some(Service::Sshd),
        "sudo" => Some(Service::Sudo),
        "su" | "su-l" => Some(Service::Su),
        "login" => Some(Service::Login),
        _ => None,
    }
}

/// Classifies one log message of the program named `identifier`, or `None` when it is not counted.
pub(crate) fn classify(identifier: &str, message: &str) -> Option<Classified> {
    let message = message.trim();
    match service_of(identifier)? {
        Service::Sshd => sshd(message),
        Service::Sudo => sudo(message),
        Service::Su => su(message),
        Service::Login => login(message),
    }
}

fn user_text(raw: &str) -> Option<String> {
    let cleaned = bounded_text(raw, MAX_USER_CHARS);
    (!cleaned.is_empty()).then_some(cleaned)
}

fn event(
    kind: Kind,
    service: Service,
    user: Option<&str>,
    address: Option<IpAddr>,
) -> Option<Classified> {
    Some(Classified {
        kind,
        service,
        user: user.and_then(user_text),
        address,
    })
}

/// Splits `<user> from <address> port ...`, taking the last ` from ` so a crafted user name cannot
/// move the address.
fn user_and_address(text: &str) -> (Option<&str>, Option<IpAddr>) {
    match text.rfind(" from ") {
        Some(at) => {
            let address = text[at + " from ".len()..]
                .split_whitespace()
                .next()
                .and_then(|token| token.parse().ok());
            (Some(&text[..at]), address)
        }
        None => (None, None),
    }
}

fn sshd(message: &str) -> Option<Classified> {
    if let Some(rest) = message.strip_prefix("Accepted ") {
        let (user, address) = after_for(rest);
        event(Kind::LoginSuccess, Service::Sshd, user, address)
    } else if let Some(rest) = message.strip_prefix("Failed ") {
        if rest.contains(" for invalid user ") {
            return None;
        }
        let (user, address) = after_for(rest);
        event(Kind::LoginFailure, Service::Sshd, user, address)
    } else if let Some(rest) = message.strip_prefix("Invalid user ") {
        let (user, address) = user_and_address(rest);
        event(Kind::InvalidUser, Service::Sshd, user, address)
    } else {
        None
    }
}

fn after_for(text: &str) -> (Option<&str>, Option<IpAddr>) {
    text.split_once(" for ")
        .map_or((None, None), |(_, rest)| user_and_address(rest))
}

fn sudo(message: &str) -> Option<Classified> {
    let user = message.split_once(" : ").map(|(user, _)| user);
    let failed = [
        "incorrect password attempt",
        "NOT in sudoers",
        "command not allowed",
    ]
    .iter()
    .any(|marker| message.contains(marker));
    if failed {
        event(Kind::LoginFailure, Service::Sudo, user, None)
    } else if message.contains(" : ") && message.contains("COMMAND=") {
        event(Kind::PrivilegeUse, Service::Sudo, user, None)
    } else {
        None
    }
}

fn su(message: &str) -> Option<Classified> {
    if let Some(rest) = message
        .strip_prefix("FAILED su for ")
        .or_else(|| message.strip_prefix("FAILED SU "))
    {
        event(Kind::LoginFailure, Service::Su, su_user(rest), None)
    } else if let Some(rest) = message.strip_prefix("Successful su for ") {
        event(Kind::PrivilegeUse, Service::Su, su_user(rest), None)
    } else if message.starts_with("(to ") {
        event(Kind::PrivilegeUse, Service::Su, su_user(message), None)
    } else {
        None
    }
}

/// The account that ran `su`, from `<target> by <user>` or `(to <target>) <user> on <tty>`.
fn su_user(text: &str) -> Option<&str> {
    if let Some((_, user)) = text.rsplit_once(" by ") {
        return Some(user);
    }
    let after_target = text.split_once(") ").map(|(_, rest)| rest)?;
    after_target.split_once(" on ").map(|(user, _)| user)
}

fn login(message: &str) -> Option<Classified> {
    if message.starts_with("FAILED LOGIN") {
        let user = message
            .split_once(" FOR '")
            .and_then(|(_, rest)| rest.split_once('\''))
            .map(|(user, _)| user);
        event(Kind::LoginFailure, Service::Login, user, None)
    } else if let Some(rest) = message.strip_prefix("LOGIN ON ") {
        let user = rest.rsplit_once(" BY ").map(|(_, user)| user);
        event(Kind::LoginSuccess, Service::Login, user, None)
    } else {
        None
    }
}
