//! The native AppleSMC client.
//!
//! The `AppleSMC` service accepts a user client from a normal account. One struct call selects
//! the operation: first the key info (size and type), then the key bytes. The struct layout is
//! the one the kernel driver expects and is 80 bytes.

use super::{
    Fans,
    smc::{FanMetadata, KeySource, KeyValue, read_fans_cached},
};
use std::{
    ffi::{c_char, c_void},
    mem::size_of,
    sync::Mutex,
};

type CfRef = *const c_void;

const SERVICE: &std::ffi::CStr = c"AppleSMC";
const HANDLE_YPC_EVENT: u32 = 2;
const COMMAND_READ_BYTES: u8 = 5;
const COMMAND_READ_KEY_INFO: u8 = 9;
const KERN_SUCCESS: i32 = 0;
const MAX_KEY_BYTES: u32 = 32;
const OPEN_FAILED: &str = "The AppleSMC service could not be opened.";

#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    fn IOServiceMatching(name: *const c_char) -> CfRef;
    fn IOServiceGetMatchingService(main_port: u32, matching: CfRef) -> u32;
    fn IOServiceOpen(service: u32, owning_task: u32, kind: u32, connection: *mut u32) -> i32;
    fn IOServiceClose(connection: u32) -> i32;
    fn IOObjectRelease(object: u32) -> i32;
    fn IOConnectCallStructMethod(
        connection: u32,
        selector: u32,
        input: *const c_void,
        input_size: usize,
        output: *mut c_void,
        output_size: *mut usize,
    ) -> i32;
}

unsafe extern "C" {
    static mach_task_self_: u32;
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Version {
    major: u8,
    minor: u8,
    build: u8,
    reserved: u8,
    release: u16,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct PowerLimit {
    version: u16,
    length: u16,
    cpu: u32,
    gpu: u32,
    memory: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct KeyInfo {
    data_size: u32,
    data_type: u32,
    attributes: u8,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct KeyData {
    key: u32,
    version: Version,
    power_limit: PowerLimit,
    key_info: KeyInfo,
    result: u8,
    status: u8,
    command: u8,
    data32: u32,
    bytes: [u8; 32],
}

struct Connection {
    connection: u32,
}

impl Connection {
    fn open() -> Option<Self> {
        unsafe {
            let matching = IOServiceMatching(SERVICE.as_ptr());
            if matching.is_null() {
                return None;
            }
            let service = IOServiceGetMatchingService(0, matching);
            if service == 0 {
                return None;
            }
            let mut connection = 0;
            let status = IOServiceOpen(service, mach_task_self_, 0, &raw mut connection);
            IOObjectRelease(service);
            (status == KERN_SUCCESS && connection != 0).then_some(Self { connection })
        }
    }

    fn call(&self, input: &KeyData) -> Option<KeyData> {
        let mut output = KeyData::default();
        let mut output_size = size_of::<KeyData>();
        let status = unsafe {
            IOConnectCallStructMethod(
                self.connection,
                HANDLE_YPC_EVENT,
                std::ptr::from_ref(input).cast(),
                size_of::<KeyData>(),
                std::ptr::from_mut(&mut output).cast(),
                &raw mut output_size,
            )
        };
        (status == KERN_SUCCESS && output.result == 0).then_some(output)
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        unsafe { IOServiceClose(self.connection) };
    }
}

impl KeySource for Connection {
    fn read(&mut self, key: [u8; 4]) -> Option<KeyValue> {
        let key = u32::from_be_bytes(key);
        let info = self.call(&KeyData {
            key,
            command: COMMAND_READ_KEY_INFO,
            ..KeyData::default()
        })?;
        let size = info.key_info.data_size;
        if size == 0 || size > MAX_KEY_BYTES {
            return None;
        }
        let value = self.call(&KeyData {
            key,
            key_info: KeyInfo {
                data_size: size,
                ..KeyInfo::default()
            },
            command: COMMAND_READ_BYTES,
            ..KeyData::default()
        })?;
        Some(KeyValue {
            data_type: info.key_info.data_type.to_be_bytes(),
            bytes: value.bytes[..size as usize].to_vec(),
        })
    }
}

struct CachedSmc {
    connection: Connection,
    metadata: FanMetadata,
}

static SMC: Mutex<Option<CachedSmc>> = Mutex::new(None);

/// Reads the fans through a persistent AppleSMC user client, caching static keys (`FNum`, `Mn`,
/// `Mx`) so only `F{n}Ac` is queried on each tick. Reopens the handle on error and closes on drop.
pub(super) fn read() -> Fans {
    let mut guard = SMC.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        let Some(connection) = Connection::open() else {
            return Fans::Unavailable(OPEN_FAILED);
        };
        *guard = Some(CachedSmc {
            connection,
            metadata: FanMetadata::default(),
        });
    }
    let Some(cached) = guard.as_mut() else {
        return Fans::Unavailable(OPEN_FAILED);
    };
    let result = read_fans_cached(&mut cached.connection, &mut cached.metadata);
    if matches!(result, Fans::Unavailable(_)) {
        // Drop and reopen once on error in case the connection went stale (e.g. sleep/wake).
        *guard = None;
        let Some(mut connection) = Connection::open() else {
            return result;
        };
        let mut metadata = FanMetadata::default();
        let retry = read_fans_cached(&mut connection, &mut metadata);
        if !matches!(retry, Fans::Unavailable(_)) {
            *guard = Some(CachedSmc {
                connection,
                metadata,
            });
        }
        return retry;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_key_struct_has_the_size_the_smc_driver_expects() {
        assert_eq!(size_of::<KeyData>(), 80);
    }

    #[test]
    fn this_mac_answers_with_fans_or_says_it_has_none() {
        match read() {
            Fans::Present(fans) => {
                assert!(!fans.is_empty());
                assert!(fans.iter().all(|fan| fan.rpm >= 0.0));
            }
            Fans::NoFan | Fans::Unavailable(_) => {}
        }
    }
}
