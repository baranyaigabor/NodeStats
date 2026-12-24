//! Linux startup items reader: systemd system/user units and XDG autostart `.desktop` files.

#[cfg(target_os = "linux")]
use super::Collected;
use super::{StartupItemKind, StartupItemScope, build_item};
#[cfg(target_os = "linux")]
use crate::platform::probe_detailed;
use std::collections::BTreeMap;
#[cfg(target_os = "linux")]
use std::{env, fs, path::Path, time::Duration};

#[cfg(target_os = "linux")]
const BOOTED_MARKER: &str = "/run/systemd/system";
#[cfg(target_os = "linux")]
const SYSTEMCTL: [&str; 2] = ["/usr/bin/systemctl", "/bin/systemctl"];

/// Parsed row from `systemctl list-unit-files`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct UnitFileRow {
    pub(super) name: String,
    pub(super) state: String,
}

/// Parsed row from `systemctl list-units`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ActiveUnitRow {
    pub(super) name: String,
    pub(super) active: String,
}

/// Parsed fields of an XDG autostart `.desktop` file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct DesktopEntry {
    pub(super) name: String,
    pub(super) exec: Option<String>,
    pub(super) enabled: bool,
}

/// Parses `systemctl list-unit-files --plain --no-legend --no-pager` output.
pub(super) fn parse_unit_files(text: &str) -> Vec<UnitFileRow> {
    text.lines()
        .filter_map(|line| {
            let mut cols = line.split_whitespace();
            let name = cols.next()?;
            let state = cols.next()?;
            if !name.contains('.') || name.contains("@.") {
                return None;
            }
            Some(UnitFileRow {
                name: name.to_owned(),
                state: state.to_owned(),
            })
        })
        .collect()
}

/// Parses `systemctl list-units --all --plain --no-legend --no-pager` output.
pub(super) fn parse_active_units(text: &str) -> BTreeMap<String, ActiveUnitRow> {
    let mut map = BTreeMap::new();
    for line in text.lines() {
        let mut cols = line
            .split_whitespace()
            .skip_while(|col| !col.chars().any(|c| c.is_ascii_alphanumeric()));
        let (Some(name), Some(_load), Some(active)) = (cols.next(), cols.next(), cols.next())
        else {
            continue;
        };
        if !name.contains('.') {
            continue;
        }
        map.insert(
            name.to_owned(),
            ActiveUnitRow {
                name: name.to_owned(),
                active: active.to_owned(),
            },
        );
    }
    map
}

/// Whether a systemd unit file state counts as enabled.
pub(super) fn unit_state_enabled(state: &str) -> bool {
    matches!(state, "enabled" | "enabled-runtime" | "alias")
}

/// Parses `MainPID` map from `systemctl show --property=Id,MainPID` output.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn parse_show_pids(text: &str) -> BTreeMap<String, u32> {
    let mut map = BTreeMap::new();
    let mut id: Option<String> = None;
    let mut pid: Option<u32> = None;
    let flush =
        |map: &mut BTreeMap<String, u32>, id: &mut Option<String>, pid: &mut Option<u32>| {
            if let (Some(name), Some(p)) = (id.take(), pid.take())
                && p > 0
            {
                map.insert(name, p);
            } else {
                id.take();
                pid.take();
            }
        };
    for line in text.lines() {
        if line.trim().is_empty() {
            flush(&mut map, &mut id, &mut pid);
        } else if let Some((key, value)) = line.split_once('=') {
            match key {
                "Id" => id = Some(value.trim().to_owned()),
                "MainPID" => pid = value.trim().parse::<u32>().ok(),
                _ => {}
            }
        }
    }
    flush(&mut map, &mut id, &mut pid);
    map
}

/// Assembles systemd startup items from unit-file, active-unit, and optional PID listings.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn assemble_systemd(
    unit_files: &[UnitFileRow],
    active: &BTreeMap<String, ActiveUnitRow>,
    pids: &BTreeMap<String, u32>,
    scope: StartupItemScope,
    is_local: bool,
) -> Vec<super::StartupItem> {
    let scope_prefix = match scope {
        StartupItemScope::User => "user:",
        StartupItemScope::System => "system:",
    };
    unit_files
        .iter()
        .filter(|row| {
            matches!(
                row.state.as_str(),
                "enabled" | "enabled-runtime" | "disabled" | "masked"
            )
        })
        .map(|row| {
            let enabled = unit_state_enabled(&row.state);
            let running = active
                .get(&row.name)
                .is_some_and(|u| u.active == "active" || u.active == "activating");
            let pid = if running {
                pids.get(&row.name).copied()
            } else {
                None
            };
            let stable_key = format!("{scope_prefix}{}", row.name);
            build_item(
                StartupItemKind::SystemdUnit,
                scope,
                &stable_key,
                &row.name,
                None,
                None,
                enabled,
                running,
                pid,
                is_local,
            )
        })
        .collect()
}

/// Parses an XDG autostart `.desktop` file. Returns `None` if it has no `[Desktop Entry]` or is
/// not an `Application`.
pub(super) fn parse_desktop_entry(text: &str, fallback_name: &str) -> Option<DesktopEntry> {
    let mut in_section = false;
    let mut entry_type: Option<String> = None;
    let mut name: Option<String> = None;
    let mut exec: Option<String> = None;
    let mut hidden = false;
    let mut gnome_enabled: Option<bool> = None;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_section = line == "[Desktop Entry]";
            continue;
        }
        if !in_section {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        match key {
            "Type" => entry_type = Some(value.to_owned()),
            "Name" => name = Some(value.to_owned()),
            "Exec" => exec = first_exec_token(value),
            "Hidden" => hidden = value.eq_ignore_ascii_case("true"),
            "X-GNOME-Autostart-enabled" => {
                gnome_enabled = if value.eq_ignore_ascii_case("false") {
                    Some(false)
                } else if value.eq_ignore_ascii_case("true") {
                    Some(true)
                } else {
                    None
                };
            }
            _ => {}
        }
    }

    if entry_type.as_deref().is_some_and(|t| t != "Application") {
        return None;
    }
    let resolved_name = name
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_name.to_owned());
    if resolved_name.is_empty() {
        return None;
    }
    let enabled = !hidden && gnome_enabled.unwrap_or(true);
    Some(DesktopEntry {
        name: resolved_name,
        exec,
        enabled,
    })
}

