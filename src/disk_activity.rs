use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

pub(crate) type Counters = HashMap<String, [u64; 2]>;

#[derive(Default)]
pub(crate) struct Baselines(HashMap<String, (Instant, Counters)>);

impl Baselines {
    pub(crate) fn update(
        &mut self,
        identity: &str,
        counters: Counters,
        now: Instant,
        max_gap: Duration,
    ) -> Option<[f64; 2]> {
        // Keep the new baseline even if a device changed or reset.
        let (previous_at, previous) = self.0.insert(identity.into(), (now, counters))?;
        let current = &self.0.get(identity)?.1;
        let elapsed = now.checked_duration_since(previous_at)?;
        if elapsed.is_zero() || elapsed > max_gap || current.len() != previous.len() {
            return None;
        }
        let mut delta = [0u64; 2];
        for (device, [read, write]) in current {
            let [old_read, old_write] = previous.get(device)?;
            delta[0] = delta[0].checked_add(read.checked_sub(*old_read)?)?;
            delta[1] = delta[1].checked_add(write.checked_sub(*old_write)?)?;
        }
        Some(delta.map(|bytes| bytes as f64 / elapsed.as_secs_f64()))
    }

    pub(crate) fn retain(&mut self, now: Instant, max_gap: Duration) {
        self.0
            .retain(|_, (at, _)| now.saturating_duration_since(*at) <= max_gap);
    }

    pub(crate) fn forget(&mut self, identity: &str) {
        self.0.remove(identity);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_actual_interval_and_preserves_a_measured_zero() {
        let start = Instant::now();
        let limit = Duration::from_secs(60);
        let mut tracker = Baselines::default();
        for (offset, counters, expected) in [
            (0, [100, 100], None),
            (2, [110, 150], Some([5., 25.])),
            (3, [110, 150], Some([0., 0.])),
            (90, [111, 150], None),
        ] {
            assert_eq!(
                tracker.update(
                    "one",
                    [("8:0".into(), counters)].into(),
                    start + Duration::from_secs(offset),
                    limit
                ),
                expected
            );
        }
    }

    #[test]
    fn detects_a_per_device_reset_that_an_increasing_total_would_hide() {
        let start = Instant::now();
        let interval = Duration::from_secs(1);
        let limit = Duration::from_secs(60);
        let mut tracker = Baselines::default();
        let reading = |one, two| [("a".into(), [one, 0]), ("b".into(), [two, 0])].into();
        assert_eq!(tracker.update("one", reading(10, 10), start, limit), None);
        assert_eq!(
            tracker.update("one", reading(9, 20), start + interval, limit),
            None
        );
        assert_eq!(
            tracker.update("one", reading(12, 21), start + 2 * interval, limit),
            Some([4., 0.])
        );
        assert_eq!(
            tracker.update(
                "new-generation",
                reading(12, 21),
                start + 3 * interval,
                limit
            ),
            None
        );
    }
}
