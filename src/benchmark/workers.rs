//! Scheduling of the worker threads of a load run: the lowest priority and the pinning to a core.
//!
//! A worker runs at the lowest priority the platform offers without leaving the performance
//! cores (`nice 19` on Linux, the utility quality of service class on macOS, the idle thread
//! priority on Windows), so the machine stays usable during a run. Pinning to a core exists on
//! Linux and Windows. macOS does not allow it, which the stability report states.

use serde::{Deserialize, Serialize};

/// Whether the operating system lets a thread be pinned to a core.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Pinning {
    /// Every worker runs on its own core.
    Pinned,
    /// The platform allows pinning, but at least one worker could not be pinned.
    Partial,
    /// The platform does not allow pinning.
    Unsupported,
}

impl Pinning {
    /// The state of pinning after `pinned` of `workers` workers were pinned.
    pub(crate) fn of(pinned: usize, workers: usize) -> Self {
        if !SUPPORTED {
            Self::Unsupported
        } else if pinned >= workers {
            Self::Pinned
        } else {
            Self::Partial
        }
    }
}

/// Whether this platform can pin a thread to a core at all.
pub(crate) const SUPPORTED: bool = cfg!(any(target_os = "linux", windows));

/// Lowers the priority of the calling thread to the lowest the platform offers for useful work.
pub(crate) fn lower_priority() {
    platform::lower_priority();
}

/// Pins the calling thread to logical core `core` modulo the core count. Returns whether it worked.
pub(crate) fn pin_to_core(core: usize) -> bool {
    platform::pin_to_core(core)
}

#[cfg(target_os = "linux")]
mod platform {
    use std::{mem::size_of, thread};

    const LOWEST_NICE: libc::c_int = 19;

    pub(super) fn lower_priority() {
        let thread_id = unsafe { libc::gettid() };
        let Ok(id) = libc::id_t::try_from(thread_id) else {
            return;
        };
        unsafe {
            libc::setpriority(libc::PRIO_PROCESS, id, LOWEST_NICE);
        }
    }

    pub(super) fn pin_to_core(core: usize) -> bool {
        let cores = thread::available_parallelism().map_or(1, usize::from);
        let mut set: libc::cpu_set_t = unsafe { std::mem::zeroed() };
        unsafe {
            libc::CPU_SET(core % cores, &mut set);
            libc::sched_setaffinity(0, size_of::<libc::cpu_set_t>(), &set) == 0
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    pub(super) fn lower_priority() {
        unsafe {
            libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_UTILITY, 0);
        }
    }

    pub(super) fn pin_to_core(_core: usize) -> bool {
        false
    }
}

#[cfg(windows)]
mod platform {
    use std::thread;
    use windows_sys::Win32::System::Threading::{
        GetCurrentThread, SetThreadAffinityMask, SetThreadPriority, THREAD_PRIORITY_IDLE,
    };

    pub(super) fn lower_priority() {
        unsafe {
            SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_IDLE);
        }
    }

    pub(super) fn pin_to_core(core: usize) -> bool {
        let cores = thread::available_parallelism().map_or(1, usize::from);
        let bits = usize::BITS as usize;
        if cores > bits {
            return false;
        }
        let mask = 1_usize << (core % cores);
        unsafe { SetThreadAffinityMask(GetCurrentThread(), mask) != 0 }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
mod platform {
    pub(super) fn lower_priority() {}

    pub(super) fn pin_to_core(_core: usize) -> bool {
        false
    }
}
