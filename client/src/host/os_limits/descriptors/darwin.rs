//! File descriptor counters of macOS.
//!
//! The system counters are `kern.num_files` against `kern.maxfiles`. The open descriptors of a
//! process are listed through `proc_pidinfo(PROC_PIDLISTFDS)` of `libproc`, which an unprivileged
//! agent may call for its own user's processes only. The kernel states no soft limit of another
//! process, so the processes carry a count without a limit and never a limit of zero.

use super::{Counted, Descriptors, Limit, ProcessTable, Usage, scan};
use std::{ffi::CStr, io, mem, os::raw::c_void, ptr, time::Instant};

const PROC_ALL_PIDS: u32 = 1;
const INITIAL_DESCRIPTOR_SLOTS: usize = 4096;
const MAX_DESCRIPTOR_SLOTS: usize = 1 << 20;
const NAME_BYTES: usize = 256;
const PID_HEADROOM_PERCENT: usize = 25;

fn integer(name: &CStr) -> Option<i32> {
    let mut value = 0i32;
    let mut size = mem::size_of::<i32>();
    let status = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            ptr::from_mut(&mut value).cast::<c_void>(),
            &mut size,
            ptr::null_mut(),
            0,
        )
    };
    (status == 0 && size == mem::size_of::<i32>()).then_some(value)
}

/// The open files of the whole system against `kern.maxfiles`.
pub(in crate::host::os_limits) fn system() -> Option<Usage> {
    let used = u64::try_from(integer(c"kern.num_files")?).ok()?;
    let limit = integer(c"kern.maxfiles")
        .and_then(|value| u64::try_from(value).ok())
        .map(Limit::Finite);
    Some(Usage::new(used, limit))
}

/// The process table of `libproc`.
struct Libproc {
    slots: Vec<libc::proc_fdinfo>,
}

impl Libproc {
    fn new() -> Self {
        Self { slots: Vec::new() }
    }

    fn grow(&mut self, slots: usize) {
        self.slots.resize(
            slots,
            libc::proc_fdinfo {
                proc_fd: 0,
                proc_fdtype: 0,
            },
        );
    }
}

fn last_error() -> Option<i32> {
    io::Error::last_os_error().raw_os_error()
}

impl ProcessTable for Libproc {
    fn pids(&mut self) -> Vec<u32> {
        let needed = unsafe { libc::proc_listpids(PROC_ALL_PIDS, 0, ptr::null_mut(), 0) };
        let Ok(needed) = usize::try_from(needed) else {
            return Vec::new();
        };
        let capacity = needed / mem::size_of::<libc::pid_t>() * (100 + PID_HEADROOM_PERCENT) / 100;
        let mut pids: Vec<libc::pid_t> = vec![0; capacity];
        let written = unsafe {
            libc::proc_listpids(
                PROC_ALL_PIDS,
                0,
                pids.as_mut_ptr().cast::<c_void>(),
                i32::try_from(pids.len() * mem::size_of::<libc::pid_t>()).unwrap_or(i32::MAX),
            )
        };
        let count = usize::try_from(written).unwrap_or(0) / mem::size_of::<libc::pid_t>();
        pids.truncate(count);
        pids.into_iter()
            .filter_map(|pid| u32::try_from(pid).ok())
            .filter(|pid| *pid > 0)
            .collect()
    }

    fn count(&mut self, pid: u32) -> Counted {
        let Ok(pid) = i32::try_from(pid) else {
            return Counted::Vanished;
        };
        if self.slots.is_empty() {
            self.grow(INITIAL_DESCRIPTOR_SLOTS);
        }
        loop {
            let capacity = self.slots.len() * mem::size_of::<libc::proc_fdinfo>();
            let written = unsafe {
                libc::proc_pidinfo(
                    pid,
                    libc::PROC_PIDLISTFDS,
                    0,
                    self.slots.as_mut_ptr().cast::<c_void>(),
                    i32::try_from(capacity).unwrap_or(i32::MAX),
                )
            };
            if written <= 0 {
                return match last_error() {
                    Some(libc::EPERM | libc::EACCES) => Counted::Unreadable,
                    _ => Counted::Vanished,
                };
            }
            let written = usize::try_from(written).unwrap_or(0);
            if written < capacity || self.slots.len() >= MAX_DESCRIPTOR_SLOTS {
                return Counted::Open((written / mem::size_of::<libc::proc_fdinfo>()) as u64);
            }
            self.grow(self.slots.len() * 2);
        }
    }

    fn name(&mut self, pid: u32) -> String {
        let Ok(pid) = i32::try_from(pid) else {
            return String::new();
        };
        let mut buffer = [0u8; NAME_BYTES];
        let length = unsafe {
            libc::proc_name(pid, buffer.as_mut_ptr().cast::<c_void>(), NAME_BYTES as u32)
        };
        let length = usize::try_from(length).unwrap_or(0).min(NAME_BYTES);
        String::from_utf8_lossy(&buffer[..length]).into_owned()
    }

    fn limit(&mut self, _pid: u32) -> Option<Limit> {
        None
    }
}

/// Reads the system counters and scans the processes until `deadline`.
pub(in crate::host::os_limits) fn read(deadline: Instant) -> Descriptors {
    scan(system(), &mut Libproc::new(), deadline)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_system_counters_state_a_used_count_and_a_limit() {
        let usage = system().expect("kern.num_files is readable without privileges");
        let value = serde_json::to_value(&usage).unwrap();
        assert!(value["used"].as_u64().unwrap() > 0);
        assert!(value["limit"].as_u64().unwrap() >= value["used"].as_u64().unwrap());
    }

    #[test]
    fn the_own_process_is_listed_with_at_least_the_standard_streams() {
        let mut table = Libproc::new();
        assert!(table.pids().contains(&std::process::id()));
        let Counted::Open(count) = table.count(std::process::id()) else {
            panic!("the own process is always readable");
        };
        assert!(count >= 3);
        assert!(!table.name(std::process::id()).is_empty());
        assert_eq!(table.limit(std::process::id()), None);
    }

    #[test]
    fn a_process_that_does_not_exist_is_skipped() {
        let mut table = Libproc::new();
        assert!(matches!(table.count(i32::MAX as u32), Counted::Vanished));
    }

    #[test]
    fn a_scan_ranks_processes_without_a_limit_by_their_count() {
        let report =
            serde_json::to_value(read(Instant::now() + std::time::Duration::from_secs(5))).unwrap();
        assert_eq!(report["state"], "ok");
        assert!(report["scanned"].as_u64().unwrap() > 0);
        let processes = report["processes"].as_array().unwrap();
        assert!(!processes.is_empty());
        let counts: Vec<u64> = processes
            .iter()
            .map(|process| process["used"].as_u64().unwrap())
            .collect();
        assert!(counts.windows(2).all(|pair| pair[0] >= pair[1]));
        assert!(
            processes
                .iter()
                .all(|process| process.get("limit").is_none())
        );
    }
}
