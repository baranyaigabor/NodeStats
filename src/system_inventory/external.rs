//! External drives: USB, Thunderbolt and SD drives, with their connection, enclosure and volumes.
//!
//! They are listed in `externalDrives`, beside the internal `disks`. The `disks` list keeps its content and its drift
//! baseline, and drift never reads `externalDrives`, so plugging a drive in or out raises no event.
//!
//! A drive is identified by its enclosure serial (or its own serial when the enclosure has none), its model and its size,
//! hashed like the disks. A serial alone is not an identity: bridges often report a placeholder, and enclosures of one
//! model can share one. Two drives that still share all three are both listed, and an ordinal in their hash tells them
//! apart. The bus location and the device name never take part, so a replug or another port keeps the identity.
//!
//! Each platform reads a [`Scan`]: the mounts of the machine and the physical drives found. Only the functions that read
//! the operating system touch the platform. The rules here are plain and tested on every platform.

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub(crate) use macos::chain_of;
#[cfg(test)]
mod tests;
#[cfg(any(windows, test))]
#[cfg_attr(not(windows), allow(dead_code))]
mod windows;

use super::disks::clean;
use crate::{
    section_wire::{bounded_text, short_hash},
    smart::{
        self,
        links::{Board, State},
    },
    volume_drives::{Drive, Link, Mapping},
};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

/// The most external drives listed.
pub(crate) const MAX_EXTERNAL_DRIVES: usize = 64;
/// The most volumes listed for one drive.
const MAX_VOLUMES: usize = 16;
const IDENTITY_BYTES: usize = 12;
/// The shortest time between two scans. Windows starts a PowerShell process for each one, which is too
/// costly for every collection. The other platforms read kernel tables.
const SCAN_SPACING: Duration = Duration::from_secs(if cfg!(windows) { 60 } else { 0 });
const VOLUME_KEY_PREFIX: &str = "storage.";
const MAX_PATH_CHARS: usize = 1024;

/// How an external drive is connected.
#[cfg_attr(
    not(any(target_os = "macos", target_os = "linux", test)),
    allow(dead_code)
)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Protocol {
    Usb,
    Thunderbolt,
    Sd,
    Other,
}

/// One volume of an external drive. `key` is the id of its `storage.{key}.*` metrics.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Volume {
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mount_point: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_system: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encrypted: Option<bool>,
}

/// One external drive as reported. Every field is absent when the platform does not state it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExternalDrive {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol: Option<Protocol>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub solid_state: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub firmware: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logical_sector_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub physical_sector_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link_speed_bps: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enclosure_vendor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enclosure_product: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usb_vendor_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usb_product_id: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub volumes: Vec<Volume>,
    /// Whether the drive has a SMART card, or why it has none. Taken from the latest SMART scan.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub smart: Option<State>,
}

/// The USB device a block device sits below: its ids and its bus address. The address changes on a replug, so a
/// memory keyed by it does not survive one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct UsbDevice {
    pub vendor: u16,
    pub product: u16,
    pub address: String,
}

/// One physical external drive as the platform reports it, before its identity is hashed.
///
/// Its `Option` fields are filled only from what the platform states.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Record {
    /// The name the volume map uses for this drive, so its volumes can be found.
    pub device: Option<Drive>,
    pub protocol: Option<Protocol>,
    pub model: Option<String>,
    pub enclosure_serial: Option<String>,
    /// The drive's own serial, used for the identity only when the enclosure has none. Never reported.
    pub drive_serial: Option<String>,
    pub size_bytes: Option<u64>,
    pub removable: Option<bool>,
    pub solid_state: Option<bool>,
    pub firmware: Option<String>,
    pub logical_sector_bytes: Option<u64>,
    pub physical_sector_bytes: Option<u64>,
    pub link_speed_bps: Option<u64>,
    pub enclosure_vendor: Option<String>,
    pub enclosure_product: Option<String>,
    pub usb_vendor_id: Option<u16>,
    pub usb_product_id: Option<u16>,
}

