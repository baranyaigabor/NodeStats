//! The Linux source: `/proc/meminfo`.
//!
//! `used` is anonymous plus shared memory, `cache` the reclaimable page cache without the shared
//! memory it contains, `kernel` the slab that cannot be reclaimed plus kernel stacks and page
//! tables, and `free` the memory that holds nothing.

use super::{Basis, Breakdown, Part, balance};
use std::collections::BTreeMap;

const KIBIBYTE: u64 = 1024;

/// Reads the `Key:   value kB` lines. A value without a number is skipped.
pub(super) fn fields(text: &str) -> BTreeMap<&str, u64> {
    text.lines()
        .filter_map(|line| {
            let (key, rest) = line.split_once(':')?;
            let mut words = rest.split_whitespace();
            let number: u64 = words.next()?.parse().ok()?;
            let unit = if words.next() == Some("kB") {
                KIBIBYTE
            } else {
                1
            };
            Some((key.trim(), number.checked_mul(unit)?))
        })
        .collect()
}

/// Builds the breakdown. `None` means the capacity itself is not stated.
pub(super) fn parse(text: &str) -> Option<Breakdown> {
    let fields = fields(text);
    let physical = fields.get("MemTotal").copied().filter(|total| *total > 0)?;
    let get = |key: &str| fields.get(key).copied();
    let mut requested = Vec::new();
    let mut missing = Vec::new();
    let free = get("MemFree");
    let cache = get("Cached").map(|cached| {
        let reclaimable = get("Buffers").unwrap_or(0) + cached + get("SReclaimable").unwrap_or(0);
        reclaimable.saturating_sub(get("Shmem").unwrap_or(0))
    });
    let used = get("AnonPages").map(|anonymous| anonymous + get("Shmem").unwrap_or(0));
    let kernel = get("SUnreclaim")
        .map(|slab| slab + get("KernelStack").unwrap_or(0) + get("PageTables").unwrap_or(0));
    for (part, value) in [
        (Part::Free, free),
        (Part::Used, used),
        (Part::Cache, cache),
        (Part::Kernel, kernel),
    ] {
        match value {
            Some(bytes) => requested.push((part, bytes)),
            None => missing.push(part),
        }
    }
    let available = get("MemAvailable")
        .or_else(|| Some(free? + cache.unwrap_or(0)))
        .map(|bytes| bytes.min(physical));
    Some(Breakdown {
        basis: Basis::LinuxMeminfo,
        physical,
        available,
        parts: balance(physical, &requested),
        missing,
    })
}
