//! Turns an interrupt of the command line run into a cancel request.

use super::control::Cancel;
use std::{
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};

const POLL_INTERVAL: Duration = Duration::from_millis(100);
static INTERRUPTED: AtomicBool = AtomicBool::new(false);

fn mark_interrupted() {
    INTERRUPTED.store(true, Ordering::SeqCst);
}

#[cfg(unix)]
mod platform {
    extern "C" fn on_signal(_signal: libc::c_int) {
        super::mark_interrupted();
    }

    /// Routes SIGINT and SIGTERM to a flag, which is all a signal handler may safely touch.
    pub(super) fn register() {
        let handler = on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
        for signal in [libc::SIGINT, libc::SIGTERM] {
            unsafe {
                libc::signal(signal, handler);
            }
        }
    }
}

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::System::Console::{
        CTRL_BREAK_EVENT, CTRL_C_EVENT, SetConsoleCtrlHandler,
    };

    const HANDLED: i32 = 1;
    const NOT_HANDLED: i32 = 0;

    extern "system" fn on_control(kind: u32) -> i32 {
        if kind == CTRL_C_EVENT || kind == CTRL_BREAK_EVENT {
            super::mark_interrupted();
            HANDLED
        } else {
            NOT_HANDLED
        }
    }

    /// Routes Ctrl+C and Ctrl+Break to a flag instead of ending the process.
    pub(super) fn register() {
        unsafe {
            SetConsoleCtrlHandler(Some(on_control), HANDLED);
        }
    }
}

#[cfg(not(any(unix, windows)))]
mod platform {
    pub(super) fn register() {}
}

/// Cancels `cancel` when the user interrupts the process, where the platform allows it.
///
/// A watcher thread forwards the flag the platform handler sets. Where no handler exists the
/// next run removes the scratch directory an interrupted run left.
pub(super) fn cancel_on_interrupt(cancel: &Cancel) {
    platform::register();
    let cancel = cancel.clone();
    thread::spawn(move || {
        while !INTERRUPTED.load(Ordering::SeqCst) {
            thread::sleep(POLL_INTERVAL);
        }
        cancel.cancel();
    });
}
