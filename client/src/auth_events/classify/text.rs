//! Classification of the text of log messages, as `journald`, `syslog` and the macOS unified log
//! deliver them.

use super::{Classified, Kind, Service, user_text};
use std::net::IpAddr;

/// Maps the syslog identifier of a program to the service it counts as.
fn service_of(identifier: &str) -> Option<Service> {
    match identifier {
        "sshd" | "sshd-session" => Some(Service::Sshd),
        "sudo" => Some(Service::Sudo),
        "su" | "su-l" => Some(Service::Su),
        "login" => Some(Service::Login),
        "loginwindow" | "authd" => Some(Service::Console),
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
        Service::Console if identifier == "authd" => authd(message),
        Service::Console => loginwindow(message),
        Service::Rdp | Service::Network | Service::System | Service::Other => None,
    }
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
    if let Some(rest) = message.strip_prefix("BAD SU ") {
        event(
            Kind::LoginFailure,
            Service::Su,
            rest.split_whitespace().next(),
            None,
        )
    } else if let Some(user) = bsd_su_success(message) {
        event(Kind::PrivilegeUse, Service::Su, Some(user), None)
    } else if let Some(rest) = message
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

/// The account of a BSD style success line, `<user> to <target>` with an optional ` on <tty>`.
fn bsd_su_success(message: &str) -> Option<&str> {
    let words: Vec<&str> = message.split_whitespace().collect();
    match words.as_slice() {
        [user, "to", _target] | [user, "to", _target, "on", _] => Some(user),
        _ => None,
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

/// The session notifications `loginwindow` logs as it sends them to the security framework.
fn loginwindow(message: &str) -> Option<Classified> {
    const PREFIX: &str = "ess_notify_lw_session_";
    let word = message
        .split_whitespace()
        .find(|word| word.starts_with(PREFIX))?;
    let kind = match &word[PREFIX.len()..] {
        "login" | "unlock" => Kind::LoginSuccess,
        "logout" => Kind::Logoff,
        _ => return None,
    };
    event(kind, Service::Console, None, None)
}

/// The failed authorizations of the login rights, which is how a wrong password at the login
/// window or the lock screen shows up. Authorizations of other rights are not logins.
fn authd(message: &str) -> Option<Classified> {
    const PREFIX: &str = "Failed to authorize right 'system.login.";
    message
        .starts_with(PREFIX)
        .then(|| event(Kind::LoginFailure, Service::Console, None, None))
        .flatten()
}
