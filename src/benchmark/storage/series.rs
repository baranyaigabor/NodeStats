//! The course of a sequential phase over time and the figures taken from it.
//!
//! A phase records how many bytes it had moved after each block. Speeds are read from that record over windows of one
//! second, with the bytes between two records spread evenly over the time between them, so a drive that needs longer
//! than a window for one block still gives every window its share.

use super::wire::{Reason, Sequential, SeriesPoint, StoppedBy, SustainedFrom};
use std::{collections::BTreeMap, time::Duration};

/// Records closer together than this are merged, which bounds the record of a long phase with small blocks.
const COALESCE_US: u64 = 10_000;
const WINDOW_US: u64 = 1_000_000;
/// The step between the candidates of the best second.
const PEAK_STEP_US: u64 = 250_000;
/// The start of a long phase that counts for neither the sustained nor the lowest speed.
const WARMUP_US: u64 = 500_000;
/// A phase at least this long has a warm-up.
const LONG_PHASE_US: u64 = 3_000_000;
/// The fewest full windows a sustained and a lowest speed are taken from.
const MIN_WINDOWS: usize = 3;
/// The speed fell when the typical speed after the point is at most this share of the one before it.
const DROP_MEDIAN_SHARE: f64 = 0.6;
/// A second counts as slow when it is at most this share of the speed before the point.
const DROP_WINDOW_SHARE: f64 = 0.75;
/// The share of the seconds after the point that must be slow, so a short stall is no drop.
const DROP_CONSISTENCY: f64 = 0.8;
const MIB: f64 = 1_048_576.0;
const MICROS_PER_SECOND: f64 = 1_000_000.0;

/// Bytes moved against the time since the phase started.
#[derive(Debug)]
pub(super) struct Trace {
    points: Vec<(u64, u64)>,
}

impl Default for Trace {
    fn default() -> Self {
        Self {
            points: vec![(0, 0)],
        }
    }
}

impl Trace {
    /// Records that `bytes` were moved `elapsed` after the start.
    pub(super) fn push(&mut self, elapsed: Duration, bytes: u64) {
        let at = u64::try_from(elapsed.as_micros()).unwrap_or(u64::MAX);
        let length = self.points.len();
        if length >= 2 && at.saturating_sub(self.points[length - 2].0) < COALESCE_US {
            self.points[length - 1] = (at, bytes);
        } else {
            self.points.push((at, bytes));
        }
    }

    /// Whether nothing was moved yet.
    pub(super) fn is_empty(&self) -> bool {
        self.end().1 == 0
    }

    fn end(&self) -> (u64, u64) {
        self.points.last().copied().unwrap_or((0, 0))
    }

    /// The bytes moved `at` microseconds after the start.
    fn bytes_at(&self, at: u64) -> f64 {
        let after = self.points.partition_point(|(time, _)| *time <= at);
        let Some(&(from_time, from_bytes)) = self.points.get(after.saturating_sub(1)) else {
            return 0.0;
        };
        let Some(&(to_time, to_bytes)) = self.points.get(after) else {
            return from_bytes as f64;
        };
        let share = at.saturating_sub(from_time) as f64 / (to_time - from_time).max(1) as f64;
        from_bytes as f64 + (to_bytes - from_bytes) as f64 * share
    }

    /// The microseconds after the start at which `bytes` were moved.
    fn time_at(&self, bytes: u64) -> u64 {
        let reached = self.points.partition_point(|(_, moved)| *moved < bytes);
        let Some(&(to_time, to_bytes)) = self.points.get(reached) else {
            return self.end().0;
        };
        let Some(&(from_time, from_bytes)) =
            reached.checked_sub(1).and_then(|i| self.points.get(i))
        else {
            return to_time;
        };
        let share = bytes.saturating_sub(from_bytes) as f64 / (to_bytes - from_bytes).max(1) as f64;
        from_time + ((to_time - from_time) as f64 * share) as u64
    }

