//! macOS startup items reader: LaunchAgents, LaunchDaemons, disabled overrides and running PIDs.
//!
//! No root privileges are required. Sources that cannot be read are recorded in `partialReasons`
//! instead of failing the whole section.

#[cfg(target_os = "macos")]
use super::{ActionOutcome, ActionTarget, Collected, StartupItem};
use super::{StartupItemAction, StartupItemKind, StartupItemScope, build_item};
#[cfg(target_os = "macos")]
use crate::platform::probe_detailed;
use std::collections::BTreeMap;
#[cfg(target_os = "macos")]
use std::{fs, path::Path, time::Duration};

#[cfg(target_os = "macos")]
const LAUNCHCTL: &str = "/bin/launchctl";

/// Parsed fields of a single launchd plist.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PlistEntry {
    pub(super) label: String,
    pub(super) program: Option<String>,
    pub(super) disabled: bool,
}

/// Parses `launchctl print-disabled <domain>` output into `label -> is_disabled`.
///
/// Handles both modern (`"label" => disabled` / `=> enabled`) and older (`=> true` / `=> false`)
/// output styles.
pub(super) fn parse_print_disabled(text: &str) -> BTreeMap<String, bool> {
    let mut map = BTreeMap::new();
    for line in text.lines() {
        let Some((raw_label, raw_state)) = line.split_once("=>") else {
            continue;
        };
        let label = raw_label.trim().trim_matches('"').trim();
        if label.is_empty() {
            continue;
        }
        let state = raw_state
            .trim()
            .trim_end_matches(';')
            .trim()
            .to_ascii_lowercase();
        let disabled = match state.as_str() {
            "disabled" | "true" | "1" => true,
            "enabled" | "false" | "0" => false,
            _ => continue,
        };
        map.insert(label.to_owned(), disabled);
    }
    map
}

/// Parses `launchctl list` output into `label -> Option<pid>`.
pub(super) fn parse_launchctl_list(text: &str) -> BTreeMap<String, Option<u32>> {
    let mut map = BTreeMap::new();
    for line in text.lines() {
        let mut columns = line.split('\t');
        let (Some(raw_pid), Some(_status), Some(raw_label)) =
            (columns.next(), columns.next(), columns.next())
        else {
            continue;
        };
        let label = raw_label.trim();
        if label.is_empty() || label == "Label" || columns.next().is_some() {
            continue;
        }
        let pid_text = raw_pid.trim();
        let pid = if pid_text == "-" {
            None
        } else {
            pid_text.parse::<u32>().ok().filter(|p| *p > 0)
        };
        map.insert(label.to_owned(), pid);
    }
    map
}

/// Derives a publisher string from a reverse-DNS launchd label when it has at least 3 segments.
pub(super) fn publisher_from_label(label: &str) -> Option<String> {
    let parts: Vec<&str> = label.split('.').filter(|s| !s.is_empty()).collect();
    if parts.len() >= 3 {
        Some(format!("{}.{}", parts[0], parts[1]))
    } else {
        None
    }
}

/// Builds a [`StartupItem`] from parsed plist metadata, disabled override map, and running map.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) fn assemble_item(
    entry: &PlistEntry,
    kind: StartupItemKind,
    scope: StartupItemScope,
    disabled_overrides: &BTreeMap<String, bool>,
    running_map: &BTreeMap<String, Option<u32>>,
    is_local: bool,
) -> super::StartupItem {
    let enabled = match disabled_overrides.get(&entry.label) {
        Some(&is_disabled) => !is_disabled,
        None => !entry.disabled,
    };
    let pid = running_map.get(&entry.label).copied().flatten();
    let running = pid.is_some();
    let publisher = publisher_from_label(&entry.label);
    build_item(
        kind,
        scope,
        &entry.label,
        &entry.label,
        publisher.as_deref(),
        entry.program.as_deref(),
        enabled,
        running,
        pid,
        is_local,
    )
}

