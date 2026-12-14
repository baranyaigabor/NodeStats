//! The Windows source: the records of `GetSystemCpuSetInformation`.
//!
//! The records are variable sized. The parser reads the documented offsets of
//! `SYSTEM_CPU_SET_INFORMATION` from the raw bytes, so a fixture can exercise it anywhere.

use super::{MAX_CPUS, Processor};
#[cfg(target_os = "windows")]
use windows_sys::Win32::System::SystemInformation::GetSystemCpuSetInformation;

const HEADER_LEN: usize = 8;
const CPU_SET_TYPE: u32 = 0;
const GROUP_OFFSET: usize = 12;
const LOGICAL_INDEX_OFFSET: usize = 14;
const EFFICIENCY_CLASS_OFFSET: usize = 18;
const RECORD_LEN: usize = 20;
const GROUP_WIDTH: u32 = 64;
#[cfg(target_os = "windows")]
const MAX_BUFFER: usize = 1024 * 1024;

/// Parses a buffer of CPU set records. Parsing stops at the first record that does not fit the
/// buffer, so a truncated buffer yields the processors before the damage.
pub(super) fn parse(buffer: &[u8]) -> Vec<Processor> {
    let mut processors = Vec::new();
    let mut offset = 0;
    while offset + HEADER_LEN <= buffer.len() && processors.len() <= MAX_CPUS {
        let size = u32_at(buffer, offset) as usize;
        if size < HEADER_LEN || offset + size > buffer.len() {
            break;
        }
        let record = &buffer[offset..offset + size];
        if u32_at(record, 4) == CPU_SET_TYPE && size >= RECORD_LEN {
            let group = u32::from(u16::from_le_bytes([
                record[GROUP_OFFSET],
                record[GROUP_OFFSET + 1],
            ]));
            processors.push(Processor {
                os_id: group * GROUP_WIDTH + u32::from(record[LOGICAL_INDEX_OFFSET]),
                online: true,
                rank: Some(u32::from(record[EFFICIENCY_CLASS_OFFSET])),
                ..Processor::default()
            });
        }
        offset += size;
    }
    processors
}

fn u32_at(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

/// Asks Windows for the CPU set records of the whole system.
#[cfg(target_os = "windows")]
pub(super) fn read() -> Option<Vec<u8>> {
    let mut length = 0u32;
    unsafe {
        GetSystemCpuSetInformation(
            std::ptr::null_mut(),
            0,
            &mut length,
            std::ptr::null_mut(),
            0,
        );
    }
    if length == 0 || length as usize > MAX_BUFFER {
        return None;
    }
    let mut storage = vec![0u64; (length as usize).div_ceil(size_of::<u64>())];
    let ok = unsafe {
        GetSystemCpuSetInformation(
            storage.as_mut_ptr().cast(),
            length,
            &mut length,
            std::ptr::null_mut(),
            0,
        )
    };
    if ok == 0 || length as usize > storage.len() * size_of::<u64>() {
        return None;
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(storage.as_ptr().cast::<u8>(), length as usize) };
    Some(bytes.to_vec())
}
