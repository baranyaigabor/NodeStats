//! The `listeners` section: the sockets this machine accepts connections on and who owns them.
//!
//! It is a slow tier section and opt-in through the `networkInventory` capability. IPv4 and IPv6 are
//! separate entries, wildcard binds are flagged, and every owner carries the process start identity
//! that the Task Manager reports as `started`, so a reused PID is never attributed to a new
//! process. A socket without a visible owner is still listed, without owners. The list is bounded,
//! and every reason the picture may be incomplete (a permission, another network namespace, the
//! size limit) is named in `partialReasons`, so a consumer never reads a missing entry as "closed".
//!
//! Sources: `/proc/net/{tcp,tcp6,udp,udp6}` with the inode to PID map of `/proc/<pid>/fd` on Linux,
//! `lsof` field output on macOS and the owner tables of `GetExtendedTcpTable` and
//! `GetExtendedUdpTable` on Windows.

#[cfg(any(target_os = "linux", all(test, unix)))]
mod linux;
#[cfg(any(target_os = "macos", test))]
mod lsof;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(any(windows, test))]
mod windows_tables;

#[cfg(test)]
mod tests;

use crate::{
    policy::{Capability, PolicyHandle},
    scheduler::{Context, Grant, Tier},
    section_wire::{SourceStatus, bounded_text, fit_entries},
    sections::{Delivery, SectionProvider},
};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    net::IpAddr,
    sync::Arc,
    time::Duration,
};

/// The section name used in the sample.
pub(crate) const SECTION: &str = "listeners";
/// The version of the section layout.
pub(crate) const SECTION_VERSION: u8 = 1;
/// The most listeners one report carries. Further sockets only raise `total`.
pub(crate) const MAX_LISTENERS: usize = 512;
/// The most owners one listener carries.
pub(crate) const MAX_OWNERS: usize = 8;
/// The longest gap between two deliveries of an unchanged section.
const REFRESH: Duration = Duration::from_secs(3600);
const MAX_NAME_CHARS: usize = 64;

/// The transport of a listener.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Protocol {
    Tcp,
    Udp,
}

/// The address family of a listener.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Family {
    Ipv4,
    Ipv6,
}

impl Family {
    pub(crate) fn of(address: &IpAddr) -> Self {
        match address {
            IpAddr::V4(_) => Self::Ipv4,
            IpAddr::V6(_) => Self::Ipv6,
        }
    }
}

/// One process that holds a listening socket.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub(crate) struct Owner {
    pub pid: u32,
    /// The start identity of the process, the value the Task Manager reports as `started`.
    pub started: String,
    pub name: String,
}

impl Owner {
    pub(crate) fn new(pid: u32, identity: u64, name: &str) -> Self {
        Self {
            pid,
            started: identity.to_string(),
            name: bounded_text(name, MAX_NAME_CHARS),
        }
    }
}

/// A listening socket with the processes that own it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Listener {
    pub protocol: Protocol,
    pub family: Family,
    pub address: String,
    pub port: u16,
    pub wildcard: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub owners: Vec<Owner>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub owners_truncated: bool,
}

impl Listener {
    /// A listener without a known owner.
    pub(crate) fn new(protocol: Protocol, address: IpAddr, port: u16) -> Self {
        Self {
            protocol,
            family: Family::of(&address),
            address: address.to_string(),
            port,
            wildcard: address.is_unspecified(),
            owners: Vec::new(),
            owners_truncated: false,
        }
    }

    fn key(&self) -> (u16, Protocol, Family, String) {
        (self.port, self.protocol, self.family, self.address.clone())
    }
}

/// Why the picture can be incomplete.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PartialReason {
    /// Some processes could not be inspected, so their sockets have no owner or are not listed.
    Permission,
    /// Processes live in another network namespace, whose sockets this view does not list.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    OtherNamespace,
    /// The report or the scan hit its size or time bound.
    Truncated,
}

/// What a platform reader found.
#[derive(Debug, Default)]
pub(crate) struct Collected {
    pub listeners: Vec<Listener>,
    pub reasons: BTreeSet<PartialReason>,
    /// How many processes could not be inspected, so their sockets are missing from the list. Only
    /// the readers that can count them set it; `None` is unknown, never zero.
    pub uninspectable: Option<u32>,
}

/// Why a platform reader found nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Unavailable(pub SourceStatus);

