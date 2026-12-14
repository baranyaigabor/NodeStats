//! The macOS source: the established TCP connections of the machine, counted from `netstat` or,
//! when `netstat` shows none, from `lsof`.
//!
//! Docker Desktop and the other macOS runtimes keep their containers in a virtual machine, so the
//! sockets of a container are not in the tables of this kernel and no connection can be attributed
//! to a workload. The count stays useful as the traffic the summary could not attribute.
//!
//! `netstat` reads the system wide table, but the system shows it only to callers it knows: a
//! binary that is not signed sees an empty table. `lsof` asks the kernel about every process of
//! the account instead, which works for every caller but shows only the sockets of that account.
//! The summary names the program the number came from.

use super::model::{Attribution, Method, Reading, Source, Support, Wanted};
use crate::{
    engine_access::Access,
    section_command::{self, Limits, Outcome},
};
use std::{collections::HashSet, ffi::OsStr, io, time::Duration};

const NETSTAT: &str = "/usr/sbin/netstat";
const LSOF: &str = "/usr/sbin/lsof";
const NETSTAT_ARGUMENTS: [&str; 3] = ["-an", "-p", "tcp"];
const LSOF_ARGUMENTS: [&str; 5] = ["-nP", "-iTCP", "-sTCP:ESTABLISHED", "-F", "n"];
const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
const PROTOCOL_PREFIX: &str = "tcp";
const ESTABLISHED_STATE: &str = "ESTABLISHED";
const LSOF_NAME_FIELD: char = 'n';
const LSOF_CONNECTION_SEPARATOR: &str = "->";
const LSOF_NOTHING_FOUND: i32 = 1;

/// Counts the established connections in the output of `netstat -an -p tcp`.
pub(super) fn count_netstat(output: &str) -> u32 {
    let count = output
        .lines()
        .filter(|line| {
            let mut columns = line.split_ascii_whitespace();
            columns
                .next()
                .is_some_and(|protocol| protocol.starts_with(PROTOCOL_PREFIX))
                && columns.next_back() == Some(ESTABLISHED_STATE)
        })
        .count();
    u32::try_from(count).unwrap_or(u32::MAX)
}

/// Counts the distinct established connections in the field output of `lsof -F n`.
///
/// A socket that several descriptors or processes share is listed once per descriptor, so the
/// connections are counted by their address pair.
pub(super) fn count_lsof(output: &str) -> u32 {
    let connections: HashSet<&str> = output
        .lines()
        .filter_map(|line| line.strip_prefix(LSOF_NAME_FIELD))
        .filter(|name| name.contains(LSOF_CONNECTION_SEPARATOR))
        .collect();
    u32::try_from(connections.len()).unwrap_or(u32::MAX)
}

fn access_of(error: &io::Error) -> Access {
    match error.kind() {
        io::ErrorKind::NotFound => Access::Unsupported,
        io::ErrorKind::PermissionDenied => Access::Denied,
        _ => Access::Unknown,
    }
}

fn run<const N: usize>(program: &str, arguments: [&str; N]) -> Result<Outcome, Access> {
    section_command::run(
        OsStr::new(program),
        arguments,
        Limits::new(TIMEOUT, MAX_OUTPUT_BYTES),
    )
    .map_err(|error| access_of(&error))
}

/// Counts the connections of the machine with the system tools of macOS.
pub(super) struct Macos {
    netstat: String,
    lsof: String,
}

impl Macos {
    /// A source that runs the `netstat` and `lsof` of macOS.
    pub(super) fn system() -> Self {
        Self::with_programs(NETSTAT, LSOF)
    }

    /// A source that runs other programs with the arguments of `netstat` and `lsof`.
    pub(super) fn with_programs(netstat: impl Into<String>, lsof: impl Into<String>) -> Self {
        Self {
            netstat: netstat.into(),
            lsof: lsof.into(),
        }
    }

    fn count_with_netstat(&self) -> Result<u32, Access> {
        let outcome = run(&self.netstat, NETSTAT_ARGUMENTS)?;
        if outcome.succeeded() {
            Ok(count_netstat(&String::from_utf8_lossy(&outcome.stdout)))
        } else {
            Err(Access::Unknown)
        }
    }

    fn count_with_lsof(&self) -> Result<u32, Access> {
        let outcome = run(&self.lsof, LSOF_ARGUMENTS)?;
        let found_nothing = outcome.code == Some(LSOF_NOTHING_FOUND) && outcome.stdout.is_empty();
        if outcome.succeeded() || (found_nothing && !outcome.timed_out) {
            Ok(count_lsof(&String::from_utf8_lossy(&outcome.stdout)))
        } else {
            Err(Access::Unknown)
        }
    }
}

fn counted(host_connections: u32, method: Method) -> Reading {
    Reading {
        host_connections,
        method: Some(method),
        ..Reading::default()
    }
}

impl Source for Macos {
    fn support(&self) -> Support {
        Support {
            method: Method::Netstat,
            attribution: Attribution::Unsupported,
        }
    }

    fn read(&self, _wanted: &[Wanted]) -> Result<Reading, Access> {
        let netstat = self.count_with_netstat();
        if let Ok(count) = netstat
            && count > 0
        {
            return Ok(counted(count, Method::Netstat));
        }
        match (self.count_with_lsof(), netstat) {
            (Ok(count), _) => Ok(counted(count, Method::Lsof)),
            (Err(_), Ok(count)) => Ok(counted(count, Method::Netstat)),
            (Err(access), Err(_)) => Err(access),
        }
    }
}
