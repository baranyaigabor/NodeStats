//! The `startupItems` section: launch agents/daemons, systemd units, XDG autostart entries,
//! Windows Run keys, Startup folders, automatic services, and logon scheduled tasks.
//!
//! It is a slow tier section, delivered on change, and gated by the `startupInventory` read
//! capability (`allow_startup_inventory`). Reading never requests elevation. Changing user-scope
//! items requires the `serviceControl` write capability (`allow_service_control`), blocked in
//! read-only mode. Items are switched on/off (or services started/stopped/restarted), never
//! deleted, and protected or system-scoped items remain read-only with a clear `changeReason`.
//! Unreadable sources are listed in `partialReasons`.

#[cfg(any(target_os = "linux", test))]
mod linux;
#[cfg(any(target_os = "macos", test))]
mod macos;
#[cfg(test)]
mod tests;
#[cfg(any(target_os = "windows", test))]
mod windows;

use crate::{
    policy::{Authority, Capability, EntryPoint, PolicyHandle},
    scheduler::{Context, Grant, Tier},
    section_wire::{bounded_text, fit_entries, short_hash},
    sections::{Delivery, SectionProvider},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

/// The section name used in a sample.
pub(crate) const SECTION: &str = "startupItems";
/// Maximum number of startup items included in one report.
pub(crate) const MAX_ITEMS: usize = 512;
const REFRESH: Duration = Duration::from_secs(3600);
#[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
const COMMAND_TIMEOUT: Duration = if cfg!(windows) {
    Duration::from_secs(30)
} else {
    Duration::from_secs(8)
};
const MAX_NAME_CHARS: usize = 256;
const MAX_PUBLISHER_CHARS: usize = 256;
const MAX_PATH_CHARS: usize = 1024;
const MAX_REASON_CHARS: usize = 256;
const MAX_PARTIAL_REASONS: usize = 64;

/// Platform mechanism that owns a startup item.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum StartupItemKind {
    LaunchAgent,
    LaunchDaemon,
    SystemdUnit,
    XdgAutostart,
    RegistryRun,
    StartupFolder,
    WindowsService,
    ScheduledTask,
}

impl StartupItemKind {
    const fn slug(self) -> &'static str {
        match self {
            Self::LaunchAgent => "launchAgent",
            Self::LaunchDaemon => "launchDaemon",
            Self::SystemdUnit => "systemdUnit",
            Self::XdgAutostart => "xdgAutostart",
            Self::RegistryRun => "registryRun",
            Self::StartupFolder => "startupFolder",
            Self::WindowsService => "windowsService",
            Self::ScheduledTask => "scheduledTask",
        }
    }
}

/// Whether an item belongs to the current user or the whole machine.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum StartupItemScope {
    User,
    System,
}

/// One startup item or service in the `startupItems` section.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartupItem {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) kind: StartupItemKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) publisher: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) path: Option<String>,
    pub(crate) scope: StartupItemScope,
    pub(crate) enabled: bool,
    pub(crate) running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) pid: Option<u32>,
    pub(crate) changeable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) change_reason: Option<String>,
}

/// Allowed mutations for `startupItemAction`. Items are never deleted.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum StartupItemAction {
    Enable,
    Disable,
    Start,
    Stop,
    Restart,
}

impl StartupItemAction {
    pub(crate) const fn is_service_lifecycle(self) -> bool {
        matches!(self, Self::Start | Self::Stop | Self::Restart)
    }
}

/// Request arguments for `startupItemAction` / `LocalCommand::StartupItemAction`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartupItemActionCommand {
    pub(crate) id: String,
    pub(crate) action: StartupItemAction,
}

/// Live state observed by re-reading the startup item after executing an action.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ObservedStartupState {
    pub(crate) enabled: bool,
    pub(crate) running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) pid: Option<u32>,
}

/// Typed result returned by `startupItemAction`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartupItemActionResult {
    pub(crate) status: &'static str,
    pub(crate) item_id: String,
    pub(crate) action: StartupItemAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) observed: Option<ObservedStartupState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
}

/// Platform-internal handle resolved from a fresh scan right before acting.
#[allow(dead_code)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ActionTarget {
    MacosLaunchd { label: String },
    LinuxSystemd { unit: String, user: bool },
    LinuxXdg { path: PathBuf },
    WindowsRegistryRun { name: String },
    WindowsStartupFolder { filename: String },
    None,
}

