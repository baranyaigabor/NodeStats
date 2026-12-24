//! The `startupItems` section: launch agents/daemons, systemd units, XDG autostart entries,
//! Windows Run keys, Startup folders, automatic services, and logon scheduled tasks.
//!
//! It is a slow tier section, delivered on change, and gated by the `startupInventory` read
//! capability (`allow_startup_inventory`). It is read-only and never requests elevation. Items
//! that are protected or require administrator rights are reported with `changeable: false` and
//! a clear `changeReason`. Unreadable sources are listed in `partialReasons`.

#[cfg(any(target_os = "linux", test))]
mod linux;
#[cfg(any(target_os = "macos", test))]
mod macos;
#[cfg(test)]
mod tests;
#[cfg(any(target_os = "windows", test))]
mod windows;

use crate::{
    policy::{Capability, EntryPoint, PolicyHandle},
    scheduler::{Context, Grant, Tier},
    section_wire::{bounded_text, fit_entries, short_hash},
    sections::{Delivery, SectionProvider},
};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::BTreeSet,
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

/// What a platform reader discovered.
#[derive(Debug, Default)]
pub(crate) struct Collected {
    pub(crate) items: Vec<StartupItem>,
    pub(crate) partial_reasons: BTreeSet<String>,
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
