//! The server's idea of the current time, derived from one connection.
//!
//! Command expiry is decided by the server. The agent does not rely on its own wall clock agreeing
//! with it: it anchors the `serverTime` of the `welcome` to a monotonic instant and measures every
//! expiry against that estimate. A local clock that jumps later has no effect.

use std::time::{Duration, Instant};
use time::OffsetDateTime;

/// The safety margin that makes the check conservative: the `welcome` travelled for some time, so
/// the estimate runs slightly behind the real server time.
pub(crate) const EXPIRY_SAFETY_MARGIN: Duration = Duration::from_millis(250);

/// An estimate of the server time that advances with the monotonic clock.
#[derive(Clone, Copy, Debug)]
pub(crate) struct ServerClock {
    anchor_server: OffsetDateTime,
    anchor_local: Instant,
}

impl ServerClock {
    /// Anchors the `serverTime` of a `welcome` received at `received`.
    pub(crate) fn new(server_time: OffsetDateTime, received: Instant) -> Self {
        Self {
            anchor_server: server_time,
            anchor_local: received,
        }
    }

    /// The estimated server time at `now`.
    pub(crate) fn estimate(&self, now: Instant) -> OffsetDateTime {
        let elapsed = now.saturating_duration_since(self.anchor_local);
        let elapsed = time::Duration::try_from(elapsed).unwrap_or(time::Duration::MAX);
        self.anchor_server.saturating_add(elapsed)
    }

    /// Whether a command with the deadline `expires_at` can no longer be started at `now`.
    pub(crate) fn is_expired(&self, expires_at: OffsetDateTime, now: Instant) -> bool {
        let margin = time::Duration::try_from(EXPIRY_SAFETY_MARGIN).unwrap_or_default();
        expires_at.saturating_sub(margin) <= self.estimate(now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::{Clock, ManualClock};

    fn at(seconds: i64) -> OffsetDateTime {
        OffsetDateTime::from_unix_timestamp(seconds).unwrap()
    }

    #[test]
    fn the_estimate_follows_the_monotonic_clock_from_the_anchor() {
        let clock = ManualClock::new();
        let server = ServerClock::new(at(1_000), clock.now());
        assert_eq!(server.estimate(clock.now()), at(1_000));
        clock.advance(Duration::from_secs(7));
        assert_eq!(server.estimate(clock.now()), at(1_007));
    }

    #[test]
    fn a_command_expires_at_its_deadline_minus_the_safety_margin() {
        let clock = ManualClock::new();
        let server = ServerClock::new(at(1_000), clock.now());
        let deadline = at(1_010);
        assert!(!server.is_expired(deadline, clock.now()));
        clock.advance(Duration::from_millis(9_700));
        assert!(!server.is_expired(deadline, clock.now()));
        clock.advance(Duration::from_millis(100));
        assert!(server.is_expired(deadline, clock.now()));
    }

    #[test]
    fn a_deadline_in_the_past_is_expired_whatever_the_local_clock_says() {
        let clock = ManualClock::new();
        let server = ServerClock::new(at(2_000), clock.now());
        assert!(server.is_expired(at(1_999), clock.now()));
        assert!(server.is_expired(at(2_000), clock.now()));
    }
}
