//! Runs the system `lsof` for the macOS listener inventory.

use super::{Collected, Unavailable, lsof};
use crate::{
    section_command::{self, Limits},
    section_wire::SourceStatus,
    tasks,
};
use std::{
    ffi::OsStr,
    io,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const LSOF: &str = "/usr/sbin/lsof";
const LSOF_ARGUMENTS: [&str; 9] = [
    "-nP",
    "+c",
    "0",
    "-iTCP",
    "-sTCP:LISTEN",
    "-iUDP",
    "-F",
    "pcPtnT",
    "-w",
];
const LSOF_BUDGET: Duration = Duration::from_secs(20);
const LSOF_MAX_BYTES: usize = 16 * 1024 * 1024;
const NO_MATCH_EXIT_CODE: i32 = 1;

/// Runs `lsof` and attributes owners with the Task Manager's process identity.
pub(super) fn collect_system() -> Result<Collected, Unavailable> {
    let snapshot_micros = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| u64::try_from(elapsed.as_micros()).ok())
        .unwrap_or(u64::MAX);
    let outcome = section_command::run(
        OsStr::new(LSOF),
        LSOF_ARGUMENTS,
        Limits::new(LSOF_BUDGET, LSOF_MAX_BYTES),
    )
    .map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => Unavailable(SourceStatus::Unsupported),
        io::ErrorKind::PermissionDenied => Unavailable(SourceStatus::Denied),
        _ => Unavailable(SourceStatus::Unknown),
    })?;
    let no_matches = outcome.code == Some(NO_MATCH_EXIT_CODE) && outcome.stdout.is_empty();
    if !(outcome.succeeded() || no_matches) {
        return Err(Unavailable(SourceStatus::Unknown));
    }
    let text = String::from_utf8_lossy(&outcome.stdout);
    let privileged = unsafe { libc::geteuid() } == 0;
    Ok(lsof::attribute(
        lsof::parse(&text),
        snapshot_micros,
        &tasks::process_identity,
        privileged,
    ))
}