impl ActionTarget {
    fn stable_key<'a>(&'a self, fallback: &'a str) -> &'a str {
        match self {
            Self::MacosLaunchd { label } => label.as_str(),
            Self::LinuxSystemd { unit, .. } => unit.as_str(),
            Self::LinuxXdg { path } => path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(fallback),
            Self::WindowsRegistryRun { name } => name.as_str(),
            Self::WindowsStartupFolder { filename } => filename.as_str(),
            Self::None => fallback,
        }
    }
}

/// Outcome of a platform-specific startup item mutation before post-action re-read.
#[allow(dead_code)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ActionOutcome {
    Ok,
    NotSupported(String),
    Denied(String),
    Failed(String),
}

/// What a platform reader discovered.
#[derive(Debug, Default)]
pub(crate) struct Collected {
    pub(crate) items: Vec<StartupItem>,
    pub(crate) partial_reasons: BTreeSet<String>,
    pub(crate) targets: BTreeMap<String, ActionTarget>,
}

/// Builds a deterministic item ID from kind, scope and a platform-stable key.
pub(crate) fn item_id(kind: StartupItemKind, scope: StartupItemScope, stable_key: &str) -> String {
    let scope_str = match scope {
        StartupItemScope::User => "user",
        StartupItemScope::System => "system",
    };
    let identity = format!("{}\0{}\0{}", kind.slug(), scope_str, stable_key);
    format!("{}:{}", kind.slug(), short_hash(identity.as_bytes(), 8))
}

/// Clean optional text field to bounded length, returning `None` when empty.
pub(crate) fn clean_opt(value: Option<&str>, max_chars: usize) -> Option<String> {
    value
        .map(|text| bounded_text(text, max_chars))
        .filter(|text| !text.is_empty())
}

const WINDOWS_CORE_SERVICES: &[&str] = &[
    "bfe",
    "brokerinfrastructure",
    "coremessagingregistrar",
    "cryptsvc",
    "dcomlaunch",
    "dhcp",
    "dnscache",
    "eventlog",
    "gpsvc",
    "keyiso",
    "lanmanserver",
    "lanmanworkstation",
    "lsm",
    "mpssvc",
    "netlogon",
    "plugplay",
    "power",
    "profsvc",
    "rpcss",
    "samss",
    "schedule",
    "systemeventsbroker",
    "termservice",
    "trustedinstaller",
    "usosvc",
    "vaultsvc",
    "w32time",
    "windefend",
    "winmgmt",
    "wuauserv",
];

const REMOTE_CRITICAL_UNITS: &[&str] = &[
    "com.apple.alf",
    "com.openssh.sshd",
    "bfe",
    "dhcp",
    "dhcpcd",
    "dnscache",
    "firewalld",
    "ip6tables",
    "iphlpsvc",
    "iptables",
    "mpssvc",
    "netman",
    "netplan",
    "netprofm",
    "network",
    "networking",
    "networkmanager",
    "nftables",
    "nlasvc",
    "openssh-server",
    "pf",
    "ssh",
    "sshd",
    "sshd-keygen",
    "systemd-networkd",
    "ufw",
    "wicked",
];

/// Classifies whether an item may be changed in principle and returns the refusal reason if not.
///
/// Order matters: explicit safety protections (NodeStats itself, OS `/System/*`, Windows core
/// services, and SSH/network/firewall units on remote nodes) are reported ahead of the generic
/// `"Needs administrator rights"` reason for system-scoped items.
pub(crate) fn classify_changeability(
    kind: StartupItemKind,
    scope: StartupItemScope,
    id_or_name: &str,
    display_name: &str,
    path: Option<&str>,
    is_local: bool,
    own_exe: Option<&Path>,
) -> (bool, Option<String>) {
    if is_nodestats_item(id_or_name, display_name, path, own_exe) {
        return (false, Some("Protected: NodeStats itself".to_owned()));
    }
    if is_system_path(path) {
        return (false, Some("Protected: system component".to_owned()));
    }
    if kind == StartupItemKind::WindowsService && is_windows_core_service(id_or_name, path) {
        return (false, Some("Protected: Windows core service".to_owned()));
    }
    if !is_local && is_remote_critical_unit(id_or_name, display_name) {
        return (
            false,
            Some("Protected: remote access or network service".to_owned()),
        );
    }
    if scope == StartupItemScope::System {
        return (false, Some("Needs administrator rights".to_owned()));
    }
    (true, None)
}

