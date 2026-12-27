//! External drives on Linux, from `/proc/self/mountinfo` and `/sys/block`.
//!
//! The functions take the root of the file system so a test can read a prepared tree. A drive is external when its
//! device sits below a USB device, when its path names Thunderbolt, or when the kernel marks an SD card as removable.
//! The link speed and the enclosure come from the USB device above the drive.

use super::{Mount, Protocol, Record, Scan, UsbDevice};
use crate::volume_drives::Drive;
use std::{fs, path::Path};

const SECTOR_BYTES: u64 = 512;
const MAX_BLOCK_DEVICES: usize = 256;
const MEGABIT_BPS: u64 = 1_000_000;

fn read_text(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

fn read_number(path: &Path) -> Option<u64> {
    read_text(path)?.parse().ok()
}

/// Whether a block device is a whole disk: `sdX`, `nvmeXnY` or `mmcblkX`. Partitions, loop and device mapper devices
/// are not.
fn is_disk_name(name: &str) -> bool {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    if let Some(rest) = name.strip_prefix("nvme") {
        return rest
            .split_once('n')
            .is_some_and(|(controller, namespace)| digits(controller) && digits(namespace));
    }
    if let Some(rest) = name.strip_prefix("mmcblk") {
        return digits(rest);
    }
    name.strip_prefix("sd")
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_lowercase()))
}

/// The mounts of a mount table. The file system is the one after the separator, and the mount is read-only when its
/// own options say `ro`.
fn mount_table(text: &str) -> Vec<Mount> {
    text.lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            let separator = fields.iter().position(|field| *field == "-")?;
            let point = unescape(fields.get(4)?);
            let options = fields.get(5)?;
            let file_system = fields.get(separator + 1)?;
            Some(Mount {
                point,
                file_system: Some((*file_system).to_owned()),
                read_only: Some(options.split(',').any(|option| option == "ro")),
                encrypted: None,
            })
        })
        .collect()
}

/// Mount points use octal escapes for spaces and other characters, as in `\040`.
fn unescape(field: &str) -> String {
    let bytes = field.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let escaped = bytes.get(index) == Some(&b'\\')
            && bytes
                .get(index + 1..index + 4)
                .is_some_and(|code| code.iter().all(|byte| (b'0'..=b'7').contains(byte)));
        if escaped {
            let value = bytes[index + 1..index + 4].iter().fold(0u8, |acc, byte| {
                acc.wrapping_mul(8).wrapping_add(byte - b'0')
            });
            out.push(value);
            index += 4;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The USB device a block device sits below: the nearest directory with an `idVendor` file.
fn usb_device(device: &Path) -> Option<&Path> {
    device
        .ancestors()
        .find(|dir| dir.join("idVendor").is_file())
}

fn hex_id(value: Option<String>) -> Option<u16> {
    u16::from_str_radix(value?.as_str(), 16).ok()
}

/// The USB ids and bus address of the USB device that a whole disk sits below. Read from sysfs only.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn usb_identity(root: &Path, name: &str) -> Option<UsbDevice> {
    let real = fs::canonicalize(root.join("sys/block").join(name)).ok()?;
    let usb = usb_device(&real)?;
    Some(UsbDevice {
        vendor: hex_id(read_text(&usb.join("idVendor")))?,
        product: hex_id(read_text(&usb.join("idProduct")))?,
        address: format!(
            "{}:{}",
            read_text(&usb.join("busnum"))?,
            read_text(&usb.join("devnum"))?
        ),
    })
}

fn record_of(root: &Path, name: &str) -> Option<Record> {
    let block = root.join("sys/block").join(name);
    let real = fs::canonicalize(&block).ok()?;
    let usb = usb_device(&real);
    let removable = read_number(&block.join("removable")) == Some(1);
    let thunderbolt = real.to_string_lossy().contains("thunderbolt");
    let protocol = if usb.is_some() {
        Protocol::Usb
    } else if thunderbolt {
        Protocol::Thunderbolt
    } else if name.starts_with("mmcblk") && removable {
        Protocol::Sd
    } else if removable {
        Protocol::Other
    } else {
        return None;
    };
    let sectors = read_number(&block.join("size"));
    let device = block.join("device");
    let queue = block.join("queue");
    let usb_text = |file: &str| usb.and_then(|dir| read_text(&dir.join(file)));
    let usb_speed = usb_text("speed").and_then(|mbit| mbit.parse::<u64>().ok());
    Some(Record {
        device: Some(Drive::Named(name.to_owned())),
        protocol: Some(protocol),
        model: read_text(&device.join("model")),
        enclosure_serial: usb_text("serial"),
        drive_serial: read_text(&device.join("serial")),
        size_bytes: sectors.map(|sectors| sectors.saturating_mul(SECTOR_BYTES)),
        removable: Some(removable),
        solid_state: match read_text(&queue.join("rotational")).as_deref() {
            Some("0") => Some(true),
            Some("1") => Some(false),
            _ => None,
        },
        firmware: read_text(&device.join("rev"))
            .or_else(|| read_text(&device.join("firmware_rev"))),
        logical_sector_bytes: read_number(&queue.join("logical_block_size")),
        physical_sector_bytes: read_number(&queue.join("physical_block_size")),
        link_speed_bps: usb_speed.map(|mbit| mbit.saturating_mul(MEGABIT_BPS)),
        enclosure_vendor: usb_text("manufacturer"),
        enclosure_product: usb_text("product"),
        usb_vendor_id: hex_id(usb_text("idVendor")),
        usb_product_id: hex_id(usb_text("idProduct")),
    })
}

/// The external drives below `root`, from the block devices of sysfs.
fn records(root: &Path) -> Vec<Record> {
    let Ok(entries) = fs::read_dir(root.join("sys/block")) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .take(MAX_BLOCK_DEVICES)
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| is_disk_name(name))
        .collect();
    names.sort();
    names
        .iter()
        .filter_map(|name| record_of(root, name))
        .collect()
}

/// Scans the mounts and the external drives below `root`. Absent when the mount table cannot be read.
pub(crate) fn scan(root: &Path) -> Option<Scan> {
    let table = fs::read_to_string(root.join("proc/self/mountinfo")).ok()?;
    Some(Scan {
        mounts: mount_table(&table),
        records: records(root),
    })
}
