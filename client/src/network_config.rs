//! The `config.toml` tables of the network sections and their validated form.
//!
//! The file schema in [`crate::config`] only embeds the raw tables defined here. Resolving them
//! clamps every number into a safe range and rejects a check that cannot be probed safely, so the
//! runners never see an unbounded or malformed setting. A malformed table is a parse error of the
//! whole file, which fails closed like any other invalid configuration. A check that parses but is
//! unusable is reported back in [`UptimeSettings::rejected`] instead of silently disappearing.

use crate::{config::ConfigState, section_wire::bounded_text};
use serde::Deserialize;
use std::{collections::HashSet, time::Duration};
use url::Url;

/// The most checks one agent runs. Further checks are rejected.
pub(crate) const MAX_UPTIME_CHECKS: usize = 32;
/// The most characters of a check name.
pub(crate) const MAX_CHECK_NAME_CHARS: usize = 64;
/// The longest text kept of a rejection reason.
const MAX_REASON_CHARS: usize = 160;

/// Bounds and defaults of the probe interval of one check.
pub(crate) const CHECK_INTERVAL_DEFAULT: Duration = Duration::from_secs(60);
pub(crate) const CHECK_INTERVAL_MIN: Duration = Duration::from_secs(10);
pub(crate) const CHECK_INTERVAL_MAX: Duration = Duration::from_secs(24 * 60 * 60);

/// Bounds and defaults of the time one probe may take.
pub(crate) const CHECK_TIMEOUT_DEFAULT: Duration = Duration::from_secs(10);
pub(crate) const CHECK_TIMEOUT_MIN: Duration = Duration::from_secs(1);
pub(crate) const CHECK_TIMEOUT_MAX: Duration = Duration::from_secs(30);

/// Bounds and default of the consecutive failures that turn a check from retrying into down.
pub(crate) const FAILURE_THRESHOLD_DEFAULT: u32 = 2;
pub(crate) const FAILURE_THRESHOLD_MAX: u32 = 10;

/// Bounds and default of the pause between two scheduled Tailscale pings.
pub(crate) const PING_INTERVAL_DEFAULT: Duration = Duration::from_secs(300);
pub(crate) const PING_INTERVAL_MIN: Duration = Duration::from_secs(60);
pub(crate) const PING_INTERVAL_MAX: Duration = Duration::from_secs(3600);

const HTTP_DEFAULT_PORT: u16 = 80;

/// The `[vpn]` table: which mesh adapters run and whether Tailscale peers are pinged.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct VpnFileConfig {
    pub wireguard: Option<bool>,
    pub tailscale: Option<bool>,
    pub tailscale_ping: Option<bool>,
    pub tailscale_ping_interval_secs: Option<u64>,
}

/// The `[audit]` table.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct AuditFileConfig {
    pub include_sources: Option<bool>,
}

/// The `[uptime]` table with its `[[uptime.check]]` entries.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct UptimeFileConfig {
    #[serde(default)]
    pub check: Vec<CheckFileConfig>,
}

/// What a check probes.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub(crate) enum CheckKind {
    Http,
    Tcp,
}

/// One `[[uptime.check]]` entry as written in the file.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct CheckFileConfig {
    pub name: String,
    pub kind: CheckKind,
    pub target: String,
    pub interval_s: Option<u64>,
    pub timeout_s: Option<u64>,
    pub expect_status: Option<u16>,
    pub allow_private: Option<bool>,
    pub failure_threshold: Option<u32>,
}

/// The address a check connects to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Target {
    /// The URL of an HTTP or HTTPS request.
    Url(Url),
    /// The host and port of a plain TCP connection.
    Socket { host: String, port: u16 },
}

impl Target {
    /// The host name or literal address the check connects to.
    pub(crate) fn host(&self) -> &str {
        match self {
            Self::Url(url) => url
                .host_str()
                .map_or("", |host| host.trim_matches(['[', ']'])),
            Self::Socket { host, .. } => host,
        }
    }

    /// The port the check connects to.
    pub(crate) fn port(&self) -> u16 {
        match self {
            Self::Url(url) => url.port_or_known_default().unwrap_or(HTTP_DEFAULT_PORT),
            Self::Socket { port, .. } => *port,
        }
    }
}

/// A validated check with every number inside its bounds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct UptimeCheck {
    pub name: String,
    pub kind: CheckKind,
    pub target: Target,
    pub interval: Duration,
    pub timeout: Duration,
    pub expect_status: Option<u16>,
    pub allow_private: bool,
    pub failure_threshold: u32,
}

/// A check that was configured but cannot run, with the reason.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RejectedCheck {
    pub name: String,
    pub reason: String,
}

/// The validated `[uptime]` settings.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct UptimeSettings {
    pub checks: Vec<UptimeCheck>,
    pub rejected: Vec<RejectedCheck>,
}

/// The validated `[vpn]` settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct VpnSettings {
    pub wireguard: bool,
    pub tailscale: bool,
    pub ping_interval: Option<Duration>,
}

