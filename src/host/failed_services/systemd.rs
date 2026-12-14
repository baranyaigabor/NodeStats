//! The Linux source: `systemctl`, which only reads from the system manager.

#[cfg(target_os = "linux")]
use super::Unreadable;
use super::{Manager, Report, Unit, UnitState, report, since};
#[cfg(target_os = "linux")]
use crate::platform::probe_detailed;
use std::collections::BTreeMap;
#[cfg(target_os = "linux")]
use std::{path::Path, time::Duration};
use time::{Date, Month, PrimitiveDateTime, Time};

#[cfg(target_os = "linux")]
const BOOTED_MARKER: &str = "/run/systemd/system";
#[cfg(target_os = "linux")]
const SYSTEMCTL: [&str; 2] = ["/usr/bin/systemctl", "/bin/systemctl"];
#[cfg(target_os = "linux")]
const SHOW_PROPERTIES: &str =
    "--property=Id,ActiveState,SubState,Result,ExecMainCode,ExecMainStatus,StateChangeTimestamp";
const RESTARTING: &str = "auto-restart";
const KILLED: &str = "2";
const DUMPED: &str = "3";
const FAILED: &str = "failed";
const MAX_SHOWN: usize = 400;

/// A unit as `systemctl list-units` lists it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Listed {
    pub(super) name: String,
    pub(super) state: UnitState,
}

/// Picks the failed and the restarting units from `systemctl list-units --all --plain
/// --no-legend` output. A leading bullet column is skipped and malformed rows are ignored.
pub(super) fn parse_list(text: &str) -> Vec<Listed> {
    text.lines()
        .filter_map(|line| {
            let mut columns = line
                .split_whitespace()
                .skip_while(|column| !column.chars().any(|c| c.is_ascii_alphanumeric()));
            let name = columns.next()?;
            let (_load, active, sub) = (columns.next()?, columns.next()?, columns.next()?);
            if !name.contains('.') {
                return None;
            }
            let state = if active == FAILED {
                UnitState::Failed
            } else if sub == RESTARTING {
                UnitState::Restarting
            } else {
                return None;
            };
            Some(Listed {
                name: name.to_owned(),
                state,
            })
        })
        .collect()
}

/// The properties of one unit from `systemctl show`.
pub(super) type Properties = BTreeMap<String, String>;

/// Splits `systemctl show` output into one property map per unit. Units are separated by an empty
/// line.
pub(super) fn parse_show(text: &str) -> Vec<Properties> {
    let mut blocks = Vec::new();
    let mut current = Properties::new();
    for line in text.lines() {
        if line.trim().is_empty() {
            if !current.is_empty() {
                blocks.push(std::mem::take(&mut current));
            }
        } else if let Some((key, value)) = line.split_once('=') {
            current.insert(key.to_owned(), value.trim().to_owned());
        }
    }
    if !current.is_empty() {
        blocks.push(current);
    }
    blocks
}

