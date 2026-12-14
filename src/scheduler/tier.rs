//! The sampling tiers, their cadence bounds and their freshness windows.

use serde::Serialize;
use std::time::Duration;

use crate::config::{
    MEDIUM_INTERVAL_MAX, MEDIUM_INTERVAL_MIN, SLOW_INTERVAL_MAX, SLOW_INTERVAL_MIN,
};

const MIN_FAST_INTERVAL: Duration = Duration::from_millis(200);
const MAX_FAST_INTERVAL: Duration = Duration::from_secs(60);
const FAST_FRESH_FACTOR: u32 = 2;
const FAST_FRESH_FLOOR: Duration = Duration::from_secs(4);
const FAST_RETAIN_FACTOR: u32 = 6;
const FAST_RETAIN_FLOOR: Duration = Duration::from_secs(12);
const SLOW_FRESH_FACTOR: u32 = 3;
const MEDIUM_FRESH_FACTOR: u32 = 3;
const MEDIUM_RETAIN_FACTOR: u32 = 10;
const MEDIUM_RETAIN_FLOOR: Duration = Duration::from_secs(60);
const SLOW_RETAIN_FACTOR: u32 = 10;

/// How often a family of providers is collected.
///
/// Fast providers never wait for a slower tier because every provider owns its thread and slot.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Tier {
    /// CPU, memory, GPU, network and power, about every second.
    Fast,
    /// Background processes, workloads and engine state, every 5 to 15 seconds.
    Medium,
    /// S.M.A.R.T., inventory and probes, every 5 to 15 minutes.
    Slow,
}

/// The windows that turn the age of a collection into a status.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Windows {
    /// Up to this age a value is reported as `ok`.
    pub(crate) fresh: Duration,
    /// Up to this age a stale value is still delivered with its original `collectedAt`.
    pub(crate) retain: Duration,
}

impl Tier {
    /// Every tier, in cadence order.
    pub(crate) const ALL: [Tier; 3] = [Tier::Fast, Tier::Medium, Tier::Slow];

    /// The position of the tier in per-tier tables.
    pub(crate) const fn index(self) -> usize {
        match self {
            Tier::Fast => 0,
            Tier::Medium => 1,
            Tier::Slow => 2,
        }
    }

    /// The shortest and longest cadence the tier accepts.
    pub(crate) const fn bounds(self) -> (Duration, Duration) {
        match self {
            Tier::Fast => (MIN_FAST_INTERVAL, MAX_FAST_INTERVAL),
            Tier::Medium => (MEDIUM_INTERVAL_MIN, MEDIUM_INTERVAL_MAX),
            Tier::Slow => (SLOW_INTERVAL_MIN, SLOW_INTERVAL_MAX),
        }
    }

    /// The freshness windows for a collection cadence.
    pub(crate) fn windows(self, interval: Duration) -> Windows {
        match self {
            Tier::Fast => Windows {
                fresh: (interval * FAST_FRESH_FACTOR).max(FAST_FRESH_FLOOR),
                retain: (interval * FAST_RETAIN_FACTOR).max(FAST_RETAIN_FLOOR),
            },
            Tier::Medium => Windows {
                fresh: interval * MEDIUM_FRESH_FACTOR,
                retain: (interval * MEDIUM_RETAIN_FACTOR).max(MEDIUM_RETAIN_FLOOR),
            },
            Tier::Slow => Windows {
                fresh: interval * SLOW_FRESH_FACTOR,
                retain: interval * SLOW_RETAIN_FACTOR,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn indexes_are_dense_and_match_the_order_of_all() {
        for (position, tier) in Tier::ALL.into_iter().enumerate() {
            assert_eq!(tier.index(), position);
        }
    }

    #[test]
    fn windows_never_retain_less_than_they_call_fresh() {
        for tier in Tier::ALL {
            let (min, max) = tier.bounds();
            for interval in [min, (min + max) / 2, max] {
                let windows = tier.windows(interval);
                assert!(windows.retain >= windows.fresh, "{tier:?} {interval:?}");
            }
        }
    }

    #[test]
    fn the_fast_tier_keeps_sensors_for_twelve_seconds_at_one_second() {
        let windows = Tier::Fast.windows(Duration::from_secs(1));
        assert_eq!(windows.fresh, Duration::from_secs(4));
        assert_eq!(windows.retain, Duration::from_secs(12));
    }

    #[test]
    fn the_slow_tier_scales_with_its_cadence() {
        let windows = Tier::Slow.windows(Duration::from_secs(300));
        assert_eq!(windows.fresh, Duration::from_secs(900));
        assert_eq!(windows.retain, Duration::from_secs(3000));
    }
}