/// Extracts a [`PlistEntry`] from a parsed `plist::Value`.
#[cfg(target_os = "macos")]
pub(super) fn parse_plist_value(value: &plist::Value, fallback_label: &str) -> Option<PlistEntry> {
    let dict = value.as_dictionary()?;
    let label = dict
        .get("Label")
        .and_then(plist::Value::as_string)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_label)
        .to_owned();
    if label.is_empty() {
        return None;
    }
    let program = dict
        .get("Program")
        .and_then(plist::Value::as_string)
        .map(str::to_owned)
        .or_else(|| {
            dict.get("ProgramArguments")
                .and_then(plist::Value::as_array)
                .and_then(|args| args.first())
                .and_then(plist::Value::as_string)
                .map(str::to_owned)
        });
    let disabled = dict
        .get("Disabled")
        .and_then(plist::Value::as_boolean)
        .unwrap_or(false);
    Some(PlistEntry {
        label,
        program,
        disabled,
    })
}

/// Reads a single plist file from disk.
#[cfg(target_os = "macos")]
fn read_plist_file(path: &Path) -> Option<PlistEntry> {
    let fallback_label = path.file_stem()?.to_string_lossy();
    let value = plist::Value::from_file(path).ok()?;
    parse_plist_value(&value, &fallback_label)
}

#[cfg(target_os = "macos")]
struct LaunchdDir<'a> {
    dir: &'a Path,
    display_dir: &'a str,
    kind: StartupItemKind,
    scope: StartupItemScope,
    disabled_overrides: &'a BTreeMap<String, bool>,
}

#[cfg(target_os = "macos")]
fn read_launchd_dir(
    source: LaunchdDir<'_>,
    running_map: &BTreeMap<String, Option<u32>>,
    is_local: bool,
    collected: &mut Collected,
) -> Vec<StartupItem> {
    let entries = match fs::read_dir(source.dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(_) => {
            collected
                .partial_reasons
                .insert(format!("Could not read {}", source.display_dir));
            return Vec::new();
        }
    };
    let mut items = Vec::new();
    let mut unreadable_count = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("plist") {
            continue;
        }
        match read_plist_file(&path) {
            Some(parsed) => {
                let item = assemble_item(
                    &parsed,
                    source.kind,
                    source.scope,
                    source.disabled_overrides,
                    running_map,
                    is_local,
                );
                if source.scope == StartupItemScope::User
                    && source.kind == StartupItemKind::LaunchAgent
                {
                    collected.targets.insert(
                        item.id.clone(),
                        ActionTarget::MacosLaunchd {
                            label: parsed.label.clone(),
                        },
                    );
                }
                items.push(item);
            }
            None => unreadable_count += 1,
        }
    }
    if unreadable_count > 0 {
        collected.partial_reasons.insert(format!(
            "Could not parse {unreadable_count} plist file(s) in {}",
            source.display_dir
        ));
    }
    items
}

#[cfg(target_os = "macos")]
fn read_disabled_domain(domain: &str, timeout: Duration) -> Option<BTreeMap<String, bool>> {
    let probed = probe_detailed(
        LAUNCHCTL,
        &["print-disabled", domain],
        timeout,
        false,
        |status| status == 0,
    )
    .ok()?;
    Some(parse_print_disabled(&String::from_utf8_lossy(
        &probed.output,
    )))
}

#[cfg(target_os = "macos")]
fn read_running(timeout: Duration) -> Option<BTreeMap<String, Option<u32>>> {
    let probed = probe_detailed(LAUNCHCTL, &["list"], timeout, false, |status| status == 0).ok()?;
    Some(parse_launchctl_list(&String::from_utf8_lossy(
        &probed.output,
    )))
}

