//! Turns an interrupt of the command line run into a cancel request.

use super::control::Cancel;

#[cfg(unix)]
mod platform {
    use super::Cancel;
    use std::{
        sync::atomic::{AtomicBool, Ordering},
        thread,
        time::Duration,
    };

    const POLL_INTERVAL: Duration = Duration::from_millis(100);
    static INTERRUPTED: AtomicBool = AtomicBool::new(false);

    extern "C" fn on_signal(_signal: libc::c_int) {
        INTERRUPTED.store(true, Ordering::SeqCst);
    }

    /// Cancels the run when the process gets SIGINT or SIGTERM. The handler only sets a flag,
    /// which is all a signal handler may safely do. A watcher thread forwards it.
    pub(super) fn install(cancel: Cancel) {
        let handler = on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
        for signal in [libc::SIGINT, libc::SIGTERM] {
            unsafe {
                libc::signal(signal, handler);
            }
        }
        thread::spawn(move || {
            while !INTERRUPTED.load(Ordering::SeqCst) {
                thread::sleep(POLL_INTERVAL);
            }
            cancel.cancel();
        });
    }
}

#[cfg(not(unix))]
mod platform {
    use super::Cancel;

    /// Windows ends the process on Ctrl+C. The next run removes the scratch directory it left.
    pub(super) fn install(_cancel: Cancel) {}
}

/// Cancels `cancel` when the user interrupts the process, where the platform allows it.
pub(super) fn cancel_on_interrupt(cancel: &Cancel) {
    platform::install(cancel.clone());
}
