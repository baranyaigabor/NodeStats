//! A signal that ends the control channel and wakes every sleeping wait at once.

use std::{
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

/// A one-way switch shared between the owner of the channel and its thread.
#[derive(Clone, Default)]
pub(crate) struct StopSignal {
    state: Arc<(Mutex<bool>, Condvar)>,
}

impl StopSignal {
    /// A signal that is not set.
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Sets the signal and wakes every waiter.
    pub(crate) fn trigger(&self) {
        let (flag, wake) = &*self.state;
        *flag.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = true;
        wake.notify_all();
    }

    /// Whether the signal is set.
    pub(crate) fn is_set(&self) -> bool {
        *self
            .state
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Sleeps up to `duration` and returns early with `true` once the signal is set.
    pub(crate) fn wait(&self, duration: Duration) -> bool {
        let (flag, wake) = &*self.state;
        let deadline = Instant::now() + duration;
        let mut stopped = flag.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        while !*stopped {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            stopped = wake
                .wait_timeout(stopped, remaining)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    #[test]
    fn a_wait_runs_its_full_length_without_a_signal() {
        let signal = StopSignal::new();
        let started = Instant::now();
        assert!(!signal.wait(Duration::from_millis(60)));
        assert!(started.elapsed() >= Duration::from_millis(60));
        assert!(!signal.is_set());
    }

    #[test]
    fn a_signal_wakes_a_sleeping_wait_at_once() {
        let signal = StopSignal::new();
        let remote = signal.clone();
        let waiter = thread::spawn(move || {
            let started = Instant::now();
            (remote.wait(Duration::from_secs(30)), started.elapsed())
        });
        thread::sleep(Duration::from_millis(30));
        signal.trigger();
        let (stopped, elapsed) = waiter.join().unwrap();
        assert!(stopped && elapsed < Duration::from_secs(5));
        assert!(signal.is_set());
        assert!(signal.wait(Duration::from_secs(30)));
    }
}