/// Builds candidate `launchctl` argument lists for a user-domain LaunchAgent action.
///
/// Prefers `gui/<uid>` and falls back to `user/<uid>` for headless sessions.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) fn launchctl_action_specs(
    uid: u32,
    label: &str,
    action: StartupItemAction,
) -> Vec<Vec<String>> {
    let domains = [format!("gui/{uid}/{label}"), format!("user/{uid}/{label}")];
    domains
        .into_iter()
        .map(|target| match action {
            StartupItemAction::Enable => vec!["enable".to_owned(), target],
            StartupItemAction::Disable => vec!["disable".to_owned(), target],
            StartupItemAction::Start => vec!["kickstart".to_owned(), target],
            StartupItemAction::Stop => vec!["kill".to_owned(), "SIGTERM".to_owned(), target],
            StartupItemAction::Restart => vec!["kickstart".to_owned(), "-k".to_owned(), target],
        })
        .collect()
}

/// Runs a user-domain `launchctl` mutation without modifying plists or requesting elevation.
#[cfg(target_os = "macos")]
pub(super) fn execute_action(
    target: &ActionTarget,
    action: StartupItemAction,
    timeout: Duration,
) -> ActionOutcome {
    let ActionTarget::MacosLaunchd { label } = target else {
        return ActionOutcome::Denied("Needs administrator rights".to_owned());
    };
    let uid = unsafe { libc::getuid() };
    let specs = launchctl_action_specs(uid, label, action);
    let mut last_error = String::new();
    for args in specs {
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        match probe_detailed(LAUNCHCTL, &arg_refs, timeout, false, |status| status == 0) {
            Ok(_) => return ActionOutcome::Ok,
            Err(error) => last_error = format!("launchctl failed: {error:?}"),
        }
    }
    ActionOutcome::Failed(if last_error.is_empty() {
        "launchctl refused the requested action".to_owned()
    } else {
        last_error
    })
}

/// Reads macOS LaunchAgents, LaunchDaemons, disabled overrides and running jobs without root.
#[cfg(target_os = "macos")]
pub(super) fn collect(timeout: Duration, is_local: bool) -> Collected {
    let mut collected = Collected::default();
    let uid = unsafe { libc::getuid() };
    let user_disabled = read_disabled_domain(&format!("gui/{uid}"), timeout)
        .or_else(|| read_disabled_domain(&format!("user/{uid}"), timeout))
        .unwrap_or_else(|| {
            collected
                .partial_reasons
                .insert("Could not read disabled overrides for user domain".to_owned());
            BTreeMap::new()
        });
    let system_disabled = read_disabled_domain("system", timeout).unwrap_or_else(|| {
        collected
            .partial_reasons
            .insert("Could not read disabled overrides for system domain".to_owned());
        BTreeMap::new()
    });
    let running_map = read_running(timeout).unwrap_or_else(|| {
        collected
            .partial_reasons
            .insert("Could not read running launchd jobs".to_owned());
        BTreeMap::new()
    });

    if let Some(home) = dirs::home_dir() {
        let user_agents_dir = home.join("Library").join("LaunchAgents");
        let items = read_launchd_dir(
            LaunchdDir {
                dir: &user_agents_dir,
                display_dir: "~/Library/LaunchAgents",
                kind: StartupItemKind::LaunchAgent,
                scope: StartupItemScope::User,
                disabled_overrides: &user_disabled,
            },
            &running_map,
            is_local,
            &mut collected,
        );
        collected.items.extend(items);
    } else {
        collected
            .partial_reasons
            .insert("Could not determine home directory for ~/Library/LaunchAgents".to_owned());
    }

    for (dir, kind, scope, disabled_map) in [
        (
            "/Library/LaunchAgents",
            StartupItemKind::LaunchAgent,
            StartupItemScope::System,
            &system_disabled,
        ),
        (
            "/Library/LaunchDaemons",
            StartupItemKind::LaunchDaemon,
            StartupItemScope::System,
            &system_disabled,
        ),
    ] {
        let items = read_launchd_dir(
            LaunchdDir {
                dir: Path::new(dir),
                display_dir: dir,
                kind,
                scope,
                disabled_overrides: disabled_map,
            },
            &running_map,
            is_local,
            &mut collected,
        );
        collected.items.extend(items);
    }

    collected
}
