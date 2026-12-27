//! Owned, read only access to IOKit registry entries for the hardware readers.
//!
//! Only properties are read, never methods that change a device. Every object handle and every
//! Core Foundation value is released by its owner, so a reader cannot leak a reference on an early
//! return. Properties are converted into plist values, which bounds what a reader can get wrong.

use plist::Value;
use std::{
    ffi::{CStr, c_char, c_void},
    io::Cursor,
};

type CfRef = *const c_void;

/// The largest property the readers accept, in bytes. The largest property they read is a few KiB.
const MAX_PROPERTY_BYTES: isize = 1024 * 1024;
const UTF8: u32 = 0x0800_0100;
const BINARY_PLIST: isize = 200;

#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    fn IOServiceMatching(name: *const c_char) -> CfRef;
    fn IOServiceGetMatchingServices(port: u32, matching: CfRef, iterator: *mut u32) -> i32;
    fn IOIteratorNext(iterator: u32) -> u32;
    fn IOObjectRelease(object: u32) -> i32;
    fn IORegistryEntryFromPath(port: u32, path: *const c_char) -> u32;
    fn IORegistryEntryCreateCFProperties(
        entry: u32,
        properties: *mut CfRef,
        allocator: CfRef,
        options: u32,
    ) -> i32;
    fn IORegistryEntryGetRegistryEntryID(entry: u32, id: *mut u64) -> i32;
    fn IORegistryEntryGetChildIterator(entry: u32, plane: *const c_char, iterator: *mut u32)
    -> i32;
    fn IOObjectConformsTo(object: u32, class_name: *const c_char) -> u8;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFStringCreateWithCString(allocator: CfRef, text: *const c_char, encoding: u32) -> CfRef;
    fn CFDictionaryGetValue(dictionary: CfRef, key: CfRef) -> CfRef;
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

/// A Core Foundation object created by the caller, released on drop.
struct Owned(CfRef);

impl Owned {
    fn new(reference: CfRef) -> Option<Self> {
        (!reference.is_null()).then_some(Self(reference))
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        // The reference was created by a `Create` or `Copy` function and is released exactly once.
        unsafe { CFRelease(self.0) }
    }
}

/// A registry entry or iterator handle, released on drop.
pub(crate) struct Object(u32);

impl Object {
    fn new(handle: u32) -> Option<Self> {
        (handle != 0).then_some(Self(handle))
    }

    /// The property `key` of this entry as a plist value. `None` when the entry lacks it or the
    /// value does not convert.
    pub(crate) fn property(&self, key: &CStr) -> Option<Value> {
        unsafe {
            let key = Owned::new(CFStringCreateWithCString(
                std::ptr::null(),
                key.as_ptr(),
                UTF8,
            ))?;
            // The properties are read as one dictionary and the key is looked up in it. Asking the
            // entry for a key it lacks and then releasing the key crashed in CoreFoundation.
            let mut properties: CfRef = std::ptr::null();
            if IORegistryEntryCreateCFProperties(self.0, &mut properties, std::ptr::null(), 0) != 0
            {
                return None;
            }
            let properties = Owned::new(properties)?;
            let value = CFDictionaryGetValue(properties.0, key.0);
            if value.is_null() {
                return None;
            }
            let data = Owned::new(CFPropertyListCreateData(
                std::ptr::null(),
                value,
                BINARY_PLIST,
                0,
                std::ptr::null_mut(),
            ))?;
            let length = CFDataGetLength(data.0);
            if !(1..=MAX_PROPERTY_BYTES).contains(&length) {
                return None;
            }
            let bytes = std::slice::from_raw_parts(CFDataGetBytePtr(data.0), length as usize);
            Value::from_reader(Cursor::new(bytes)).ok()
        }
    }

    /// The registry id that identifies this entry for as long as it exists.
    pub(crate) fn registry_id(&self) -> Option<u64> {
        let mut id = 0;
        (unsafe { IORegistryEntryGetRegistryEntryID(self.0, &mut id) } == 0).then_some(id)
    }
}

impl Object {
    /// The children of this entry in the service plane. Empty when the entry has none or the walk fails.
    pub(crate) fn children(&self) -> Vec<Object> {
        let mut iterator = 0;
        if unsafe { IORegistryEntryGetChildIterator(self.0, c"IOService".as_ptr(), &mut iterator) }
            != 0
        {
            return Vec::new();
        }
        let Some(iterator) = Object::new(iterator) else {
            return Vec::new();
        };
        let mut children = Vec::new();
        while let Some(child) = Object::new(unsafe { IOIteratorNext(iterator.0) }) {
            children.push(child);
        }
        children
    }

    /// Whether this entry is an instance of `class` or of a class that inherits from it.
    pub(crate) fn conforms_to(&self, class: &CStr) -> bool {
        unsafe { IOObjectConformsTo(self.0, class.as_ptr()) != 0 }
    }
}

impl Drop for Object {
    fn drop(&mut self) {
        // Every handle here came from a successful IOKit call and is released exactly once.
        unsafe { IOObjectRelease(self.0) };
    }
}

/// Every registry entry of `class`, in registry order. Empty when none exists or matching fails.
pub(crate) fn services(class: &CStr) -> Vec<Object> {
    let mut entries = Vec::new();
    unsafe {
        // The matching dictionary is consumed by the call, including on failure.
        let matching = IOServiceMatching(class.as_ptr());
        if matching.is_null() {
            return entries;
        }
        let mut iterator = 0;
        if IOServiceGetMatchingServices(0, matching, &mut iterator) != 0 {
            return entries;
        }
        let Some(iterator) = Object::new(iterator) else {
            return entries;
        };
        while let Some(entry) = Object::new(IOIteratorNext(iterator.0)) {
            entries.push(entry);
        }
    }
    entries
}

/// The entry at a registry path such as `IODeviceTree:/arm-io/pmgr`.
pub(crate) fn entry_at(path: &CStr) -> Option<Object> {
    Object::new(unsafe { IORegistryEntryFromPath(0, path.as_ptr()) })
}
