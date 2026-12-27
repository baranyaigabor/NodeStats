//! Memory the system can hand out at once, including the caches macOS keeps in use on purpose.

use std::time::{Duration, Instant};

const REFRESH: Duration = Duration::from_secs(5);

/// The memory a stress run may count on besides what the operating system calls available.
///
/// macOS keeps its free memory low and fills the rest with reclaimable caches, so the free figure
/// alone would stop a healthy run. Other platforms report an available figure that already
/// includes the caches and need no second reading.
pub(super) struct ReclaimableMemory {
    checked: Option<Instant>,
    latest: Option<u64>,
}

impl ReclaimableMemory {
    pub(super) fn new() -> Self {
        Self {
            checked: None,
            latest: None,
        }
    }

    /// The cached figure in bytes, refreshed at most every few seconds because asking costs a process.
    pub(super) fn bytes(&mut self) -> Option<u64> {
        let stale = self.checked.is_none_or(|at| at.elapsed() >= REFRESH);
        if stale {
            self.latest = read();
            self.checked = Some(Instant::now());
        }
        self.latest
    }
}

/// Adds up the free, speculative, inactive and purgeable pages of a `vm_stat` listing.
#[cfg(any(target_os = "macos", test))]
pub(super) fn parse_vm_stat(output: &str) -> Option<u64> {
    let header = output.lines().next()?;
    let page_size: u64 = header
        .split("page size of ")
        .nth(1)?
        .split_whitespace()
        .next()?
        .parse()
        .ok()?;
    let pages: u64 = output
        .lines()
        .filter_map(|line| {
            let (name, count) = line.split_once(':')?;
            matches!(
                name.trim(),
                "Pages free" | "Pages speculative" | "Pages inactive" | "Pages purgeable"
            )
            .then(|| count.trim().trim_end_matches('.').parse::<u64>().ok())
            .flatten()
        })
        .sum();
    (pages > 0).then(|| pages.saturating_mul(page_size))
}

#[cfg(target_os = "macos")]
fn read() -> Option<u64> {
    let output = std::process::Command::new("/usr/bin/vm_stat")
        .output()
        .ok()?;
    parse_vm_stat(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(not(target_os = "macos"))]
fn read() -> Option<u64> {
    None
}