fn first_exec_token(exec: &str) -> Option<String> {
    let trimmed = exec.trim();
    if trimmed.is_empty() {
        return None;
    }
    let token = if let Some(rest) = trimmed.strip_prefix('"') {
        rest.split('"').next()?
    } else {
        trimmed.split_whitespace().next()?
    };
    (!token.is_empty()).then(|| token.to_owned())
}

#[cfg(target_os = "linux")]
fn systemctl() -> &'static str {
    SYSTEMCTL
        .into_iter()
        .find(|path| Path::new(path).exists())
        .unwrap_or("systemctl")
}

#[cfg(target_os = "linux")]
fn read_systemd_scope(user: bool, timeout: Duration, is_local: bool, collected: &mut Collected) {
    let (scope, label) = if user {
        (StartupItemScope::User, "systemd user units")
    } else {
        (StartupItemScope::System, "systemd system units")
    };
    let mut file_args = Vec::new();
    if user {
        file_args.push("--user");
    }
    file_args.extend([
        "list-unit-files",
        "--plain",
        "--no-legend",
        "--no-pager",
        "--type=service,timer,socket,path",
    ]);
    let Ok(unit_files_out) = probe_detailed(systemctl(), &file_args, timeout, false, |s| s == 0)
    else {
        collected
            .partial_reasons
            .insert(format!("Could not read {label}"));
        return;
    };
    let unit_files = parse_unit_files(&String::from_utf8_lossy(&unit_files_out.output));

    let mut active_args = Vec::new();
    if user {
        active_args.push("--user");
    }
    active_args.extend([
        "list-units",
        "--all",
        "--plain",
        "--no-legend",
        "--no-pager",
        "--type=service,timer,socket,path",
    ]);
    let active = match probe_detailed(systemctl(), &active_args, timeout, false, |s| s == 0) {
        Ok(probed) => parse_active_units(&String::from_utf8_lossy(&probed.output)),
        Err(_) => {
            collected
                .partial_reasons
                .insert(format!("Could not read active states for {label}"));
            BTreeMap::new()
        }
    };

    let running_names: Vec<&str> = active
        .values()
        .filter(|u| u.active == "active")
        .map(|u| u.name.as_str())
        .take(200)
        .collect();
    let pids = if running_names.is_empty() {
        BTreeMap::new()
    } else {
        let mut show_args = Vec::new();
        if user {
            show_args.push("--user");
        }
        show_args.extend(["show", "--no-pager", "--property=Id,MainPID"]);
        show_args.extend(running_names);
        match probe_detailed(systemctl(), &show_args, timeout, false, |s| s == 0) {
            Ok(probed) => parse_show_pids(&String::from_utf8_lossy(&probed.output)),
            Err(_) => BTreeMap::new(),
        }
    };

    collected.items.extend(assemble_systemd(
        &unit_files,
        &active,
        &pids,
        scope,
        is_local,
    ));
}

#[cfg(target_os = "linux")]
fn read_xdg_dir(
    dir: &Path,
    display_dir: &str,
    scope: StartupItemScope,
    is_local: bool,
    collected: &mut Collected,
) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
        Err(_) => {
            collected
                .partial_reasons
                .insert(format!("Could not read {display_dir}"));
            return;
        }
    };
    let mut unreadable = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("desktop") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            unreadable += 1;
            continue;
        };
        let Some(stem) = path.file_stem().map(|s| s.to_string_lossy().into_owned()) else {
            continue;
        };
        let Some(parsed) = parse_desktop_entry(&text, &stem) else {
            continue;
        };
        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or(stem);
        let stable_key = format!(
            "{}:{}",
            if scope == StartupItemScope::User {
                "user"
            } else {
                "system"
            },
            file_name
        );
        collected.items.push(build_item(
            StartupItemKind::XdgAutostart,
            scope,
            &stable_key,
            &parsed.name,
            None,
            parsed.exec.as_deref(),
            parsed.enabled,
            false,
            None,
            is_local,
        ));
    }
    if unreadable > 0 {
        collected.partial_reasons.insert(format!(
            "Could not read {unreadable} desktop file(s) in {display_dir}"
        ));
    }
}

/// Reads Linux systemd units (system and user) and XDG autostart entries.
#[cfg(target_os = "linux")]
pub(super) fn collect(timeout: Duration, is_local: bool) -> Collected {
    let mut collected = Collected::default();
    if Path::new(BOOTED_MARKER).exists() {
        read_systemd_scope(false, timeout, is_local, &mut collected);
        read_systemd_scope(true, timeout, is_local, &mut collected);
    } else {
        collected
            .partial_reasons
            .insert("Host was not booted with systemd".to_owned());
    }

    if let Some(config_dir) = env::var_os("XDG_CONFIG_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::home_dir().map(|h| h.join(".config")))
    {
        read_xdg_dir(
            &config_dir.join("autostart"),
            "~/.config/autostart",
            StartupItemScope::User,
            is_local,
            &mut collected,
        );
    }
    read_xdg_dir(
        Path::new("/etc/xdg/autostart"),
        "/etc/xdg/autostart",
        StartupItemScope::System,
        is_local,
        &mut collected,
    );
    collected
}
