//! The macOS source: the established TCP connections of the machine, counted from `netstat`.
//!
//! Docker Desktop and the other macOS runtimes keep their containers in a virtual machine, so the
//! sockets of a container are not in the tables of this kernel and no connection can be attributed
//! to a workload. The count stays useful as the traffic the summary could not attribute.

use super::model::{Attribution, Method, Reading, Source, Support, Wanted};
use crate::{
    engine_access::Access,
    section_command::{self, Limits},
};
use std::{ffi::OsStr, io, time::Duration};

const NETSTAT: &str = "/usr/sbin/netstat";
const ARGUMENTS: [&str; 3] = ["-an", "-p", "tcp"];
const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
const PROTOCOL_PREFIX: &str = "tcp";
const ESTABLISHED_STATE: &str = "ESTABLISHED";

/// Counts the established connections in the output of `netstat -an -p tcp`.
pub(super) fn count_established(output: &str) -> u32 {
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

fn access_of(error: &io::Error) -> Access {
    match error.kind() {
        io::ErrorKind::NotFound => Access::Unsupported,
        io::ErrorKind::PermissionDenied => Access::Denied,
        _ => Access::Unknown,
    }
}

/// Counts the connections of the machine with the system `netstat`.
pub(super) struct Netstat {
    program: String,
}

impl Netstat {
    /// A source that runs the `netstat` of macOS.
    pub(super) fn system() -> Self {
        Self::with_program(NETSTAT)
    }

    /// A source that runs another program with the arguments of `netstat`.
    pub(super) fn with_program(program: impl Into<String>) -> Self {
        Self {
            program: program.into(),
        }
    }
}

impl Source for Netstat {
    fn support(&self) -> Support {
        Support {
            method: Method::Netstat,
            attribution: Attribution::Unsupported,
        }
    }

    fn read(&self, _wanted: &[Wanted]) -> Result<Reading, Access> {
        let outcome = section_command::run(
            OsStr::new(&self.program),
            ARGUMENTS,
            Limits::new(TIMEOUT, MAX_OUTPUT_BYTES),
        )
        .map_err(|error| access_of(&error))?;
        if !outcome.succeeded() {
            return Err(Access::Unknown);
        }
        Ok(Reading {
            host_connections: count_established(&String::from_utf8_lossy(&outcome.stdout)),
            ..Reading::default()
        })
    }
}