fn is_nodestats_item(
    id_or_name: &str,
    display_name: &str,
    path: Option<&str>,
    own_exe: Option<&Path>,
) -> bool {
    let key = id_or_name.to_ascii_lowercase();
    let name = display_name.to_ascii_lowercase();
    let key_match = key == "nodestats"
        || key.starts_with("nodestats.")
        || key.starts_with("nodestats@")
        || key.starts_with("com.nodestats.")
        || key.starts_with("hu.nodestats.")
        || key.ends_with(".nodestats");
    let name_match = name == "nodestats"
        || name == "nodestats agent"
        || name.starts_with("nodestats ")
        || name.starts_with("nodestats@");
    if key_match || name_match {
        return true;
    }
    if let Some(raw_path) = path {
        let lower = raw_path.replace('\\', "/").to_ascii_lowercase();
        let path_match = lower.contains("/nodestats.app/")
            || lower.ends_with("/nodestats.app")
            || lower.ends_with("/nodestats")
            || lower.ends_with("/nodestats.exe")
            || lower.contains("/nodestats/");
        if path_match {
            return true;
        }
        if let Some(own) = own_exe {
            let own_lower = own
                .to_string_lossy()
                .replace('\\', "/")
                .to_ascii_lowercase();
            if lower == own_lower {
                return true;
            }
        }
    }
    false
}

fn is_system_path(path: Option<&str>) -> bool {
    let Some(raw) = path else {
        return false;
    };
    let trimmed = raw.trim();
    trimmed == "/System" || trimmed.starts_with("/System/")
}

