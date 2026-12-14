//! Tick pacing that never accumulates missed ticks.

use std::time::{Duration, Instant};

const MIN_INTERVAL: Duration = Duration::from_nanos(1);
const MAX_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

fn bounded(interval: Duration) -> Duration {
    interval.clamp(MIN_INTERVAL, MAX_INTERVAL)
}

/// Decides when a provider is due again.
///
/// Ticks sit on a fixed grid anchored at the first due time. A collection that overruns skips
/// every grid slot it missed and waits for the next one, so a stuck provider never causes a burst
/// of catch-up collections afterwards.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Pacer {
    next_due: Instant,
}

impl Pacer {
    /// Starts with a tick that is due at `first_due`.
    pub(crate) fn new(first_due: Instant) -> Self {
        Self {
            next_due: first_due,
        }
    }

    /// Whether a collection should start now.
    pub(crate) fn is_due(&self, now: Instant) -> bool {
        now >= self.next_due
    }

    /// How long to wait before the next tick.
    pub(crate) fn until_due(&self, now: Instant) -> Duration {
        self.next_due.saturating_duration_since(now)
    }

    /// Schedules the next tick after a collection that ended at `now`.
    ///
    /// The next tick is the first grid slot strictly after `now`.
    pub(crate) fn finish(&mut self, interval: Duration, now: Instant) {
        let interval = bounded(interval);
        let behind = now.saturating_duration_since(self.next_due).as_nanos();
        let slots = behind / interval.as_nanos() + 1;
        let advance = interval.as_nanos().saturating_mul(slots);
        let advance = Duration::from_nanos(u64::try_from(advance).unwrap_or(u64::MAX));
        self.next_due = self
            .next_due
            .checked_add(advance)
            .unwrap_or_else(|| now + interval);
    }

    /// Pulls the next tick in when the cadence became shorter than the wait that is left.
    pub(crate) fn retune(&mut self, interval: Duration, now: Instant) {
        let latest = now + bounded(interval);
        if self.next_due > latest {
            self.next_due = latest;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TICK: Duration = Duration::from_secs(10);

    fn at(base: Instant, millis: u64) -> Instant {
        base + Duration::from_millis(millis)
    }

    #[test]
    fn first_tick_is_due_immediately_and_the_next_one_an_interval_later() {
        let base = Instant::now();
        let mut pacer = Pacer::new(base);
        assert!(pacer.is_due(base));
        pacer.finish(TICK, at(base, 200));
        assert!(!pacer.is_due(at(base, 9_900)));
        assert!(pacer.is_due(at(base, 10_000)));
        assert_eq!(pacer.until_due(at(base, 4_000)), Duration::from_secs(6));
    }

    #[test]
    fn ticks_stay_on_the_grid_without_drifting() {
        let base = Instant::now();
        let mut pacer = Pacer::new(base);
        for tick in 0..50u64 {
            let finished = at(base, tick * 10_000 + 700);
            pacer.finish(TICK, finished);
            assert_eq!(pacer.until_due(finished), Duration::from_millis(9_300));
        }
    }

    #[test]
    fn an_overrun_skips_missed_slots_instead_of_bursting() {
        let base = Instant::now();
        let mut pacer = Pacer::new(base);
        pacer.finish(TICK, at(base, 35_000));
        assert!(!pacer.is_due(at(base, 35_000)));
        assert_eq!(pacer.until_due(at(base, 35_000)), Duration::from_secs(5));
        assert!(pacer.is_due(at(base, 40_000)));
        pacer.finish(TICK, at(base, 40_100));
        assert!(!pacer.is_due(at(base, 40_100)));
        assert_eq!(
            pacer.until_due(at(base, 40_100)),
            Duration::from_millis(9_900)
        );
    }

    #[test]
    fn finishing_exactly_on_a_slot_boundary_waits_a_full_interval() {
        let base = Instant::now();
        let mut pacer = Pacer::new(base);
        pacer.finish(TICK, at(base, 30_000));
        assert_eq!(pacer.until_due(at(base, 30_000)), TICK);
    }

    #[test]
    fn a_shorter_cadence_pulls_the_next_tick_in_but_a_longer_one_does_not_delay_it() {
        let base = Instant::now();
        let mut pacer = Pacer::new(base);
        pacer.finish(Duration::from_secs(60), base);
        pacer.retune(Duration::from_secs(2), at(base, 5_000));
        assert_eq!(pacer.until_due(at(base, 5_000)), Duration::from_secs(2));
        pacer.retune(Duration::from_secs(300), at(base, 5_000));
        assert_eq!(pacer.until_due(at(base, 5_000)), Duration::from_secs(2));
    }

    #[test]
    fn extreme_intervals_cannot_stall_or_overflow() {
        let base = Instant::now();
        let mut pacer = Pacer::new(base);
        pacer.finish(Duration::ZERO, at(base, 3_000));
        assert!(pacer.is_due(at(base, 3_000) + Duration::from_nanos(1)));
        pacer.finish(Duration::MAX, at(base, 3_000));
        assert!(pacer.until_due(at(base, 3_000)) > Duration::ZERO);
        pacer.retune(Duration::MAX, at(base, 3_000));
    }
}
