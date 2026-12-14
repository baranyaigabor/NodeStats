//! Reconnect delays: exponential growth with proportional jitter, guided by the server.

use super::wire::Reconnect;
use ring::rand::{SecureRandom, SystemRandom};
use std::time::{Duration, Instant};

const DEFAULT_MIN_DELAY: Duration = Duration::from_secs(1);
const DEFAULT_MAX_DELAY: Duration = Duration::from_secs(60);
const DEFAULT_MULTIPLIER: f64 = 2.0;
const DEFAULT_JITTER_RATIO: f64 = 0.5;
const MAX_MULTIPLIER: f64 = 10.0;
const CEILING_DELAY: Duration = Duration::from_secs(3600);
const RANDOM_BYTES: usize = 8;

/// A source of uniformly distributed numbers in `[0, 1)`.
pub(crate) trait Jitter: Send {
    /// The next random number.
    fn unit(&mut self) -> f64;
}

/// Jitter from the operating system random generator. A generator failure falls back to the
/// middle of the range, which keeps the delay finite and still spread out by the exponent.
pub(crate) struct SystemJitter(SystemRandom);

impl SystemJitter {
    /// A jitter source backed by the operating system.
    pub(crate) fn new() -> Self {
        Self(SystemRandom::new())
    }
}

impl Jitter for SystemJitter {
    fn unit(&mut self) -> f64 {
        let mut bytes = [0_u8; RANDOM_BYTES];
        if self.0.fill(&mut bytes).is_err() {
            return 0.5;
        }
        (u64::from_le_bytes(bytes) >> 11) as f64 / (1_u64 << 53) as f64
    }
}

/// The reconnect parameters: `delay = min(max, min * multiplier^attempt)`, then multiplied by a
/// random factor in `[1 - jitter_ratio, 1]`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Guidance {
    pub(crate) min_delay: Duration,
    pub(crate) max_delay: Duration,
    pub(crate) multiplier: f64,
    pub(crate) jitter_ratio: f64,
}

impl Default for Guidance {
    fn default() -> Self {
        Self {
            min_delay: DEFAULT_MIN_DELAY,
            max_delay: DEFAULT_MAX_DELAY,
            multiplier: DEFAULT_MULTIPLIER,
            jitter_ratio: DEFAULT_JITTER_RATIO,
        }
    }
}

impl From<Reconnect> for Guidance {
    /// Takes the guidance of a `welcome` and clamps it to sane values, so a broken server cannot
    /// make the agent hammer it or sleep for days.
    fn from(reconnect: Reconnect) -> Self {
        let min_delay = Duration::from_millis(reconnect.min_delay_ms).min(CEILING_DELAY);
        let max_delay =
            Duration::from_millis(reconnect.max_delay_ms).clamp(min_delay, CEILING_DELAY);
        Self {
            min_delay,
            max_delay,
            multiplier: finite_or(reconnect.multiplier, DEFAULT_MULTIPLIER)
                .clamp(1.0, MAX_MULTIPLIER),
            jitter_ratio: finite_or(reconnect.jitter_ratio, DEFAULT_JITTER_RATIO).clamp(0.0, 1.0),
        }
    }
}

fn finite_or(value: f64, fallback: f64) -> f64 {
    if value.is_finite() { value } else { fallback }
}

/// The attempt counter behind the reconnect delays.
pub(crate) struct Backoff {
    guidance: Guidance,
    attempt: u32,
    connected_since: Option<Instant>,
}

impl Backoff {
    /// A backoff that starts at the first delay.
    pub(crate) fn new(guidance: Guidance) -> Self {
        Self {
            guidance,
            attempt: 0,
            connected_since: None,
        }
    }

    /// Replaces the guidance, as announced by the latest `welcome`.
    pub(crate) fn set_guidance(&mut self, guidance: Guidance) {
        self.guidance = guidance;
    }

    /// The number of delays handed out since the last reset.
    #[cfg(test)]
    pub(crate) fn attempt(&self) -> u32 {
        self.attempt
    }

    /// The delay before the next attempt. Every call counts as one more failed attempt.
    pub(crate) fn next_delay(&mut self, jitter: &mut dyn Jitter) -> Duration {
        let exponent = i32::try_from(self.attempt).unwrap_or(i32::MAX);
        let grown = self.guidance.min_delay.as_secs_f64() * self.guidance.multiplier.powi(exponent);
        let capped = grown.min(self.guidance.max_delay.as_secs_f64());
        let factor = 1.0 - self.guidance.jitter_ratio * jitter.unit().clamp(0.0, 1.0);
        self.attempt = self.attempt.saturating_add(1);
        Duration::from_secs_f64((capped * factor).max(0.0))
    }