/// One mounted file system as the platform reports it. Read from the mount table only, never from the device.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Mount {
    pub point: String,
    pub file_system: Option<String>,
    pub read_only: Option<bool>,
    pub encrypted: Option<bool>,
}

/// What a platform read of the machine found.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Scan {
    pub mounts: Vec<Mount>,
    pub records: Vec<Record>,
}

/// The external drives of a machine. `readable` is false when the platform could not be asked at all.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Reading {
    pub drives: Vec<ExternalDrive>,
    pub readable: bool,
}

/// Maps the bus a platform names to a protocol. Disk images and virtual disks are never external drives, and a
/// drive is external when its bus names it, or when the platform says the enclosure is outside the machine.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(crate) fn protocol_from_bus(interconnect: &str, location: Option<&str>) -> Option<Protocol> {
    if location == Some("File") {
        return None;
    }
    match interconnect {
        "Virtual Interface" => None,
        "USB" => Some(Protocol::Usb),
        "Thunderbolt" => Some(Protocol::Thunderbolt),
        "Secure Digital" => Some(Protocol::Sd),
        _ if location == Some("External") => Some(Protocol::Other),
        _ => None,
    }
}

fn cleaned(record: Record) -> Record {
    let text = |value: Option<String>| value.as_deref().and_then(clean);
    Record {
        model: text(record.model),
        enclosure_serial: text(record.enclosure_serial),
        drive_serial: text(record.drive_serial),
        firmware: text(record.firmware),
        enclosure_vendor: text(record.enclosure_vendor),
        enclosure_product: text(record.enclosure_product),
        ..record
    }
}

/// The identity before hashing. Without a serial there is no identity.
fn identity_key(record: &Record) -> Option<String> {
    let serial = record
        .enclosure_serial
        .as_deref()
        .or(record.drive_serial.as_deref())?;
    let model = record.model.as_deref().unwrap_or("");
    let size = record
        .size_bytes
        .map_or_else(String::new, |bytes| bytes.to_string());
    Some(format!("external\0{serial}\0{model}\0{size}"))
}

fn volumes_of(device: Option<&Drive>, links: &[Link], mounts: &[Mount]) -> Vec<Volume> {
    let Some(device) = device else {
        return Vec::new();
    };
    let mut volumes: Vec<Volume> = links
        .iter()
        .filter(|link| &link.drive == device)
        .filter_map(|link| {
            // The mount table is the source of truth: a link to a mount that is not in it is left out.
            let mount = mounts.iter().find(|mount| mount.point == link.label)?;
            let key = link.prefix.strip_prefix(VOLUME_KEY_PREFIX)?.to_owned();
            Some(Volume {
                key,
                mount_point: Some(bounded_text(&mount.point, MAX_PATH_CHARS)),
                file_system: mount.file_system.as_deref().and_then(clean),
                read_only: mount.read_only,
                encrypted: mount.encrypted,
            })
        })
        .collect();
    volumes.sort_by(|a, b| a.mount_point.cmp(&b.mount_point));
    volumes.truncate(MAX_VOLUMES);
    volumes
}

