//! Time sources for the scheduler, replaceable in tests.

#[cfg(test)]
use std::sync::{Arc, Mutex};
#[cfg(test)]
use std::time::Duration;
use std::time::Instant;
use time::OffsetDateTime;

/// A monotonic clock paired with the wall clock.
pub(crate) trait Clock: Send + Sync + 'static {
    /// The monotonic time used for pacing and ages.
    fn now(&self) -> Instant;
    /// The wall time recorded as `collectedAt`.
    fn wall(&self) -> OffsetDateTime;
}

/// The operating system clock.
pub(crate) struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> Instant {
        Instant::now()
    }

    fn wall(&self) -> OffsetDateTime {
        OffsetDateTime::now_utc()
    }
}

/// A clock that only moves when a test advances it.
#[cfg(test)]
pub(crate) struct ManualClock {
    base: Instant,
    wall_base: OffsetDateTime,
    elapsed: Mutex<Duration>,
}

#[cfg(test)]
impl ManualClock {
    /// Starts at a fixed wall time so tests can compare `collectedAt` exactly.
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            base: Instant::now(),
            wall_base: OffsetDateTime::UNIX_EPOCH,
            elapsed: Mutex::new(Duration::ZERO),
        })
    }

    /// Moves both clocks forward.
    pub(crate) fn advance(&self, by: Duration) {
        *self.elapsed.lock().unwrap() += by;
    }

    /// The simulated time since the clock was created.
    pub(crate) fn elapsed(&self) -> Duration {
        *self.elapsed.lock().unwrap()
    }
}

#[cfg(test)]
impl Clock for ManualClock {
    fn now(&self) -> Instant {
        self.base + self.elapsed()
    }

    fn wall(&self) -> OffsetDateTime {
        self.wall_base + self.elapsed()
    }
}
