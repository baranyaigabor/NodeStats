//! Keeps one stream below the lines and bytes per second the server announced.

use std::time::Instant;

/// A pair of token buckets, one for lines and one for bytes, each worth one second of its rate.
///
/// A line that finds an empty bucket is not delayed but refused, so a flood never builds a backlog
/// and the caller reports the skipped lines in `dropped`.
pub(super) struct Pacer {
    lines: Bucket,
    bytes: Bucket,
}

struct Bucket {
    capacity: f64,
    per_second: f64,
    tokens: f64,
    refilled_at: Instant,
}

impl Bucket {
    fn new(per_second: u32, now: Instant) -> Self {
        let per_second = f64::from(per_second.max(1));
        Self {
            capacity: per_second,
            per_second,
            tokens: per_second,
            refilled_at: now,
        }
    }

    fn refill(&mut self, now: Instant) {
        let elapsed = now.saturating_duration_since(self.refilled_at);
        self.refilled_at = self.refilled_at.max(now);
        self.tokens = (self.tokens + elapsed.as_secs_f64() * self.per_second).min(self.capacity);
    }

    fn holds(&self, amount: f64) -> bool {
        self.tokens >= amount.min(self.capacity)
    }

    fn spend(&mut self, amount: f64) {
        self.tokens = (self.tokens - amount).max(0.0);
    }
}

impl Pacer {
    /// A full pacer for the given rates.
    pub(super) fn new(lines_per_second: u32, bytes_per_second: u32, now: Instant) -> Self {
        Self {
            lines: Bucket::new(lines_per_second, now),
            bytes: Bucket::new(bytes_per_second, now),
        }
    }

    /// Spends one line of `bytes` bytes when both buckets have room, and says whether it did.
    pub(super) fn admit(&mut self, bytes: usize, now: Instant) -> bool {
        self.lines.refill(now);
        self.bytes.refill(now);
        let size = bytes as f64;
        if !self.lines.holds(1.0) || !self.bytes.holds(size) {
            return false;
        }
        self.lines.spend(1.0);
        self.bytes.spend(size);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn a_flood_is_cut_at_the_line_rate_and_refills_over_time() {
        let start = Instant::now();
        let mut pacer = Pacer::new(10, 1_000_000, start);
        let admitted = (0..50).filter(|_| pacer.admit(10, start)).count();
        assert_eq!(admitted, 10);
        let later = start + Duration::from_millis(500);
        let admitted = (0..50).filter(|_| pacer.admit(10, later)).count();
        assert_eq!(admitted, 5);
    }

    #[test]
    fn the_byte_rate_limits_long_lines_independently_of_the_line_rate() {
        let start = Instant::now();
        let mut pacer = Pacer::new(1_000, 1_000, start);
        let admitted = (0..10).filter(|_| pacer.admit(300, start)).count();
        assert_eq!(admitted, 3);
    }

    #[test]
    fn a_single_line_larger_than_the_byte_budget_still_passes_once() {
        let start = Instant::now();
        let mut pacer = Pacer::new(10, 100, start);
        assert!(pacer.admit(5_000, start));
        assert!(!pacer.admit(5_000, start));
    }

    #[test]
    fn a_clock_that_runs_backwards_never_refills_or_panics() {
        let start = Instant::now();
        let mut pacer = Pacer::new(1, 1_000, start + Duration::from_secs(5));
        assert!(pacer.admit(1, start));
        assert!(!pacer.admit(1, start));
    }
}