/// Turns a scan and the volume links into the reported drives: identities hashed, volumes attached and the SMART state
/// of each drive taken from the latest SMART `board`, in a fixed order, bounded.
pub(crate) fn assemble(scan: Scan, links: &[Link], board: &Board) -> Vec<ExternalDrive> {
    let Scan { mounts, records } = scan;
    let macos = cfg!(target_os = "macos");
    let items: Vec<(Record, Vec<Volume>, Option<State>)> = records
        .into_iter()
        .map(cleaned)
        .map(|record| {
            let volumes = volumes_of(record.device.as_ref(), links, &mounts);
            let state =
                smart::links::state_of(board, record.device.as_ref(), record.protocol, macos);
            (record, volumes, state)
        })
        .collect();

    // Drives that share every identity part are told apart by an ordinal, in the order of their first mount point.
    let mut groups: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (index, (record, _, _)) in items.iter().enumerate() {
        if let Some(key) = identity_key(record) {
            groups.entry(key).or_default().push(index);
        }
    }
    let mut ids: Vec<Option<String>> = vec![None; items.len()];
    for (key, mut members) in groups {
        if let [only] = members.as_slice() {
            ids[*only] = Some(short_hash(key.as_bytes(), IDENTITY_BYTES));
            continue;
        }
        members.sort_by(|a, b| {
            let first = |index: &usize| items[*index].1.first().and_then(|v| v.mount_point.clone());
            first(a).cmp(&first(b)).then(a.cmp(b))
        });
        for (ordinal, index) in members.into_iter().enumerate() {
            let tagged = format!("{key}\0{ordinal}");
            ids[index] = Some(short_hash(tagged.as_bytes(), IDENTITY_BYTES));
        }
    }

    let mut drives: Vec<ExternalDrive> = items
        .into_iter()
        .zip(ids)
        .map(|((record, volumes, smart), id)| ExternalDrive {
            id,
            smart,
            model: record.model,
            size_bytes: record.size_bytes,
            protocol: record.protocol,
            removable: record.removable,
            solid_state: record.solid_state,
            firmware: record.firmware,
            logical_sector_bytes: record.logical_sector_bytes,
            physical_sector_bytes: record.physical_sector_bytes,
            link_speed_bps: record.link_speed_bps,
            enclosure_vendor: record.enclosure_vendor,
            enclosure_product: record.enclosure_product,
            usb_vendor_id: record.usb_vendor_id.map(|id| format!("{id:04x}")),
            usb_product_id: record.usb_product_id.map(|id| format!("{id:04x}")),
            volumes,
        })
        .collect();
    drives.sort_by(|a, b| (&a.id, &a.model, a.size_bytes).cmp(&(&b.id, &b.model, b.size_bytes)));
    drives.truncate(MAX_EXTERNAL_DRIVES);
    drives
}

/// Keeps the volume map between samples and turns scans into readings.
#[derive(Default)]
pub(crate) struct Reader {
    mapping: Mapping,
    last: Option<(Instant, Reading)>,
}

impl Reader {
    /// Reads the external drives of this machine as of `now`.
    pub(crate) fn read(&mut self, now: Instant) -> Reading {
        self.read_spaced(now, SCAN_SPACING, scan, &smart::links::current())
    }

    /// Repeats the last reading while it is younger than `spacing`.
    fn read_spaced(
        &mut self,
        now: Instant,
        spacing: Duration,
        scan: impl FnOnce() -> Option<Scan>,
        board: &Board,
    ) -> Reading {
        if let Some((at, reading)) = &self.last
            && now.saturating_duration_since(*at) < spacing
        {
            return reading.clone();
        }
        let reading = self.read_with(now, scan, board);
        self.last = Some((now, reading.clone()));
        reading
    }

    fn read_with(
        &mut self,
        now: Instant,
        scan: impl FnOnce() -> Option<Scan>,
        board: &Board,
    ) -> Reading {
        let Some(scan) = scan() else {
            return Reading::default();
        };
        let points: Vec<String> = scan
            .mounts
            .iter()
            .map(|mount| mount.point.clone())
            .collect();
        let links = self.mapping.links(&points, now).to_vec();
        Reading {
            drives: assemble(scan, &links, board),
            readable: true,
        }
    }
}

/// The USB device a block device of this machine sits below. Only Linux reads it, from sysfs. Other platforms state no
/// USB ids here, so the SMART scan tries no bridge type on them.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn usb_identity(name: &str) -> Option<UsbDevice> {
    #[cfg(target_os = "linux")]
    {
        linux::usb_identity(std::path::Path::new("/"), name)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = name;
        None
    }
}

/// Scans this machine with the platform's reader.
pub(crate) fn scan() -> Option<Scan> {
    #[cfg(target_os = "macos")]
    {
        macos::scan()
    }
    #[cfg(target_os = "linux")]
    {
        linux::scan(std::path::Path::new("/"))
    }
    #[cfg(windows)]
    {
        windows::scan()
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        None
    }
}
