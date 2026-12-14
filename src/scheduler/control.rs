//! Shared cadence and shutdown state of every worker of one scheduler.

use std::{
    sync::{Condvar, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use super::tier::Tier;

/// Per-tier cadence bounds, indexed by [`Tier::index`].
pub(crate) type Bounds = [(Duration, Duration); 3];

#[derive(Debug)]
struct State {
    intervals: [Duration; 3],
    stopped: bool,
    generation: u64,
}

/// Live cadences, the stop flag and the wake-up channel of the workers.
#[derive(Debug)]
pub(crate) struct Control {
    state: Mutex<State>,
    wake: Condvar,
    bounds: Bounds,
}

impl Control {
    /// The production bounds of every tier.
    pub(crate) fn default_bounds() -> Bounds {
        Tier::ALL.map(Tier::bounds)
    }

    /// Starts with the given cadences, clamped to `bounds`.
    pub(crate) fn new(intervals: [Duration; 3], bounds: Bounds) -> Self {
        let clamped = Tier::ALL.map(|tier| clamp(intervals[tier.index()], bounds[tier.index()]));
        Self {
            state: Mutex::new(State {
                intervals: clamped,
                stopped: false,
                generation: 0,
            }),
            wake: Condvar::new(),
            bounds,
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The current cadence of a tier.
    pub(crate) fn interval(&self, tier: Tier) -> Duration {
        self.lock().intervals[tier.index()]
    }

    /// Changes a cadence and wakes every worker so it can re-pace immediately.
    pub(crate) fn set_interval(&self, tier: Tier, interval: Duration) {
        let interval = clamp(interval, self.bounds[tier.index()]);
        let mut state = self.lock();
        if state.intervals[tier.index()] != interval {
            state.intervals[tier.index()] = interval;
            state.generation += 1;
            self.wake.notify_all();
        }
    }

    /// Asks every worker to exit after its current collection.
    pub(crate) fn stop(&self) {
        self.lock().stopped = true;
        self.wake.notify_all();
    }

    /// Whether the scheduler was dropped.
    pub(crate) fn is_stopped(&self) -> bool {
        self.lock().stopped
    }

    /// A marker that changes whenever a worker should re-evaluate its pacing.
    pub(crate) fn generation(&self) -> u64 {
        self.lock().generation
    }

    /// Sleeps for `timeout` unless a cadence change or a stop happened since `seen`.
    pub(crate) fn wait(&self, seen: u64, timeout: Duration) {
        let state = self.lock();
        if state.stopped || state.generation != seen {
            return;
        }
        drop(
            self.wake
                .wait_timeout(state, timeout)
                .unwrap_or_else(PoisonError::into_inner),
        );
    }
}

fn clamp(interval: Duration, (min, max): (Duration, Duration)) -> Duration {
    interval.clamp(min, max)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    const BOUNDS: Bounds = [
        (Duration::from_millis(10), Duration::from_secs(1)),
        (Duration::from_secs(1), Duration::from_secs(10)),
        (Duration::from_secs(10), Duration::from_secs(100)),
    ];

    fn control() -> Control {
        Control::new(
            [
                Duration::from_millis(100),
                Duration::from_secs(5),
                Duration::from_secs(50),
            ],
            BOUNDS,
        )
    }

    #[test]
    fn cadences_are_clamped_to_the_bounds_of_their_tier() {
        let control = control();
        control.set_interval(Tier::Fast, Duration::ZERO);
        assert_eq!(control.interval(Tier::Fast), Duration::from_millis(10));
        control.set_interval(Tier::Medium, Duration::from_secs(3600));
        assert_eq!(control.interval(Tier::Medium), Duration::from_secs(10));
    }

    #[test]
    fn only_a_real_change_bumps_the_generation() {
        let control = control();
        let start = control.generation();
        control.set_interval(Tier::Fast, Duration::from_millis(100));
        assert_eq!(control.generation(), start);
        control.set_interval(Tier::Fast, Duration::from_millis(200));
        assert_eq!(control.generation(), start + 1);
    }

    #[test]
    fn waiting_returns_at_once_after_a_change_that_happened_since_the_marker() {
        let control = control();
        let seen = control.generation();
        control.set_interval(Tier::Slow, Duration::from_secs(20));
        let started = Instant::now();
        control.wait(seen, Duration::from_secs(30));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn waiting_returns_at_once_once_stopped() {
        let control = control();
        control.stop();
        assert!(control.is_stopped());
        let started = Instant::now();
        control.wait(control.generation(), Duration::from_secs(30));
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