    /// The speed of the window starting at `from`, in MiB/s.
    fn window(&self, from: u64) -> f64 {
        (self.bytes_at(from + WINDOW_US) - self.bytes_at(from))
            / MIB
            / (WINDOW_US as f64 / MICROS_PER_SECOND)
    }

    /// The speeds of the full one second windows from `start`, each with the bytes moved when it began.
    fn windows(&self, start: u64) -> Vec<(f64, u64)> {
        let end = self.end().0;
        (0..)
            .map(|index| start + index * WINDOW_US)
            .take_while(|from| from + WINDOW_US <= end)
            .map(|from| (self.window(from), self.bytes_at(from) as u64))
            .collect()
    }

    /// The best second of the phase.
    fn peak(&self) -> Option<f64> {
        let end = self.end().0;
        (0..)
            .map(|index| index * PEAK_STEP_US)
            .take_while(|from| from + WINDOW_US <= end)
            .map(|from| self.window(from))
            .reduce(f64::max)
    }

    /// At most `limit` points of equal shares of the bytes, each with the average speed since the point before it.
    fn series(&self, limit: usize) -> Vec<SeriesPoint> {
        let (_, total) = self.end();
        let count = (self.points.len() - 1).min(limit) as u64;
        let mut series = Vec::new();
        let (mut previous_bytes, mut previous_time) = (0, 0);
        for index in 1..=count {
            let bytes = u64::try_from(u128::from(total) * u128::from(index) / u128::from(count))
                .unwrap_or(total);
            let time = self.time_at(bytes);
            if time <= previous_time || bytes <= previous_bytes {
                continue;
            }
            let seconds = (time - previous_time) as f64 / MICROS_PER_SECOND;
            series.push(SeriesPoint {
                bytes,
                at_ms: time / 1000,
                mib_per_second: rounded((bytes - previous_bytes) as f64 / MIB / seconds),
            });
            (previous_bytes, previous_time) = (bytes, time);
        }
        series
    }
}

/// What a sequential phase knows about itself besides its course.
#[derive(Clone, Copy, Debug)]
pub(super) struct Phase {
    /// Whether a lasting fall of the speed is looked for. A read has no write cache to use up.
    pub find_drop: bool,
    pub stopped_by: StoppedBy,
    /// Why the windows do not say how fast the drive is, when they do not.
    pub unusable: Option<Reason>,
    /// The most points of the series.
    pub series_points: usize,
}

/// The report of a sequential phase from its course.
pub(super) fn summarize(trace: &Trace, phase: Phase) -> Sequential {
    let (end, bytes) = trace.end();
    let mut result = Sequential {
        bytes,
        duration_ms: end / 1000,
        peak_mib_per_second: None,
        sustained_mib_per_second: None,
        lowest_mib_per_second: None,
        sustained_from: None,
        cache_drop_bytes: None,
        stopped_by: phase.stopped_by,
        series: Vec::new(),
        missing: BTreeMap::new(),
    };
    let without = |result: &mut Sequential, fields: &[&str], reason| {
        for field in fields {
            result.missing.insert((*field).to_owned(), reason);
        }
    };
    if let Some(reason) = phase.unusable {
        without(
            &mut result,
            &[
                "peakMibPerSecond",
                "sustainedMibPerSecond",
                "lowestMibPerSecond",
            ],
            reason,
        );
        return result;
    }
    result.series = trace.series(phase.series_points);
    result.peak_mib_per_second = trace.peak().map(rounded);
    if result.peak_mib_per_second.is_none() {
        without(&mut result, &["peakMibPerSecond"], Reason::TestTooShort);
    }
    let start = if end >= LONG_PHASE_US { WARMUP_US } else { 0 };
    let windows = trace.windows(start);
    if windows.len() < MIN_WINDOWS {
        without(
            &mut result,
            &["sustainedMibPerSecond", "lowestMibPerSecond"],
            Reason::TestTooShort,
        );
        return result;
    }
    let speeds: Vec<f64> = windows.iter().map(|(speed, _)| *speed).collect();
    result.lowest_mib_per_second = speeds.iter().copied().reduce(f64::min).map(rounded);
    match phase.find_drop.then(|| drop_at(&speeds)).flatten() {
        Some(index) => {
            result.cache_drop_bytes = Some(windows[index].1);
            result.sustained_mib_per_second = Some(rounded(median(&speeds[index..])));
            result.sustained_from = Some(SustainedFrom::AfterCacheDrop);
        }
        None => {
            let last_third = speeds.len() - speeds.len().div_ceil(3);
            result.sustained_mib_per_second = Some(rounded(median(&speeds[last_third..])));
            result.sustained_from = Some(SustainedFrom::LastThird);
        }
    }
    result
}

