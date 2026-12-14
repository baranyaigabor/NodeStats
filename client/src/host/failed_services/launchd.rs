//! The macOS source: the jobs `launchctl list` shows for the domain the agent runs in.

#[cfg(target_os = "macos")]
use super::{Manager, Report, Unreadable, report};
use super::{Unit, UnitState};
#[cfg(target_os = "macos")]
use crate::platform::probe_detailed;
#[cfg(target_os = "macos")]
use std::time::Duration;

#[cfg(target_os = "macos")]
const LAUNCHCTL: &str = "/bin/launchctl";
const VENDOR_PREFIX: &str = "com.apple.";
const EPHEMERAL_PREFIXES: [&str; 2] = ["application.", "[0x"];
const ORDERLY_SIGNAL: i64 = 15;

/// Parses `launchctl list`: a tab separated `PID Status Label` table with a header row.
///
/// A job that is not running and whose last exit status is not 0 failed. A negative status is the
/// signal that ended it, and SIGTERM, which is how `launchctl stop` ends a job, counts as an
/// orderly stop. Jobs of the operating system, whose on-demand runs routinely end with a non-zero
/// status, and the ephemeral labels of application launches are left out.
pub(super) fn parse(text: &str) -> Vec<Unit> {
    text.lines().filter_map(job).collect()
}

fn job(line: &str) -> Option<Unit> {
    let mut columns = line.split('\t');
    let (pid, status, label) = (columns.next()?, columns.next()?, columns.next()?.trim());
    if pid.trim() != "-" || label.is_empty() || columns.next().is_some() {
        return None;
    }
    if label.starts_with(VENDOR_PREFIX)
        || EPHEMERAL_PREFIXES
            .iter()
            .any(|prefix| label.starts_with(prefix))
    {
        return None;
    }
    let status: i64 = status.trim().parse().ok()?;
    let (result, exit_code, signal) = match status {
        0 => return None,
        status if status < 0 && -status == ORDERLY_SIGNAL => return None,
        status if status < 0 => ("signal", None, Some(-status)),
        status => ("exit-code", Some(status), None),
    };
    Some(Unit {
        name: label.to_owned(),
        display_name: None,
        state: UnitState::Failed,
        result: Some(result.to_owned()),
        exit_code,
        signal,
        since: None,
    })
}

/// Reads the failed jobs.
#[cfg(target_os = "macos")]
pub(super) fn read(timeout: Duration) -> Result<Report, Unreadable> {
    let probed = probe_detailed(LAUNCHCTL, &["list"], timeout, false, |status| status == 0)
        .map_err(Unreadable::from)?;
    Ok(report(
        Manager::Launchd,
        parse(&String::from_utf8_lossy(&probed.output)),
    ))
}
