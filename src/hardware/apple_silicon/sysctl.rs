//! Typed reads of kernel values through `sysctlbyname`.

use super::pressure::{Failure, RawSwap};
use std::{
    ffi::CStr,
    io,
    mem::{self, MaybeUninit},
    os::raw::c_void,
    ptr,
};

const MAX_TEXT_BYTES: usize = 256;

/// The layout of `struct xsw_usage` of `<sys/sysctl.h>`. The fields that are never read keep the
/// layout complete.
#[repr(C)]
#[derive(Clone, Copy)]
#[allow(dead_code)]
struct SwapUsage {
    total: u64,
    available: u64,
    used: u64,
    page_size: u32,
    encrypted: u32,
}

/// Types for which every bit pattern of the right size is a valid value.
trait Plain: Copy {}

impl Plain for i32 {}
impl Plain for SwapUsage {}

fn failure_of(error: &io::Error) -> Failure {
    match error.raw_os_error() {
        Some(libc::ENOENT) => Failure::Missing,
        Some(libc::EPERM | libc::EACCES) => Failure::Denied,
        _ => Failure::Other,
    }
}

fn read_plain<T: Plain>(name: &CStr) -> Result<T, Failure> {
    let mut value = MaybeUninit::<T>::zeroed();
    let mut size = mem::size_of::<T>();
    let status = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            value.as_mut_ptr().cast::<c_void>(),
            &mut size,
            ptr::null_mut(),
            0,
        )
    };
    if status != 0 {
        return Err(failure_of(&io::Error::last_os_error()));
    }
    if size != mem::size_of::<T>() {
        return Err(Failure::Other);
    }
    Ok(unsafe { value.assume_init() })
}

/// A 32 bit integer value.
pub(crate) fn integer(name: &CStr) -> Result<i32, Failure> {
    read_plain(name)
}

/// A text value of at most 256 bytes.
pub(crate) fn text(name: &CStr) -> Result<String, Failure> {
    let mut buffer = [0u8; MAX_TEXT_BYTES];
    let mut size = buffer.len();
    let status = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            buffer.as_mut_ptr().cast::<c_void>(),
            &mut size,
            ptr::null_mut(),
            0,
        )
    };
    if status != 0 {
        return Err(failure_of(&io::Error::last_os_error()));
    }
    let bytes = &buffer[..size.min(buffer.len())];
    let end = bytes
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(bytes.len());
    Ok(String::from_utf8_lossy(&bytes[..end]).into_owned())
}

/// The swap usage of `vm.swapusage`.
pub(crate) fn swap_usage() -> Result<RawSwap, Failure> {
    let usage: SwapUsage = read_plain(c"vm.swapusage")?;
    Ok(RawSwap {
        total_bytes: usage.total,
        used_bytes: usage.used,
        encrypted: usage.encrypted != 0,
    })
}