/// The first window of the lasting fall of the speed, when there is one. Of the points that qualify, the one that
/// splits the run into the two steadiest halves wins.
fn drop_at(speeds: &[f64]) -> Option<usize> {
    let last = speeds.len().checked_sub(MIN_WINDOWS)?;
    (1..=last)
        .filter_map(|index| {
            let (before, after) = speeds.split_at(index);
            let (fast, slow) = (median(before), median(after));
            let slow_line = fast * DROP_WINDOW_SHARE;
            let slow_windows = after.iter().filter(|speed| **speed <= slow_line).count();
            let falls = slow <= fast * DROP_MEDIAN_SHARE
                && after[0] <= slow_line
                && slow_windows as f64 >= after.len() as f64 * DROP_CONSISTENCY;
            falls.then(|| {
                let spread = before.iter().map(|speed| (speed - fast).abs()).sum::<f64>()
                    + after.iter().map(|speed| (speed - slow).abs()).sum::<f64>();
                (index, spread)
            })
        })
        .min_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(index, _)| index)
}

/// The middle value of `values`, `0` when there is none.
pub(super) fn median(values: &[f64]) -> f64 {
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let middle = sorted.len() / 2;
    match sorted.len() {
        0 => 0.0,
        length if length % 2 == 1 => sorted[middle],
        _ => (sorted[middle - 1] + sorted[middle]) / 2.0,
    }
}

/// The value at `percent` of the sorted `values` (nearest rank), `0` when there is none.
pub(super) fn percentile(values: &mut [f64], percent: u32) -> f64 {
    values.sort_by(f64::total_cmp);
    let rank = (values.len() as u64 * u64::from(percent)).div_ceil(100);
    let index = usize::try_from(rank.max(1) - 1).unwrap_or(usize::MAX);
    values.get(index).copied().unwrap_or(0.0)
}