fn is_windows_core_service(service_name: &str, path: Option<&str>) -> bool {
    let name = service_name.trim().to_ascii_lowercase();
    if WINDOWS_CORE_SERVICES.contains(&name.as_str()) {
        return true;
    }
    if let Some(raw) = path {
        let normalized = raw
            .trim_matches('"')
            .replace('/', "\\")
            .to_ascii_lowercase();
        let stripped = normalized.strip_prefix(r"\\?\").unwrap_or(&normalized);
        if stripped.contains(r"\windows\system32\")
            && (stripped.contains("svchost.exe")
                || stripped.contains("lsass.exe")
                || stripped.contains("wininit.exe")
                || stripped.contains("csrss.exe")
                || stripped.contains("services.exe"))
        {
            return true;
        }
    }
    false
}

fn strip_unit_suffix(name: &str) -> &str {
    for suffix in [".service", ".socket", ".target", ".path", ".timer"] {
        if let Some(stripped) = name.strip_suffix(suffix) {
            return stripped;
        }
    }
    name
}

fn is_remote_critical_unit(id_or_name: &str, display_name: &str) -> bool {
    for candidate in [id_or_name, display_name] {
        let lower = candidate.trim().to_ascii_lowercase();
        let base = strip_unit_suffix(&lower);
        if REMOTE_CRITICAL_UNITS.contains(&lower.as_str())
            || REMOTE_CRITICAL_UNITS.contains(&base)
            || base.starts_with("sshd@")
            || base.starts_with("ssh@")
            || base.starts_with("systemd-networkd")
            || base.starts_with("netplan-")
        {
            return true;
        }
    }
    false
}

/// Builds a [`StartupItem`] with bounded text fields and automatic changeability classification.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_item(
    kind: StartupItemKind,
    scope: StartupItemScope,
    stable_key: &str,
    name: &str,
    publisher: Option<&str>,
    path: Option<&str>,
    enabled: bool,
    running: bool,
    pid: Option<u32>,
    is_local: bool,
) -> StartupItem {
    let own_exe: Option<PathBuf> = env::current_exe().ok();
    let cleaned_name = {
        let n = bounded_text(name, MAX_NAME_CHARS);
        if n.is_empty() {
            bounded_text(stable_key, MAX_NAME_CHARS)
        } else {
            n
        }
    };
    let cleaned_path = clean_opt(path, MAX_PATH_CHARS);
    let cleaned_publisher = clean_opt(publisher, MAX_PUBLISHER_CHARS);
    let (changeable, reason) = classify_changeability(
        kind,
        scope,
        stable_key,
        &cleaned_name,
        cleaned_path.as_deref(),
        is_local,
        own_exe.as_deref(),
    );
    StartupItem {
        id: item_id(kind, scope, stable_key),
        name: cleaned_name,
        kind,
        publisher: cleaned_publisher,
        path: cleaned_path,
        scope,
        enabled,
        running,
        pid: pid.filter(|p| *p > 0),
        changeable,
        change_reason: reason.map(|r| bounded_text(&r, MAX_REASON_CHARS)),
    }
}

/// Sorts items canonically and de-duplicates by `id`.
pub(crate) fn finish(mut collected: Collected) -> Collected {
    collected.items.sort_by(|left, right| {
        left.scope
            .cmp(&right.scope)
            .then_with(|| left.kind.cmp(&right.kind))
            .then_with(|| {
                left.name
                    .to_ascii_lowercase()
                    .cmp(&right.name.to_ascii_lowercase())
            })
            .then_with(|| left.name.cmp(&right.name))
            .then_with(|| left.id.cmp(&right.id))
    });
    collected.items.dedup_by(|a, b| a.id == b.id);
    collected
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
    platform: &'static str,
    items: &'a [StartupItem],
    partial_reasons: Vec<String>,
    total: usize,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    truncated: bool,
}

fn render_report(collected: &Collected, shown: usize) -> Option<Value> {
    let truncated = shown < collected.items.len();
    let mut reasons: Vec<String> = collected
        .partial_reasons
        .iter()
        .take(MAX_PARTIAL_REASONS)
        .map(|r| bounded_text(r, MAX_REASON_CHARS))
        .collect();
    if truncated && !reasons.iter().any(|r| r == "truncated") && reasons.len() < MAX_PARTIAL_REASONS
    {
        reasons.push("truncated".to_owned());
    }
    serde_json::to_value(Report {
        platform: std::env::consts::OS,
        items: &collected.items[..shown],
        partial_reasons: reasons,
        total: collected.items.len(),
        truncated,
    })
    .ok()
}

/// Renders a finished collection into the section JSON payload, keeping it within the size budget.
pub(crate) fn render(collected: Collected) -> Option<Value> {
    let limit = collected.items.len().min(MAX_ITEMS);
    fit_entries(limit, |shown| render_report(&collected, shown)).map(|(value, _)| value)
}

#[cfg(target_os = "macos")]
fn collect_platform(is_local: bool) -> Collected {
    macos::collect(COMMAND_TIMEOUT, is_local)
}

#[cfg(target_os = "linux")]
fn collect_platform(is_local: bool) -> Collected {
    linux::collect(COMMAND_TIMEOUT, is_local)
}

#[cfg(target_os = "windows")]
fn collect_platform(is_local: bool) -> Collected {
    windows::collect(COMMAND_TIMEOUT, is_local)
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn collect_platform(_is_local: bool) -> Collected {
    let mut collected = Collected::default();
    collected
        .partial_reasons
        .insert("Startup items are not supported on this platform".to_owned());
    collected
}

#[cfg(target_os = "macos")]
fn execute_platform_action(target: &ActionTarget, action: StartupItemAction) -> ActionOutcome {
    macos::execute_action(target, action, COMMAND_TIMEOUT)
}

#[cfg(target_os = "linux")]
fn execute_platform_action(target: &ActionTarget, action: StartupItemAction) -> ActionOutcome {
    linux::execute_action(target, action, COMMAND_TIMEOUT)
}

#[cfg(target_os = "windows")]
fn execute_platform_action(target: &ActionTarget, action: StartupItemAction) -> ActionOutcome {
    windows::execute_action(target, action, COMMAND_TIMEOUT)
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn execute_platform_action(_target: &ActionTarget, _action: StartupItemAction) -> ActionOutcome {
    ActionOutcome::NotSupported(
        "Startup item actions are not supported on this platform".to_owned(),
    )
}

fn is_service_kind(kind: StartupItemKind) -> bool {
    matches!(
        kind,
        StartupItemKind::LaunchAgent
            | StartupItemKind::LaunchDaemon
            | StartupItemKind::SystemdUnit
            | StartupItemKind::WindowsService
    )
}

fn action_result(
    status: &'static str,
    command: &StartupItemActionCommand,
    observed: Option<ObservedStartupState>,
    reason: Option<String>,
) -> StartupItemActionResult {
    StartupItemActionResult {
        status,
        item_id: command.id.clone(),
        action: command.action,
        observed,
        reason: reason.map(|text| bounded_text(&text, MAX_REASON_CHARS)),
    }
}

/// Executes a startup item action with injected collection and mutation hooks for tests.
///
/// Always re-authorizes `Capability::ServiceControl`, re-verifies protection rules immediately
/// before acting, never deletes or elevates, and re-reads live state after the mutation so the
/// caller receives what is actually observed on the host.
pub(crate) fn execute_action_with<F, E>(
    command: StartupItemActionCommand,
    authority: &Authority<'_>,
    mut collect_fn: F,
    exec_fn: E,
) -> StartupItemActionResult
where
    F: FnMut(bool) -> Collected,
    E: FnOnce(&StartupItem, &ActionTarget, StartupItemAction) -> ActionOutcome,
{
    if let Err(refusal) = authority.authorize(Capability::ServiceControl, None, None) {
        return action_result("denied", &command, None, Some(refusal.to_string()));
    }
    let is_local = authority.policy.entry_point() == EntryPoint::DesktopLocal;
    let before = collect_fn(is_local);
    let Some(item) = before.items.iter().find(|entry| entry.id == command.id) else {
        return action_result(
            "unavailable",
            &command,
            None,
            Some("Startup item was not found".to_owned()),
        );
    };
    let target = before
        .targets
        .get(&item.id)
        .cloned()
        .unwrap_or(ActionTarget::None);
    let own_exe: Option<PathBuf> = env::current_exe().ok();
    let (changeable, reason) = classify_changeability(
        item.kind,
        item.scope,
        target.stable_key(&item.name),
        &item.name,
        item.path.as_deref(),
        is_local,
        own_exe.as_deref(),
    );
    if !changeable {
        return action_result(
            "denied",
            &command,
            None,
            Some(reason.unwrap_or_else(|| "This startup item cannot be changed".to_owned())),
        );
    }
    if command.action.is_service_lifecycle() && !is_service_kind(item.kind) {
        return action_result(
            "notSupported",
            &command,
            None,
            Some("Start, stop and restart apply only to services".to_owned()),
        );
    }
    match exec_fn(item, &target, command.action) {
        ActionOutcome::Ok => {}
        ActionOutcome::NotSupported(msg) => {
            return action_result("notSupported", &command, None, Some(msg));
        }
        ActionOutcome::Denied(msg) => {
            return action_result("denied", &command, None, Some(msg));
        }
        ActionOutcome::Failed(msg) => {
            return action_result("failed", &command, None, Some(msg));
        }
    }
    let after = collect_fn(is_local);
    let Some(observed_item) = after.items.iter().find(|entry| entry.id == command.id) else {
        return action_result(
            "failed",
            &command,
            None,
            Some("Changed item could not be re-read to verify its new state".to_owned()),
        );
    };
    action_result(
        "done",
        &command,
        Some(ObservedStartupState {
            enabled: observed_item.enabled,
            running: observed_item.running,
            pid: observed_item.pid,
        }),
        None,
    )
}

/// Executes a startup item action against the live operating system.
pub(crate) fn execute_action(
    command: StartupItemActionCommand,
    authority: &Authority<'_>,
) -> StartupItemActionResult {
    execute_action_with(
        command,
        authority,
        collect_platform,
        |_item, target, act| execute_platform_action(target, act),
    )
}

/// Runs a local desktop `startupItemAction` request and shapes the stdout line JSON.
pub(crate) fn run_local_action(
    policy: Arc<PolicyHandle>,
    request_id: &str,
    item_id: &str,
    action: StartupItemAction,
) -> Value {
    let authority = Authority::system(&policy, Duration::ZERO, Duration::from_secs(30));
    let result = execute_action(
        StartupItemActionCommand {
            id: item_id.to_owned(),
            action,
        },
        &authority,
    );
    let mut payload = json!({
        "id": request_id,
        "status": result.status,
        "itemId": result.item_id,
        "action": result.action,
    });
    if let Some(observed) = result.observed {
        payload["observed"] = json!(observed);
    }
    if let Some(reason) = result.reason {
        payload["reason"] = json!(reason);
    }
    payload
}

/// Slow-tier section provider for `startupItems`, gated by `startupInventory`.
pub(crate) struct StartupItems {
    policy: Arc<PolicyHandle>,
    is_local: bool,
}

impl StartupItems {
    /// Creates a provider tied to the live policy.
    pub(crate) fn new(policy: Arc<PolicyHandle>) -> Self {
        let is_local = policy.entry_point() == EntryPoint::DesktopLocal;
        Self { policy, is_local }
    }
}

impl SectionProvider for StartupItems {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Slow
    }

    fn delivery(&self) -> Delivery {
        Delivery::OnChange {
            ignore: &[],
            refresh: REFRESH,
        }
    }

    fn grant(&self) -> Grant {
        Grant::of(self.policy.allows(Capability::StartupInventory))
    }

    /// Returns `None` while `startupInventory` is not granted so nothing is read.
    fn collect(&mut self, _context: &Context) -> Option<Value> {
        if !self.policy.allows(Capability::StartupInventory) {
            return None;
        }
        render(finish(collect_platform(self.is_local)))
    }
}