/// Merges sockets that share protocol, family, address and port, sorts them and applies the bound.
///
/// Several sockets on one address, such as `SO_REUSEPORT` workers, become one entry with every
/// owner. The order is canonical, so an unchanged machine always produces the same report.
pub(crate) fn finish(collected: Collected) -> Collected {
    let mut merged: BTreeMap<(u16, Protocol, Family, String), Listener> = BTreeMap::new();
    for listener in collected.listeners {
        match merged.get_mut(&listener.key()) {
            Some(existing) => existing.owners.extend(listener.owners),
            None => {
                merged.insert(listener.key(), listener);
            }
        }
    }
    let mut reasons = collected.reasons;
    let mut listeners: Vec<Listener> = merged.into_values().collect();
    for listener in &mut listeners {
        listener.owners.sort();
        listener.owners.dedup();
        if listener.owners.len() > MAX_OWNERS {
            listener.owners.truncate(MAX_OWNERS);
            listener.owners_truncated = true;
        }
    }
    if listeners.len() > MAX_LISTENERS {
        reasons.insert(PartialReason::Truncated);
    }
    Collected {
        listeners,
        reasons,
        uninspectable: collected.uninspectable,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
    version: u8,
    platform: &'static str,
    availability: SourceStatus,
    process_rates: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    coverage: Option<&'static str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    partial_reasons: Vec<PartialReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    uninspectable_processes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    listeners: Option<&'a [Listener]>,
}

const fn process_rates() -> &'static str {
    if cfg!(windows) {
        "unavailable"
    } else {
        "available"
    }
}

fn render_found(collected: &Collected, shown: usize) -> Option<Value> {
    let mut reasons = collected.reasons.clone();
    if shown < collected.listeners.len() {
        reasons.insert(PartialReason::Truncated);
    }
    serde_json::to_value(Report {
        version: SECTION_VERSION,
        platform: std::env::consts::OS,
        availability: SourceStatus::Ok,
        process_rates: process_rates(),
        coverage: Some(if reasons.is_empty() {
            "complete"
        } else {
            "partial"
        }),
        partial_reasons: reasons.into_iter().collect(),
        uninspectable_processes: collected.uninspectable,
        total: Some(collected.listeners.len()),
        listeners: Some(&collected.listeners[..shown]),
    })
    .ok()
}

/// Builds the section payload from a platform result.
///
/// The list is cut to [`MAX_LISTENERS`] and then to what fits the section size budget. Either cut
/// is named in `partialReasons`, and `total` still counts every socket found.
pub(crate) fn render(result: Result<Collected, Unavailable>) -> Option<Value> {
    match &result {
        Ok(collected) => fit_entries(collected.listeners.len().min(MAX_LISTENERS), |shown| {
            render_found(collected, shown)
        })
        .map(|(value, _)| value),
        Err(Unavailable(status)) => serde_json::to_value(Report {
            version: SECTION_VERSION,
            platform: std::env::consts::OS,
            availability: *status,
            process_rates: process_rates(),
            coverage: None,
            partial_reasons: Vec::new(),
            uninspectable_processes: None,
            total: None,
            listeners: None,
        })
        .ok(),
    }
}

/// Reports the listening sockets while the policy grants `networkInventory`.
pub(crate) struct Listeners {
    policy: Arc<PolicyHandle>,
}

impl Listeners {
    /// A provider that follows the live policy.
    pub(crate) fn new(policy: Arc<PolicyHandle>) -> Self {
        Self { policy }
    }
}

impl SectionProvider for Listeners {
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
        Grant::of(self.policy.allows(Capability::NetworkInventory))
    }

    /// Returns `None` while `networkInventory` is not granted. Nothing is enumerated then.
    fn collect(&mut self, _context: &Context) -> Option<Value> {
        if !self.policy.allows(Capability::NetworkInventory) {
            return None;
        }
        render(system().map(finish))
    }
}

#[cfg(target_os = "linux")]
fn system() -> Result<Collected, Unavailable> {
    linux::collect(
        std::path::Path::new("/proc"),
        &crate::tasks::process_identity,
    )
}

#[cfg(target_os = "macos")]
fn system() -> Result<Collected, Unavailable> {
    macos::collect_system()
}

#[cfg(windows)]
fn system() -> Result<Collected, Unavailable> {
    windows_tables::collect_system()
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn system() -> Result<Collected, Unavailable> {
    Err(Unavailable(SourceStatus::Unsupported))
}
