//! External drives on macOS, read from the kernel's mount table and the I/O registry.
//!
//! Only registry properties and the mount table are read. No file system and no device is opened, so an unresponsive
//! drive cannot hold the reading up. The whole disk of every drive is an `IOMedia` object with `Whole` set. Its
//! ancestors carry the bus (`Protocol Characteristics`), the product (`Device Characteristics`) and, on a USB drive, the
//! device node with the enclosure serial, the vendor and product ids and the negotiated speed (`UsbLinkSpeed`).
//!
//! Each registry entry is read once as its whole property dictionary, converted to a property list and looked up in
//! Rust. No Core Foundation key is created per lookup, so nothing is released that the system did not hand out.

use super::{Mount, Protocol, Record, Scan, protocol_from_bus};
use crate::volume_drives::Drive;
use plist::{Dictionary, Value};
use std::{
    collections::HashMap,
    ffi::{CStr, c_char, c_void},
    io::Cursor,
    ptr,
};

type CfRef = *const c_void;

const MAX_DEPTH: u32 = 24;
const MAX_ANCESTORS: usize = 64;
const CF_BINARY_PLIST: isize = 200;
const MAX_PLIST_BYTES: isize = 16 * 1024 * 1024;

#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    fn IOServiceMatching(name: *const c_char) -> CfRef;
    fn IOServiceGetMatchingServices(port: u32, matching: CfRef, iterator: *mut u32) -> i32;
    fn IOIteratorNext(iterator: u32) -> u32;
    fn IOObjectRelease(object: u32) -> i32;
    fn IOObjectConformsTo(object: u32, class_name: *const c_char) -> u8;
    fn IORegistryEntryCreateCFProperties(
        entry: u32,
        properties: *mut CfRef,
        allocator: CfRef,
        options: u32,
    ) -> i32;
    fn IORegistryEntryGetParentIterator(
        entry: u32,
        plane: *const c_char,
        iterator: *mut u32,
    ) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFRelease(object: CfRef);
    fn CFPropertyListCreateData(
        allocator: CfRef,
        value: CfRef,
        format: isize,
        options: usize,
        error: *mut CfRef,
    ) -> CfRef;
    fn CFDataGetLength(data: CfRef) -> isize;
    fn CFDataGetBytePtr(data: CfRef) -> *const u8;
}

/// A Create-rule Core Foundation reference, released once.
struct CfOwned(CfRef);

impl CfOwned {
    /// Takes ownership of a reference that the system created, or nothing when it is null.
    fn new(reference: CfRef) -> Option<Self> {
        (!reference.is_null()).then_some(Self(reference))
    }
}

impl Drop for CfOwned {
    fn drop(&mut self) {
        // Each wrapper owns one Create-rule reference.
        unsafe { CFRelease(self.0) }
    }
}

/// An I/O Kit object, released once.
struct Object(u32);

impl Drop for Object {
    fn drop(&mut self) {
        // Iterators and every nonzero result of IOIteratorNext are owned handles.
        unsafe { IOObjectRelease(self.0) };
    }
}

/// The whole property dictionary of a registry entry, or nothing when the entry cannot be read.
fn properties(entry: u32) -> Option<Dictionary> {
    unsafe {
        let mut raw: CfRef = ptr::null();
        if IORegistryEntryCreateCFProperties(entry, &mut raw, ptr::null(), 0) != 0 {
            return None;
        }
        let dictionary = CfOwned::new(raw)?;
        let data = CfOwned::new(CFPropertyListCreateData(
            ptr::null(),
            dictionary.0,
            CF_BINARY_PLIST,
            0,
            ptr::null_mut(),
        ))?;
        let len = CFDataGetLength(data.0);
        if !(1..=MAX_PLIST_BYTES).contains(&len) {
            return None;
        }
        let bytes = CFDataGetBytePtr(data.0);
        if bytes.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(bytes, len as usize);
        Value::from_reader(Cursor::new(bytes))
            .ok()?
            .into_dictionary()
    }
}

fn is_media(entry: u32) -> bool {
    unsafe { IOObjectConformsTo(entry, c"IOMedia".as_ptr()) != 0 }
}

