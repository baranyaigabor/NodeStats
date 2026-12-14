//! A token bucket that keeps the agent below the inbound rate limit of the server.
//!
//! The server closes a connection with `4429` after a burst of 60 messages or a sustained rate above
//! 20 per second. After a reconnect the agent may owe many acknowledgements and results, so it paces
//! them with a budget of half the server's rate.

use std::time::Instant;

/// The burst the agent allows itself, half of the server's burst of 60.
pub(crate) const BURST: u32 = 30;
/// The sustained messages per second the agent allows itself, half of the server's 20.
pub(crate) const PER_SECOND: u32 = 10;

/// The messages the agent may still send right now.
pub(crate) struct SendBudget {
    capacity: f64,
    per_second: f64,
    tokens: f64,
    refilled_at: Instant,
}

impl SendBudget {
    /// A full budget of `capacity` messages that refills `per_second` messages every second.
    pub(crate) fn new(capacity: u32, per_second: u32, now: Instant) -> Self {
        Self {
            capacity: f64::from(capacity),
            per_second: f64::from(per_second),
            tokens: f64::from(capacity),
            refilled_at: now,
        }
    }

    /// The default budget of the control channel.
    pub(crate) fn standard(now: Instant) -> Self {
        Self::new(BURST, PER_SECOND, now)
    }

    /// Spends one message when the budget has one left.
    pub(crate) fn try_take(&mut self, now: Instant) -> bool {
        self.refill(now);
        if self.tokens < 1.0 {
            return false;
        }
        self.tokens -= 1.0;
        true
    }

    /// Spends one message for traffic that must never wait, such as a heartbeat.
    pub(crate) fn take(&mut self, now: Instant) {
        self.refill(now);
        self.tokens = (self.tokens - 1.0).max(0.0);
    }

    fn refill(&mut self, now: Instant) {
        let elapsed = now.saturating_duration_since(self.refilled_at);
        self.refilled_at = now;
        self.tokens = (self.tokens + elapsed.as_secs_f64() * self.per_second).min(self.capacity);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn a_full_budget_allows_the_burst_and_then_stops() {
        let now = Instant::now();
        let mut budget = SendBudget::new(3, 1, now);
        assert!(budget.try_take(now));
        assert!(budget.try_take(now));
        assert!(budget.try_take(now));
        assert!(!budget.try_take(now));
    }

    #[test]
    fn the_budget_refills_with_time_up_to_its_capacity() {
        let now = Instant::now();
        let mut budget = SendBudget::new(2, 2, now);
        assert!(budget.try_take(now) && budget.try_take(now));
        assert!(!budget.try_take(now));
        assert!(budget.try_take(now + Duration::from_millis(500)));
        assert!(!budget.try_take(now + Duration::from_millis(500)));
        let later = now + Duration::from_secs(60);
        assert!(budget.try_take(later) && budget.try_take(later));
        assert!(!budget.try_take(later));
    }

    #[test]
    fn urgent_traffic_never_waits_but_still_spends_the_budget() {
        let now = Instant::now();
        let mut budget = SendBudget::new(1, 4, now);
        budget.take(now);
        budget.take(now);
        assert!(!budget.try_take(now));
        assert!(budget.try_take(now + Duration::from_millis(250)));
    }
}
