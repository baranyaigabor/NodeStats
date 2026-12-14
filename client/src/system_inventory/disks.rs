//! Physical disks with a stable identity, read per platform.
//!
//! A disk is identified by what is printed on it, its serial number or WWN, and never by a device
//! node such as `/dev/sda` that can change between boots. The identity leaves the process only as
//! a hash, computed like the drive key of the SMART metrics so the two can be matched. A disk that
//! shows no serial or WWN is still listed with its model and size, but without an identity.

#[cfg(any(target_os = "linux", all(test, unix)))]
pub(super) mod linux;
#[cfg(any(target_os = "macos", test))]
pub(super) mod macos;
#[cfg(any(windows, test))]
pub(super) mod windows;

use crate::section_wire::{bounded_text, short_hash};
use serde::Serialize;

/// The most disks listed.
pub(crate) const MAX_DISKS: usize = 64;
const MAX_TEXT_CHARS: usize = 64;
const IDENTITY_BYTES: usize = 12;
const UNKNOWN_MODEL: &str = "Physical drive";

/// What identifies a disk.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum IdSource {
    Serial,
    Wwn,
}

/// One disk as read from the system, before the identity is hashed.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct DiskRecord {
    pub model: Option<String>,
    pub serial: Option<String>,
    pub wwn: Option<String>,
    pub size_bytes: Option<u64>,
}

/// One disk as reported.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Disk {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id_source: Option<IdSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
}

/// The result of reading the disks of a machine.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Disks {
    pub disks: Vec<Disk>,
    pub readable: bool,
}

pub(crate) fn clean(value: &str) -> Option<String> {
    let cleaned = bounded_text(value, MAX_TEXT_CHARS);
    (!cleaned.is_empty()).then_some(cleaned)
}

fn identity(record: &DiskRecord) -> Option<(String, IdSource)> {
    if let Some(serial) = record.serial.as_deref() {
        let model = record.model.as_deref().unwrap_or(UNKNOWN_MODEL);
        let key = format!("{model}\0{serial}");
        return Some((short_hash(key.as_bytes(), IDENTITY_BYTES), IdSource::Serial));
    }
    let wwn = record.wwn.as_deref()?;
    let key = format!("wwn\0{wwn}");
    Some((short_hash(key.as_bytes(), IDENTITY_BYTES), IdSource::Wwn))
}

/// Turns records into the reported disks: identities hashed, in a fixed order, bounded.
pub(crate) fn finish(records: Vec<DiskRecord>) -> Vec<Disk> {
    let mut disks: Vec<Disk> = records
        .iter()
        .map(|record| {
            let identity = identity(record);
            Disk {
                id: identity.as_ref().map(|(id, _)| id.clone()),
                id_source: identity.map(|(_, source)| source),
                model: record.model.clone(),
                size_bytes: record.size_bytes,
            }
        })
        .collect();
    disks.sort_by(|a, b| (&a.id, &a.model, a.size_bytes).cmp(&(&b.id, &b.model, b.size_bytes)));
    disks.dedup_by(|a, b| a.id.is_some() && a.id == b.id);
    disks.truncate(MAX_DISKS);
    disks
}

/// Reads the disks of this machine.
pub(crate) fn read() -> Disks {
    #[cfg(target_os = "linux")]
    {
        Disks {
            disks: finish(linux::read(std::path::Path::new("/"))),
            readable: true,
        }
    }
    #[cfg(target_os = "macos")]
    {
        macos::read()
    }
    #[cfg(windows)]
    {
        windows::read()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        Disks::default()
    }
}