    /// Records that a connection became ready.
    pub(crate) fn connected(&mut self, now: Instant) {
        self.connected_since = Some(now);
    }

    /// Records that the connection ended. The attempt counter resets when it stayed established
    /// for at least `stable_for`, so a server that accepts and immediately drops stays backed off.
    pub(crate) fn disconnected(&mut self, now: Instant, stable_for: Duration) {
        if let Some(since) = self.connected_since.take()
            && now.saturating_duration_since(since) >= stable_for
        {
            self.attempt = 0;
        }
    }
}

/// Parses the `Retry-After` header: a whole number of seconds, bounded by `ceiling`.
///
/// HTTP dates are ignored, the agent then falls back to its own backoff.
pub(crate) fn parse_retry_after(value: &str, ceiling: Duration) -> Option<Duration> {
    let seconds: u64 = value.trim().parse().ok()?;
    Some(Duration::from_secs(seconds).min(ceiling))
}

#[cfg(test)]
pub(crate) struct FixedJitter(pub(crate) f64);

#[cfg(test)]
impl Jitter for FixedJitter {
    fn unit(&mut self) -> f64 {
        self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::{Clock, ManualClock};

    fn delays(backoff: &mut Backoff, jitter: f64, count: usize) -> Vec<u64> {
        let mut source = FixedJitter(jitter);
        (0..count)
            .map(|_| backoff.next_delay(&mut source).as_millis() as u64)
            .collect()
    }

    #[test]
    fn grows_exponentially_up_to_the_ceiling_without_jitter() {
        let mut backoff = Backoff::new(Guidance::default());
        assert_eq!(
            delays(&mut backoff, 0.0, 8),
            [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]
        );
    }

    #[test]
    fn jitter_scales_every_delay_into_the_documented_range() {
        let mut full = Backoff::new(Guidance::default());
        assert_eq!(delays(&mut full, 0.999_999, 3), [500, 1000, 2000]);
        let mut half = Backoff::new(Guidance::default());
        assert_eq!(delays(&mut half, 0.5, 3), [750, 1500, 3000]);
    }

    #[test]
    fn follows_the_guidance_of_the_server() {
        let guidance = Guidance::from(Reconnect {
            min_delay_ms: 100,
            max_delay_ms: 400,
            multiplier: 3.0,
            jitter_ratio: 0.0,
        });
        let mut backoff = Backoff::new(guidance);
        assert_eq!(delays(&mut backoff, 0.7, 4), [100, 300, 400, 400]);
    }

    #[test]
    fn clamps_hostile_guidance() {
        let guidance = Guidance::from(Reconnect {
            min_delay_ms: u64::MAX,
            max_delay_ms: 1,
            multiplier: f64::NAN,
            jitter_ratio: 9.0,
        });
        assert_eq!(guidance.min_delay, CEILING_DELAY);
        assert_eq!(guidance.max_delay, CEILING_DELAY);
        assert_eq!(guidance.multiplier, DEFAULT_MULTIPLIER);
        assert_eq!(guidance.jitter_ratio, 1.0);
    }

    #[test]
    fn a_stable_connection_resets_the_attempts_and_a_flapping_one_does_not() {
        let clock = ManualClock::new();
        let mut backoff = Backoff::new(Guidance::default());
        let stable_for = Duration::from_secs(20);
        delays(&mut backoff, 0.0, 3);
        assert_eq!(backoff.attempt(), 3);

        backoff.connected(clock.now());
        clock.advance(Duration::from_secs(5));
        backoff.disconnected(clock.now(), stable_for);
        assert_eq!(backoff.attempt(), 3);

        backoff.connected(clock.now());
        clock.advance(Duration::from_secs(20));
        backoff.disconnected(clock.now(), stable_for);
        assert_eq!(backoff.attempt(), 0);
        assert_eq!(delays(&mut backoff, 0.0, 1), [1000]);
    }

    #[test]
    fn retry_after_accepts_seconds_only_and_is_bounded() {
        let ceiling = Duration::from_secs(600);
        assert_eq!(
            parse_retry_after(" 5 ", ceiling),
            Some(Duration::from_secs(5))
        );
        assert_eq!(parse_retry_after("86400", ceiling), Some(ceiling));
        assert_eq!(
            parse_retry_after("Wed, 21 Oct 2026 07:28:00 GMT", ceiling),
            None
        );
        assert_eq!(parse_retry_after("-3", ceiling), None);
    }

    #[test]
    fn system_jitter_stays_in_the_unit_interval() {
        let mut jitter = SystemJitter::new();
        assert!(
            (0..100)
                .map(|_| jitter.unit())
                .all(|value| (0.0..1.0).contains(&value))
        );
    }
}