/// The property dictionaries of the ancestors of an entry in the service plane, nearest first.
///
/// The second value is true when an ancestor is itself a media object: then the entry is a synthesized disk, such as an
/// APFS container, and not a physical drive. The walk stops at a fixed depth and size.
fn ancestors(entry: u32) -> (Vec<Dictionary>, bool) {
    let mut found = Vec::new();
    let stacked = collect_ancestors(entry, 0, &mut found);
    (found, stacked)
}

fn collect_ancestors(entry: u32, depth: u32, found: &mut Vec<Dictionary>) -> bool {
    if depth > MAX_DEPTH || found.len() >= MAX_ANCESTORS {
        return false;
    }
    let mut handle = 0;
    unsafe {
        if IORegistryEntryGetParentIterator(entry, c"IOService".as_ptr(), &mut handle) != 0
            || handle == 0
        {
            return false;
        }
    }
    let parents = Object(handle);
    loop {
        let next = unsafe { IOIteratorNext(parents.0) };
        if next == 0 {
            return false;
        }
        let parent = Object(next);
        if is_media(parent.0) {
            return true;
        }
        if let Some(dictionary) = properties(parent.0) {
            found.push(dictionary);
        }
        if collect_ancestors(parent.0, depth + 1, found) {
            return true;
        }
    }
}

/// The first value of a plain property along the chain, nearest first.
fn first_value<'a>(chain: &'a [Dictionary], key: &str) -> Option<&'a Value> {
    chain.iter().find_map(|node| node.get(key))
}

/// The first value of a key of a dictionary property along the chain. A dictionary without the key is skipped.
fn first_in_dictionary<'a>(
    chain: &'a [Dictionary],
    dictionary: &str,
    key: &str,
) -> Option<&'a Value> {
    chain
        .iter()
        .find_map(|node| node.get(dictionary)?.as_dictionary()?.get(key))
}

fn text(value: Option<&Value>) -> Option<String> {
    value?.as_string().map(str::to_owned)
}

fn number(value: Option<&Value>) -> Option<u64> {
    let value = value?;
    value.as_unsigned_integer().or_else(|| {
        value
            .as_signed_integer()
            .and_then(|n| u64::try_from(n).ok())
    })
}

fn flag(value: Option<&Value>) -> Option<bool> {
    value?.as_boolean()
}

/// The record of one whole physical disk, or nothing when it is internal, virtual or a synthesized disk.
fn record_of(media: Dictionary, entry: u32, bsd: &str) -> Option<Record> {
    let (ancestors, stacked) = ancestors(entry);
    if stacked {
        return None;
    }
    let mut chain = vec![media];
    chain.extend(ancestors);
    let chain = chain.as_slice();
    let bus = text(first_in_dictionary(
        chain,
        "Protocol Characteristics",
        "Physical Interconnect",
    ))?;
    let location = text(first_in_dictionary(
        chain,
        "Protocol Characteristics",
        "Physical Interconnect Location",
    ));
    let protocol = protocol_from_bus(&bus, location.as_deref())?;
    let usb = protocol == Protocol::Usb;
    let solid_state = match text(first_in_dictionary(
        chain,
        "Device Characteristics",
        "Medium Type",
    ))
    .as_deref()
    {
        Some("Solid State") => Some(true),
        Some("Rotational") => Some(false),
        _ => None,
    };
    let usb_text = |key: &str| text(first_value(chain, key)).filter(|_| usb);
    Some(Record {
        device: Some(Drive::Named(bsd.to_owned())),
        protocol: Some(protocol),
        model: text(first_in_dictionary(
            chain,
            "Device Characteristics",
            "Product Name",
        )),
        enclosure_serial: usb_text("kUSBSerialNumberString")
            .or_else(|| usb_text("USB Serial Number")),
        drive_serial: text(first_in_dictionary(
            chain,
            "Device Characteristics",
            "Serial Number",
        )),
        size_bytes: number(first_value(chain, "Size")),
        removable: flag(first_value(chain, "Removable")),
        solid_state,
        firmware: text(first_in_dictionary(
            chain,
            "Device Characteristics",
            "Product Revision Level",
        )),
        logical_sector_bytes: number(first_value(chain, "Preferred Block Size")),
        physical_sector_bytes: number(first_value(chain, "Physical Block Size")),
        link_speed_bps: number(first_value(chain, "UsbLinkSpeed")).filter(|_| usb),
        enclosure_vendor: usb_text("kUSBVendorString"),
        enclosure_product: usb_text("kUSBProductString"),
        usb_vendor_id: number(first_value(chain, "idVendor"))
            .and_then(|id| u16::try_from(id).ok())
            .filter(|_| usb),
        usb_product_id: number(first_value(chain, "idProduct"))
            .and_then(|id| u16::try_from(id).ok())
            .filter(|_| usb),
    })
}

