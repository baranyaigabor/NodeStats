//! Bounded scans of the system log for disk I/O errors and machine checks.
//!
//! A scan runs one external reader per platform (`log show` on macOS, `journalctl -k` or `dmesg`
//! on Linux, the System event log through PowerShell on Windows). Every scan is bounded in time
//! window, output size and run time, and its result is cached, so the slow tier never re-reads a
//! log it just read. A scan that cannot run reports why and never counts as a clean log.

#[cfg(any(target_os = "linux", test))]
pub(crate) mod linux;
#[cfg(any(target_os = "macos", test))]
pub(crate) mod macos;
#[cfg(any(windows, test))]
pub(crate) mod windows;

use std::time::{Duration, Instant};

/// How long a scan result is reused before the log is read again.
pub(crate) const CACHE_TTL: Duration = Duration::from_secs(30 * 60);
/// The log window of every scan, in hours.
pub(crate) const WINDOW_HOURS: u64 = 24;
/// The longest one scan may run.
pub(crate) const SCAN_TIMEOUT: Duration = Duration::from_secs(40);

/// What a scan found in the log window.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Findings {
    /// Events that point at a failing drive or a transfer that lost data.
    pub(crate) disk_io_errors: u32,
    /// Command errors a controller logged that are usually aborted commands and not data loss.
    pub(crate) disk_soft_errors: u32,
    /// The models of the external drives the log names in its disk errors, each once. Only macOS names them.
    pub(crate) external_drives: Vec<String>,
    /// Corrected machine check or hardware error events.
    pub(crate) machine_checks_corrected: u32,
    /// Fatal machine check events.
    pub(crate) machine_checks_fatal: u32,
}

/// The outcome of a scan: findings, or the reason the log could not be read.
pub(crate) type Scan = Result<Findings, String>;

/// Reads the log of this machine once, within the bounds of the module.
pub(crate) fn scan_platform() -> Scan {
    #[cfg(target_os = "linux")]
    {
        linux::scan()
    }
    #[cfg(target_os = "macos")]
    {
        macos::scan()
    }
    #[cfg(windows)]
    {
        windows::scan()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        Err("The system log is not read on this platform.".to_owned())
    }
}

/// Runs a scan and keeps its result for [`CACHE_TTL`].
pub(crate) struct CachedScanner {
    scan: Box<dyn FnMut() -> Scan + Send>,
    ttl: Duration,
    last: Option<(Instant, Scan)>,
}

impl CachedScanner {
    /// A scanner that reads the log of this machine.
    pub(crate) fn platform() -> Self {
        Self::with(Box::new(scan_platform), CACHE_TTL)
    }

    /// A scanner that calls `scan` at most once per `ttl`.
    pub(crate) fn with(scan: Box<dyn FnMut() -> Scan + Send>, ttl: Duration) -> Self {
        Self {
            scan,
            ttl,
            last: None,
        }
    }

    /// The cached result, or a fresh scan when the cache expired.
    pub(crate) fn scan(&mut self, now: Instant) -> Scan {
        if let Some((at, result)) = &self.last
            && now.saturating_duration_since(*at) < self.ttl
        {
            return result.clone();
        }
        let result = (self.scan)();
        self.last = Some((now, result.clone()));
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    };

    fn counting(calls: &Arc<AtomicU32>) -> Box<dyn FnMut() -> Scan + Send> {
        let calls = Arc::clone(calls);
        Box::new(move || {
            let number = calls.fetch_add(1, Ordering::SeqCst) + 1;
            Ok(Findings {
                disk_io_errors: number,
                ..Findings::default()
            })
        })
    }

    #[test]
    fn a_result_is_reused_until_the_cache_expires() {
        let calls = Arc::new(AtomicU32::new(0));
        let mut scanner = CachedScanner::with(counting(&calls), Duration::from_secs(60));
        let start = Instant::now();
        assert_eq!(scanner.scan(start).unwrap().disk_io_errors, 1);
        assert_eq!(
            scanner
                .scan(start + Duration::from_secs(59))
                .unwrap()
                .disk_io_errors,
            1
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            scanner
                .scan(start + Duration::from_secs(60))
                .unwrap()
                .disk_io_errors,
            2
        );
    }

    #[test]
    fn a_failed_scan_is_cached_too_so_a_slow_log_is_not_retried_every_tick() {
        let calls = Arc::new(AtomicU32::new(0));
        let counter = Arc::clone(&calls);
        let mut scanner = CachedScanner::with(
            Box::new(move || {
                counter.fetch_add(1, Ordering::SeqCst);
                Err("timed out".to_owned())
            }),
            Duration::from_secs(60),
        );
        let start = Instant::now();
        assert!(scanner.scan(start).is_err());
        assert!(scanner.scan(start + Duration::from_secs(5)).is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}
