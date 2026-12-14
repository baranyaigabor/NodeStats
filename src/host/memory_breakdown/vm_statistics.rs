//! The macOS source: the virtual memory statistics of the Mach host.
//!
//! The rules follow Activity Monitor: `used` is the application memory, the anonymous pages that
//! are not purgeable, `cache` the file-backed and purgeable pages, `kernel` the wired memory and
//! `compressed` the physical memory the compressor occupies. Speculative pages are cache and not
//! free.

use super::{Basis, Breakdown, Part, balance};
#[cfg(target_os = "macos")]
#[allow(deprecated)] // libc exposes the stable Mach ABI that sysinfo already uses.
use libc::{
    HOST_VM_INFO64, HOST_VM_INFO64_COUNT, host_statistics64, mach_host_self, vm_statistics64,
};

/// The page counters the mapping needs, in pages.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Pages {
    pub(super) free: u64,
    pub(super) speculative: u64,
    pub(super) wired: u64,
    pub(super) compressor: u64,
    pub(super) external: u64,
    pub(super) internal: u64,
    pub(super) purgeable: u64,
}

/// Maps the counters to the partition of `physical` bytes.
pub(super) fn breakdown(pages: Pages, page_size: u64, physical: u64) -> Breakdown {
    let bytes = |count: u64| count.saturating_mul(page_size);
    let free = pages.free.saturating_sub(pages.speculative);
    let cache = pages.external + pages.purgeable;
    let used = pages.internal.saturating_sub(pages.purgeable);
    let requested = [
        (Part::Free, bytes(free)),
        (Part::Used, bytes(used)),
        (Part::Kernel, bytes(pages.wired)),
        (Part::Compressed, bytes(pages.compressor)),
        (Part::Cache, bytes(cache)),
    ];
    Breakdown {
        basis: Basis::MacosVmStatistics,
        physical,
        available: Some((bytes(free) + bytes(cache)).min(physical)),
        parts: balance(physical, &requested),
        missing: Vec::new(),
    }
}

/// Reads the counters of this machine.
#[cfg(target_os = "macos")]
#[allow(deprecated)] // libc exposes the stable Mach ABI that sysinfo already uses.
pub(super) fn read() -> Option<Breakdown> {
    let mut statistics: vm_statistics64 = unsafe { std::mem::zeroed() };
    let mut count = HOST_VM_INFO64_COUNT;
    let status = unsafe {
        host_statistics64(
            mach_host_self(),
            HOST_VM_INFO64,
            (&raw mut statistics).cast(),
            &mut count,
        )
    };
    let page_size = u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).ok()?;
    let physical = total_memory()?;
    (status == 0 && page_size > 0).then(|| {
        breakdown(
            Pages {
                free: u64::from(statistics.free_count),
                speculative: u64::from(statistics.speculative_count),
                wired: u64::from(statistics.wire_count),
                compressor: u64::from(statistics.compressor_page_count),
                external: u64::from(statistics.external_page_count),
                internal: u64::from(statistics.internal_page_count),
                purgeable: u64::from(statistics.purgeable_count),
            },
            page_size,
            physical,
        )
    })
}

#[cfg(target_os = "macos")]
fn total_memory() -> Option<u64> {
    let mut size: u64 = 0;
    let mut length = size_of::<u64>();
    let status = unsafe {
        libc::sysctlbyname(
            c"hw.memsize".as_ptr(),
            (&raw mut size).cast(),
            &mut length,
            std::ptr::null_mut(),
            0,
        )
    };
    (status == 0 && length == size_of::<u64>() && size > 0).then_some(size)
}