/// Parses a systemd timestamp to Unix seconds. The `@seconds` form of `--timestamp=unix` is
/// exact. The default form is only accepted in UTC, because other time zone abbreviations are
/// ambiguous and a guessed time is worse than none.
pub(super) fn parse_timestamp(value: &str) -> Option<i64> {
    if let Some(seconds) = value.strip_prefix('@') {
        return seconds.split('.').next()?.parse().ok().filter(|s| *s > 0);
    }
    let mut parts = value.split_whitespace();
    let (_weekday, date, clock, zone) =
        (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    if !matches!(zone, "UTC" | "GMT") || parts.next().is_some() {
        return None;
    }
    let mut date = date.split('-');
    let (year, month, day) = (date.next()?, date.next()?, date.next()?);
    let mut clock = clock.split(':');
    let (hour, minute, second) = (clock.next()?, clock.next()?, clock.next()?);
    let date = Date::from_calendar_date(
        year.parse().ok()?,
        Month::try_from(month.parse::<u8>().ok()?).ok()?,
        day.parse().ok()?,
    )
    .ok()?;
    let time = Time::from_hms(
        hour.parse().ok()?,
        minute.parse().ok()?,
        second.parse().ok()?,
    )
    .ok()?;
    Some(
        PrimitiveDateTime::new(date, time)
            .assume_utc()
            .unix_timestamp(),
    )
}

/// Joins the listing with the properties of its units. A unit that recovered between the two
/// calls, or that is no longer failed, is dropped.
pub(super) fn units(listed: &[Listed], shown: &[Properties]) -> Vec<Unit> {
    listed
        .iter()
        .filter_map(|entry| {
            let properties = shown
                .iter()
                .find(|properties| properties.get("Id").is_some_and(|id| *id == entry.name))?;
            let active = properties.get("ActiveState")?.as_str();
            let state = match (active, properties.get("SubState").map(String::as_str)) {
                (FAILED, _) => UnitState::Failed,
                ("activating", Some(RESTARTING)) => UnitState::Restarting,
                _ => return None,
            };
            let result = properties
                .get("Result")
                .filter(|result| !result.is_empty() && *result != "success")
                .cloned();
            let status = properties
                .get("ExecMainStatus")
                .and_then(|status| status.parse::<i64>().ok());
            let code = properties.get("ExecMainCode").map(String::as_str);
            Some(Unit {
                name: entry.name.clone(),
                display_name: None,
                state,
                exit_code: status.filter(|_| result.as_deref() == Some("exit-code")),
                signal: status.filter(|_| matches!(code, Some(KILLED | DUMPED))),
                result,
                since: properties
                    .get("StateChangeTimestamp")
                    .map(String::as_str)
                    .and_then(parse_timestamp)
                    .and_then(since),
            })
        })
        .collect()
}

/// Builds the report from the two command outputs.
pub(super) fn assemble(list: &str, show: &str) -> Report {
    let mut listed = parse_list(list);
    listed.truncate(MAX_SHOWN);
    report(Manager::Systemd, units(&listed, &parse_show(show)))
}

#[cfg(target_os = "linux")]
fn systemctl() -> &'static str {
    SYSTEMCTL
        .into_iter()
        .find(|path| Path::new(path).exists())
        .unwrap_or("systemctl")
}

#[cfg(target_os = "linux")]
fn run(arguments: &[&str], timeout: Duration) -> Result<Vec<u8>, Unreadable> {
    probe_detailed(systemctl(), arguments, timeout, false, |status| status == 0)
        .map(|probed| probed.output)
        .map_err(Unreadable::from)
}

#[cfg(target_os = "linux")]
fn show(names: &[&str], option: Option<&str>, timeout: Duration) -> Result<Vec<u8>, Unreadable> {
    let mut arguments = vec!["show", "--no-pager", SHOW_PROPERTIES];
    arguments.extend(option);
    arguments.extend(names);
    run(&arguments, timeout)
}

/// Reads the failed and restarting units. A machine that was not booted with systemd is
/// `Unsupported`.
#[cfg(target_os = "linux")]
pub(super) fn read(timeout: Duration) -> Result<Report, Unreadable> {
    if !Path::new(BOOTED_MARKER).exists() {
        return Err(Unreadable::Unsupported);
    }
    let list = run(
        &[
            "list-units",
            "--all",
            "--plain",
            "--no-legend",
            "--no-pager",
            "--full",
        ],
        timeout,
    )?;
    let listed = parse_list(&String::from_utf8_lossy(&list));
    if listed.is_empty() {
        return Ok(report(Manager::Systemd, Vec::new()));
    }
    let names: Vec<&str> = listed
        .iter()
        .take(MAX_SHOWN)
        .map(|entry| entry.name.as_str())
        .collect();
    let shown = match show(&names, Some("--timestamp=unix"), timeout) {
        Err(Unreadable::Failed) => show(&names, None, timeout)?,
        other => other?,
    };
    Ok(assemble(
        &String::from_utf8_lossy(&list),
        &String::from_utf8_lossy(&shown),
    ))
}
