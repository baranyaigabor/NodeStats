//! Counters that only matter when they rise.
//!
//! The kernel counts corrected memory errors and throttle events since boot. A count that is high
//! but stable is history, a count that rose within the window is a current problem. The history
//! keeps the samples of one window in memory, so the first reading after a start has nothing to
//! compare with and reports no rise.

use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

/// The most samples one history keeps, so a short tier interval cannot grow it without bound.
const MAX_SAMPLES: usize = 1024;

/// What the history found out about one reading.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Rise {
    /// How much the counter grew since the oldest sample of the window.
    pub(crate) delta: u64,
    /// How long the window really covers, which is shorter than the configured window after a start.
    pub(crate) covered: Duration,
}

impl Rise {
    /// Whether the counter grew.
    pub(crate) fn rising(self) -> bool {
        self.delta > 0
    }
}

/// The recent samples of one counter.
#[derive(Debug)]
pub(crate) struct CounterHistory {
    window: Duration,
    samples: VecDeque<(Instant, u64)>,
}

impl CounterHistory {
    /// An empty history that compares readings over `window`.
    pub(crate) fn new(window: Duration) -> Self {
        Self {
            window,
            samples: VecDeque::new(),
        }
    }

    /// Records `value` read at `now` and reports how much it rose within the window.
    ///
    /// A counter that went down was reset by a reboot or a driver reload, so the history starts
    /// again from the new value.
    pub(crate) fn record(&mut self, now: Instant, value: u64) -> Rise {
        if self
            .samples
            .back()
            .is_some_and(|(_, previous)| value < *previous)
        {
            self.samples.clear();
        }
        self.samples.push_back((now, value));
        self.trim(now);
        let (oldest_at, oldest) = self.samples.front().copied().unwrap_or((now, value));
        Rise {
            delta: value.saturating_sub(oldest),
            covered: now.saturating_duration_since(oldest_at),
        }
    }

    fn trim(&mut self, now: Instant) {
        while self.samples.len() > MAX_SAMPLES {
            self.samples.pop_front();
        }
        while self.samples.len() > 1
            && self
                .samples
                .get(1)
                .is_some_and(|(at, _)| now.saturating_duration_since(*at) >= self.window)
        {
            self.samples.pop_front();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: Duration = Duration::from_secs(3600);

    #[test]
    fn the_first_reading_reports_no_rise() {
        let mut history = CounterHistory::new(24 * HOUR);
        let rise = history.record(Instant::now(), 40);
        assert_eq!(rise.delta, 0);
        assert!(!rise.rising());
    }

    #[test]
    fn a_stable_high_count_is_not_rising() {
        let start = Instant::now();
        let mut history = CounterHistory::new(24 * HOUR);
        history.record(start, 9000);
        let rise = history.record(start + HOUR, 9000);
        assert!(!rise.rising());
        assert_eq!(rise.covered, HOUR);
    }

    #[test]
    fn growth_within_the_window_is_a_rise() {
        let start = Instant::now();
        let mut history = CounterHistory::new(24 * HOUR);
        history.record(start, 10);
        history.record(start + HOUR, 10);
        let rise = history.record(start + 2 * HOUR, 13);
        assert_eq!(rise.delta, 3);
        assert!(rise.rising());
    }

    #[test]
    fn growth_older_than_the_window_is_forgotten() {
        let start = Instant::now();
        let mut history = CounterHistory::new(24 * HOUR);
        history.record(start, 0);
        history.record(start + HOUR, 5);
        history.record(start + 30 * HOUR, 5);
        let rise = history.record(start + 31 * HOUR, 5);
        assert!(!rise.rising());
    }

    #[test]
    fn a_counter_that_goes_down_starts_over() {
        let start = Instant::now();
        let mut history = CounterHistory::new(24 * HOUR);
        history.record(start, 500);
        let rise = history.record(start + HOUR, 2);
        assert_eq!(rise.delta, 0);
        assert_eq!(rise.covered, Duration::ZERO);
    }

    #[test]
    fn the_history_stays_bounded() {
        let start = Instant::now();
        let mut history = CounterHistory::new(24 * HOUR);
        for step in 0..(MAX_SAMPLES as u64 + 200) {
            history.record(start + Duration::from_secs(step), step);
        }
        assert!(history.samples.len() <= MAX_SAMPLES);
    }
}