/// Three decimals, so a stored value reads back identical.
pub(super) fn rounded(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    const PHASE: Phase = Phase {
        find_drop: true,
        stopped_by: StoppedBy::Size,
        unusable: None,
        series_points: 120,
    };

    /// A trace that moves at the given MiB/s for the given number of tenths of a second, one stretch after another.
    fn trace(stretches: &[(usize, f64)]) -> Trace {
        let mut trace = Trace::default();
        let (mut at, mut bytes) = (0_u64, 0.0);
        for &(tenths, speed) in stretches {
            for _ in 0..tenths {
                at += 100;
                bytes += speed * MIB / 10.0;
                trace.push(Duration::from_millis(at), bytes as u64);
            }
        }
        trace
    }

    fn close(value: Option<f64>, expected: f64) {
        let value = value.expect("a figure");
        assert!(
            (value - expected).abs() < expected * 0.01,
            "{value} != {expected}"
        );
    }

    #[test]
    fn a_write_that_fills_its_cache_gives_the_point_and_the_speed_after_it() {
        // Five seconds at 1000 MiB/s, then fifteen at 200.
        let summary = summarize(&trace(&[(50, 1000.0), (150, 200.0)]), PHASE);
        close(summary.peak_mib_per_second, 1000.0);
        close(summary.sustained_mib_per_second, 200.0);
        close(summary.lowest_mib_per_second, 200.0);
        assert_eq!(summary.sustained_from, Some(SustainedFrom::AfterCacheDrop));
        let drop = summary.cache_drop_bytes.expect("the point") as f64 / MIB;
        assert!((4400.0..=5200.0).contains(&drop), "{drop}");
        assert!(summary.missing.is_empty());
    }

    #[test]
    fn a_steady_write_has_no_drop_and_takes_the_last_third() {
        let summary = summarize(&trace(&[(80, 500.0), (40, 450.0)]), PHASE);
        assert_eq!(summary.cache_drop_bytes, None);
        assert_eq!(summary.sustained_from, Some(SustainedFrom::LastThird));
        close(summary.sustained_mib_per_second, 450.0);
    }

    #[test]
    fn a_short_stall_is_not_a_drop() {
        let summary = summarize(&trace(&[(50, 500.0), (20, 20.0), (130, 500.0)]), PHASE);
        assert_eq!(summary.cache_drop_bytes, None);
        close(summary.sustained_mib_per_second, 500.0);
        assert!(summary.lowest_mib_per_second.expect("lowest") < 100.0);
    }

    #[test]
    fn the_warm_up_does_not_count_for_the_lowest_speed() {
        let summary = summarize(&trace(&[(5, 1.0), (60, 500.0)]), PHASE);
        close(summary.lowest_mib_per_second, 500.0);
    }

    #[test]
    fn a_phase_under_a_second_gives_no_figure_and_says_why() {
        let summary = summarize(&trace(&[(5, 1000.0)]), PHASE);
        assert_eq!(summary.peak_mib_per_second, None);
        assert_eq!(summary.sustained_mib_per_second, None);
        assert_eq!(summary.missing["peakMibPerSecond"], Reason::TestTooShort);
        assert_eq!(summary.missing["lowestMibPerSecond"], Reason::TestTooShort);
        assert!(!summary.series.is_empty());
    }

    #[test]
    fn a_block_longer_than_a_window_is_shared_over_the_windows() {
        let mut trace = Trace::default();
        for block in 1..=5_u64 {
            trace.push(Duration::from_secs(block * 2), block * 2 * (1 << 20));
        }
        let summary = summarize(&trace, PHASE);
        close(summary.peak_mib_per_second, 1.0);
        close(summary.lowest_mib_per_second, 1.0);
    }

    #[test]
    fn an_unusable_phase_keeps_its_size_and_gives_the_reason() {
        let summary = summarize(
            &trace(&[(50, 9000.0)]),
            Phase {
                unusable: Some(Reason::DirectIoUnavailable),
                ..PHASE
            },
        );
        assert!(summary.bytes > 0);
        assert!(summary.series.is_empty());
        assert_eq!(
            summary.missing["sustainedMibPerSecond"],
            Reason::DirectIoUnavailable
        );
    }

    #[test]
    fn the_series_and_the_record_stay_bounded() {
        let mut long = Trace::default();
        for step in 1..=200_000_u64 {
            long.push(Duration::from_micros(step * 100), step * 4096);
        }
        // Twenty seconds of records, at most one every ten milliseconds.
        assert!(long.points.len() <= 2_100, "{}", long.points.len());
        let summary = summarize(&long, PHASE);
        assert_eq!(summary.series.len(), 120);
        assert_eq!(summary.series.last().expect("points").bytes, 200_000 * 4096);
    }

    #[test]
    fn percentiles_use_the_nearest_rank() {
        let mut values: Vec<f64> = (1..=100).rev().map(f64::from).collect();
        assert_eq!(percentile(&mut values, 50), 50.0);
        assert_eq!(percentile(&mut values, 99), 99.0);
        assert_eq!(percentile(&mut [], 99), 0.0);
        assert_eq!(percentile(&mut [7.0], 50), 7.0);
    }
}