impl Default for VpnSettings {
    fn default() -> Self {
        Self {
            wireguard: true,
            tailscale: true,
            ping_interval: None,
        }
    }
}

/// The validated `[audit]` settings.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct AuditSettings {
    pub include_sources: bool,
}

/// Every validated table of the network sections.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct NetworkSettings {
    pub vpn: VpnSettings,
    pub audit: AuditSettings,
    pub uptime: UptimeSettings,
}

impl NetworkSettings {
    /// Validates the tables of a loaded configuration. A missing or invalid file yields the
    /// defaults: no checks, no source details, both mesh adapters on.
    pub(crate) fn resolve(file: &ConfigState) -> Self {
        let ConfigState::Loaded(layer) = file else {
            return Self::default();
        };
        Self {
            vpn: layer.vpn.as_ref().map(resolve_vpn).unwrap_or_default(),
            audit: AuditSettings {
                include_sources: layer
                    .audit
                    .as_ref()
                    .and_then(|audit| audit.include_sources)
                    .unwrap_or(false),
            },
            uptime: layer
                .uptime
                .as_ref()
                .map(|uptime| resolve_uptime(&uptime.check))
                .unwrap_or_default(),
        }
    }
}

fn resolve_vpn(table: &VpnFileConfig) -> VpnSettings {
    let defaults = VpnSettings::default();
    let ping_interval = table.tailscale_ping.unwrap_or(false).then(|| {
        table
            .tailscale_ping_interval_secs
            .map_or(PING_INTERVAL_DEFAULT, Duration::from_secs)
            .clamp(PING_INTERVAL_MIN, PING_INTERVAL_MAX)
    });
    VpnSettings {
        wireguard: table.wireguard.unwrap_or(defaults.wireguard),
        tailscale: table.tailscale.unwrap_or(defaults.tailscale),
        ping_interval,
    }
}

fn resolve_uptime(entries: &[CheckFileConfig]) -> UptimeSettings {
    let mut settings = UptimeSettings::default();
    let mut names = HashSet::new();
    for entry in entries {
        let name = bounded_text(&entry.name, MAX_CHECK_NAME_CHARS);
        match validate_check(entry, &name, settings.checks.len(), &mut names) {
            Ok(check) => settings.checks.push(check),
            Err(reason) => settings.rejected.push(RejectedCheck {
                name,
                reason: bounded_text(&reason, MAX_REASON_CHARS),
            }),
        }
    }
    settings
}

fn validate_check(
    entry: &CheckFileConfig,
    name: &str,
    accepted: usize,
    names: &mut HashSet<String>,
) -> Result<UptimeCheck, String> {
    if name.is_empty() {
        return Err("the name is empty".into());
    }
    if accepted >= MAX_UPTIME_CHECKS {
        return Err(format!("only {MAX_UPTIME_CHECKS} checks can run"));
    }
    if !names.insert(name.to_owned()) {
        return Err("the name is used by another check".into());
    }
    let target = match entry.kind {
        CheckKind::Http => parse_url_target(&entry.target)?,
        CheckKind::Tcp => parse_socket_target(&entry.target)?,
    };
    let failure_threshold = entry
        .failure_threshold
        .unwrap_or(FAILURE_THRESHOLD_DEFAULT)
        .clamp(1, FAILURE_THRESHOLD_MAX);
    Ok(UptimeCheck {
        name: name.to_owned(),
        kind: entry.kind,
        target,
        interval: entry
            .interval_s
            .map_or(CHECK_INTERVAL_DEFAULT, Duration::from_secs)
            .clamp(CHECK_INTERVAL_MIN, CHECK_INTERVAL_MAX),
        timeout: entry
            .timeout_s
            .map_or(CHECK_TIMEOUT_DEFAULT, Duration::from_secs)
            .clamp(CHECK_TIMEOUT_MIN, CHECK_TIMEOUT_MAX),
        expect_status: entry.expect_status,
        allow_private: entry.allow_private.unwrap_or(false),
        failure_threshold,
    })
}

fn parse_url_target(text: &str) -> Result<Target, String> {
    let url =
        Url::parse(text.trim()).map_err(|error| format!("the target is not a URL: {error}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("an http check needs an http or https URL".into());
    }
    if url.host_str().is_none_or(str::is_empty) {
        return Err("the target has no host".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("the target must not contain credentials".into());
    }
    Ok(Target::Url(url))
}

fn parse_socket_target(text: &str) -> Result<Target, String> {
    let url = Url::parse(&format!("tcp://{}", text.trim()))
        .map_err(|error| format!("the target is not host:port: {error}"))?;
    let host = url
        .host_str()
        .filter(|host| !host.is_empty())
        .ok_or("the target has no host")?;
    let port = url.port().ok_or("a tcp check needs host:port")?;
    if !url.username().is_empty() || url.password().is_some() || url.path() != "" {
        return Err("a tcp target is only host:port".into());
    }
    Ok(Target::Socket {
        host: host.trim_matches(['[', ']']).to_owned(),
        port,
    })
}

#[cfg(test)]
mod tests;
