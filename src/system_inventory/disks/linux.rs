//! Disks from `/sys/block` and `/dev/disk/by-id`.
//!
//! The functions take the root of the file system so a test can read a prepared tree.

use super::{DiskRecord, clean};
use std::{fs, path::Path};

const SECTOR_BYTES: u64 = 512;
const MAX_BLOCK_DEVICES: usize = 256;
const MAX_BY_ID_ENTRIES: usize = 1024;
const DISK_PREFIXES: [&str; 4] = ["sd", "vd", "xvd", "hd"];

fn all_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

fn is_physical_name(name: &str) -> bool {
    if let Some(rest) = name.strip_prefix("nvme") {
        return rest.split_once('n').is_some_and(|(controller, namespace)| {
            all_digits(controller) && all_digits(namespace)
        });
    }
    if let Some(rest) = name.strip_prefix("mmcblk") {
        return all_digits(rest);
    }
    DISK_PREFIXES.iter().any(|prefix| {
        name.strip_prefix(prefix).is_some_and(|rest| {
            !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_lowercase())
        })
    })
}

fn read_text(path: &Path) -> Option<String> {
    clean(&fs::read_to_string(path).ok()?)
}

fn wwn_of(raw: &str) -> Option<String> {
    let value = raw.trim();
    (!value.is_empty() && !value.starts_with("t10.")).then(|| value.to_owned())
}

/// What `/dev/disk/by-id` says about the disk `name`: its serial number and its WWN.
fn by_id(root: &Path, name: &str) -> (Option<String>, Option<String>) {
    let Ok(entries) = fs::read_dir(root.join("dev/disk/by-id")) else {
        return (None, None);
    };
    let mut links: Vec<String> = entries
        .flatten()
        .take(MAX_BY_ID_ENTRIES)
        .filter_map(|entry| {
            let link = entry.file_name().into_string().ok()?;
            let target = fs::read_link(entry.path()).ok()?;
            (target.file_name()?.to_str()? == name && !link.contains("-part")).then_some(link)
        })
        .collect();
    links.sort();
    let mut serial = None;
    let mut wwn = None;
    for link in &links {
        if let Some(value) = link.strip_prefix("wwn-") {
            wwn = wwn.or_else(|| clean(value));
        } else if let Some(value) = link.strip_prefix("virtio-") {
            serial = serial.or_else(|| clean(value));
        } else if let Some(value) = link.strip_prefix("ata-").or_else(|| {
            link.strip_prefix("nvme-")
                .filter(|rest| !rest.starts_with("eui.") && !rest.starts_with("uuid."))
        }) {
            serial = serial.or_else(|| value.rsplit_once('_').and_then(|(_, tail)| clean(tail)));
        }
    }
    (serial, wwn)
}

fn record_of(root: &Path, name: &str) -> Option<DiskRecord> {
    let block = root.join("sys/block").join(name);
    let sectors: u64 = read_text(&block.join("size"))?.parse().ok()?;
    let device = block.join("device");
    let (link_serial, link_wwn) = by_id(root, name);
    Some(DiskRecord {
        model: read_text(&device.join("model")).or_else(|| read_text(&device.join("name"))),
        serial: read_text(&device.join("serial"))
            .or_else(|| read_text(&block.join("serial")))
            .or(link_serial),
        wwn: read_text(&block.join("wwid"))
            .and_then(|raw| wwn_of(&raw))
            .or(link_wwn),
        size_bytes: Some(sectors.saturating_mul(SECTOR_BYTES)),
    })
}

/// Reads the physical disks below `root`.
pub(crate) fn read(root: &Path) -> Vec<DiskRecord> {
    let Ok(entries) = fs::read_dir(root.join("sys/block")) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .take(MAX_BLOCK_DEVICES)
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| is_physical_name(name))
        .collect();
    names.sort();
    names
        .iter()
        .filter_map(|name| record_of(root, name))
        .filter(|record| record.size_bytes.is_some_and(|size| size > 0))
        .collect()
}