/// Every media object of the registry: the encryption flag by BSD name and the records of the whole physical disks.
fn media() -> Option<(HashMap<String, bool>, Vec<Record>)> {
    let mut encrypted = HashMap::new();
    let mut records = Vec::new();
    unsafe {
        let matching = IOServiceMatching(c"IOMedia".as_ptr());
        if matching.is_null() {
            return None;
        }
        let mut handle = 0;
        if IOServiceGetMatchingServices(0, matching, &mut handle) != 0 || handle == 0 {
            return None;
        }
        let iterator = Object(handle);
        loop {
            let next = IOIteratorNext(iterator.0);
            if next == 0 {
                break;
            }
            let entry = Object(next);
            let Some(media) = properties(entry.0) else {
                continue;
            };
            let Some(name) = text(media.get("BSD Name")) else {
                continue;
            };
            if let Some(flag) = flag(media.get("Encrypted")) {
                encrypted.insert(name.clone(), flag);
            }
            if flag(media.get("Whole")) == Some(true) {
                records.extend(record_of(media, entry.0, &name));
            }
        }
    }
    Some((encrypted, records))
}

/// The properties of the whole physical disk `bsd` and of every device above it, nearest first. `None` for a disk
/// that does not exist and for a synthesized disk, such as an APFS container.
pub(crate) fn chain_of(bsd: &str) -> Option<Vec<Dictionary>> {
    unsafe {
        let matching = IOServiceMatching(c"IOMedia".as_ptr());
        if matching.is_null() {
            return None;
        }
        let mut handle = 0;
        if IOServiceGetMatchingServices(0, matching, &mut handle) != 0 || handle == 0 {
            return None;
        }
        let iterator = Object(handle);
        loop {
            let next = IOIteratorNext(iterator.0);
            if next == 0 {
                return None;
            }
            let entry = Object(next);
            let Some(media) = properties(entry.0) else {
                continue;
            };
            if text(media.get("BSD Name")).as_deref() != Some(bsd) {
                continue;
            }
            let (above, stacked) = ancestors(entry.0);
            return (!stacked).then(|| std::iter::once(media).chain(above).collect());
        }
    }
}

/// The mount table of the kernel, read without asking any file system.
fn mounts(encrypted: &HashMap<String, bool>) -> Option<Vec<Mount>> {
    let mut table: *mut libc::statfs = ptr::null_mut();
    // The table belongs to the C library and stays valid until the next call.
    let count = unsafe { libc::getmntinfo(&mut table, libc::MNT_NOWAIT) };
    if count <= 0 || table.is_null() {
        return None;
    }
    let entries = unsafe { std::slice::from_raw_parts(table, count as usize) };
    Some(
        entries
            .iter()
            .map(|entry| {
                // Each name is a NUL terminated string inside the fixed size table entry.
                let point = unsafe { CStr::from_ptr(entry.f_mntonname.as_ptr()) };
                let device = unsafe { CStr::from_ptr(entry.f_mntfromname.as_ptr()) };
                let fstype = unsafe { CStr::from_ptr(entry.f_fstypename.as_ptr()) };
                let device = device
                    .to_str()
                    .ok()
                    .and_then(|device| device.strip_prefix("/dev/"));
                Mount {
                    point: point.to_string_lossy().into_owned(),
                    file_system: Some(fstype.to_string_lossy().into_owned()),
                    read_only: Some((entry.f_flags & (libc::MNT_RDONLY as u32)) != 0),
                    encrypted: device.and_then(|device| encrypted.get(device).copied()),
                }
            })
            .collect(),
    )
}

/// Scans the mounts and the physical external drives of this Mac.
pub(crate) fn scan() -> Option<Scan> {
    let (encrypted, records) = media()?;
    let mounts = mounts(&encrypted)?;
    Some(Scan { mounts, records })
}
