//! The macOS reader of the listener inventory.
//!
//! macOS offers no unprivileged socket table, so the reader runs the system `lsof` with its field
//! output, next to the other command based process adapters. `lsof` lists only the sockets the
//! calling user may inspect, so a non-root run is always reported as a partial picture. A process
//! that started after the listing began cannot have owned a listed socket, which rules out the
//! attribution of a reused PID.

use super::{Collected, Family, Listener, Owner, PartialReason, Protocol};
use crate::section_wire::bounded_text;
use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    str::FromStr,
};

const WILDCARD_HOST: &str = "*";
const UNBOUND_PORT: &str = "*";
const CONNECTED_MARKER: &str = "->";
const MAX_COMMAND_CHARS: usize = 64;

/// One socket line group of the `lsof` field output.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Entry {
    pub pid: u32,
    pub command: String,
    pub listener: Listener,
}

#[derive(Default)]
struct Pending {
    family: Option<Family>,
    protocol: Option<Protocol>,
    name: Option<String>,
    listening: Option<bool>,
}

/// Parses `lsof -F pcPtnT` output into listening sockets.
///
/// A TCP socket counts only when its state is `LISTEN`. A UDP socket counts when it is bound to a
/// port and not connected. Records that miss a field are skipped.
pub(super) fn parse(output: &str) -> Vec<Entry> {
    let mut entries = Vec::new();
    let mut pid: Option<u32> = None;
    let mut command = String::new();
    let mut pending = Pending::default();
    for line in output.lines().chain(std::iter::once("f")) {
        let Some((tag, value)) = line.split_at_checked(1) else {
            continue;
        };
        match tag {
            "p" | "f" => {
                if let Some(entry) = pid.and_then(|pid| finish(pid, &command, &mut pending)) {
                    entries.push(entry);
                }
                pending = Pending::default();
                if tag == "p" {
                    pid = value.parse().ok();
                    command.clear();
                }
            }
            "c" => command = bounded_text(value, MAX_COMMAND_CHARS),
            "t" => pending.family = parse_family(value),
            "P" => pending.protocol = parse_protocol(value),
            "n" => pending.name = Some(value.to_owned()),
            "T" => {
                if let Some(state) = value.strip_prefix("ST=") {
                    pending.listening = Some(state == "LISTEN");
                }
            }
            _ => {}
        }
    }
    entries
}

fn parse_family(value: &str) -> Option<Family> {
    match value {
        "IPv4" => Some(Family::Ipv4),
        "IPv6" => Some(Family::Ipv6),
        _ => None,
    }
}

fn parse_protocol(value: &str) -> Option<Protocol> {
    match value {
        "TCP" => Some(Protocol::Tcp),
        "UDP" => Some(Protocol::Udp),
        _ => None,
    }
}

fn finish(pid: u32, command: &str, pending: &mut Pending) -> Option<Entry> {
    let family = pending.family?;
    let protocol = pending.protocol?;
    if protocol == Protocol::Tcp && pending.listening != Some(true) {
        return None;
    }
    let (address, port) = parse_name(pending.name.as_deref()?, family)?;
    Some(Entry {
        pid,
        command: command.to_owned(),
        listener: Listener::new(protocol, address, port),
    })
}

fn parse_name(name: &str, family: Family) -> Option<(IpAddr, u16)> {
    if name.contains(CONNECTED_MARKER) {
        return None;
    }
    let (host, port) = name.rsplit_once(':')?;
    if port == UNBOUND_PORT {
        return None;
    }
    let port: u16 = port.parse().ok().filter(|port| *port != 0)?;
    let host = host.trim_matches(['[', ']']);
    let host = host.split_once('%').map_or(host, |(address, _)| address);
    let address = if host == WILDCARD_HOST {
        match family {
            Family::Ipv4 => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            Family::Ipv6 => IpAddr::V6(Ipv6Addr::UNSPECIFIED),
        }
    } else {
        IpAddr::from_str(host).ok()?
    };
    (Family::of(&address) == family).then_some((address, port))
}

/// Attributes owners to the parsed sockets.
///
/// `snapshot_micros` is the wall clock time, in microseconds since the Unix epoch, at which the
/// listing began. `identity` returns the start identity of a process in the same unit, or `None`
/// when the process is gone. A process that started after the listing, or that cannot be read,
/// owns nothing. `privileged` tells whether the run could see every user's sockets.
pub(super) fn attribute(
    entries: Vec<Entry>,
    snapshot_micros: u64,
    identity: &dyn Fn(u32) -> Option<u64>,
    privileged: bool,
) -> Collected {
    let mut collected = Collected::default();
    if !privileged {
        collected.reasons.insert(PartialReason::Permission);
    }
    for entry in entries {
        let mut listener = entry.listener;
        if let Some(started) = identity(entry.pid).filter(|started| *started <= snapshot_micros) {
            listener.owners = vec![Owner::new(entry.pid, started, &entry.command)];
        }
        collected.listeners.push(listener);
    }
    collected
}

#[cfg(test)]
mod tests;
