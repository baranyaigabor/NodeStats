//! Bounded frame time statistics for the application the overlay is tracking.
//!
//! Statistics exist only for sources that deliver one real interval per presented
//! frame. A frame rate estimate without frame intervals never produces a
//! distribution, so every derived field stays absent for such sources.
//!
//! Formulas, for the `n` intervals currently in the window:
//! - `avg_fps = 1000 * n / sum(frame_ms)`
//! - `pXX_ms` is the nearest-rank percentile of the ascending intervals.
//! - `low1_fps = 1000 / mean(slowest ceil(n * 0.01) intervals)`
//! - `low01_fps = 1000 / mean(slowest ceil(n * 0.001) intervals)`

use std::cell::RefCell;
use std::collections::VecDeque;
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::render::{MetricLine, MetricStatus};

/// Length of the rolling window, measured on the timeline of the recorded frames.
pub(crate) const WINDOW_MICROS: u64 = 60_000_000;
/// Hard bound on the number of intervals kept in memory.
pub(crate) const CAPACITY: usize = 2_048;
/// Shortest accepted interval; faster values are timer noise or duplicate events.
pub(crate) const MIN_FRAME_MS: f64 = 0.25;
/// Longest accepted interval; slower values are pauses rather than frames.
pub(crate) const MAX_FRAME_MS: f64 = 5_000.0;
/// Intervals required before any statistic is published.
pub(crate) const MIN_SAMPLES: usize = 30;
/// Intervals required before the 1 percent low is published.
pub(crate) const MIN_LOW_1_SAMPLES: usize = 100;
/// Intervals required before the 0.1 percent low is published.
pub(crate) const MIN_LOW_01_SAMPLES: usize = 1_000;
const RECENT_MICROS: u64 = 1_000_000;
const REPORT_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug)]
struct Frame {
    at: u64,
    ms: f64,
}

/// Rolling window of presented frame intervals for one tracked process.
#[derive(Debug, Default)]
pub(crate) struct FrameWindow {
    frames: VecDeque<Frame>,
    scratch: RefCell<Vec<f64>>,
    #[cfg(any(target_os = "linux", test))]
    last_timestamp: Option<u64>,
}

/// Statistics of the intervals in a [`FrameWindow`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct FrameStats {
    pub samples: usize,
    pub avg_ms: f64,
    pub recent_ms: f64,
    pub p50_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub avg_fps: f64,
    pub low1_fps: Option<f64>,
    pub low01_fps: Option<f64>,
}

impl FrameWindow {
    /// Records one presented frame that was `frame_ms` long and finished at `at_micros`.
    ///
    /// Returns `false` and leaves the window unchanged for intervals outside
    /// [`MIN_FRAME_MS`]..=[`MAX_FRAME_MS`]. A timestamp that moves backwards means the
    /// source restarted, so the older intervals are discarded.
    pub(crate) fn record(&mut self, at_micros: u64, frame_ms: f64) -> bool {
        if !frame_ms.is_finite() || !(MIN_FRAME_MS..=MAX_FRAME_MS).contains(&frame_ms) {
            return false;
        }
        if self.frames.back().is_some_and(|last| at_micros < last.at) {
            self.frames.clear();
        }
        while self
            .frames
            .front()
            .is_some_and(|first| at_micros - first.at > WINDOW_MICROS)
            || self.frames.len() >= CAPACITY
        {
            self.frames.pop_front();
        }
        self.frames.push_back(Frame {
            at: at_micros,
            ms: frame_ms,
        });
        true
    }

    /// Records a frame from the presentation timestamp alone, using the distance to
    /// the previous distinct timestamp as its interval.
    ///
    /// Repeated timestamps are ignored. A timestamp that moves backwards restarts the window.
    #[cfg(any(target_os = "linux", test))]
    pub(crate) fn record_timestamp(&mut self, timestamp_micros: u64) -> bool {
        match self.last_timestamp.replace(timestamp_micros) {
            Some(previous) if timestamp_micros > previous => self.record(
                timestamp_micros,
                (timestamp_micros - previous) as f64 / 1000.0,
            ),
            Some(previous) if timestamp_micros < previous => {
                self.frames.clear();
                false
            }
            _ => false,
        }
    }

    /// Number of intervals currently held.
    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.frames.len()
    }

    /// Computes the statistics, or `None` below [`MIN_SAMPLES`] intervals.
    pub(crate) fn stats(&self) -> Option<FrameStats> {
        let samples = self.frames.len();
        if samples < MIN_SAMPLES {
            return None;
        }
        let newest = self.frames.back()?.at;
        let mut scratch = self.scratch.borrow_mut();
        scratch.clear();
        scratch.extend(self.frames.iter().map(|frame| frame.ms));
        let sum: f64 = scratch.iter().sum();
        let avg_ms = sum / samples as f64;
        let (recent_sum, recent_count) = self
            .frames
            .iter()
            .rev()
            .take_while(|frame| newest - frame.at <= RECENT_MICROS)
            .fold((0.0, 0_usize), |(sum, count), frame| {
                (sum + frame.ms, count + 1)
            });

        // Partition in strictly descending index order using O(n) selection so
        // every upper slice holds exactly the slowest elements and each
        // percentile index lands on its exact nearest-rank value.
        let mut upper = samples;
        let low01_fps = if samples >= MIN_LOW_01_SAMPLES {
            let count = samples.div_ceil(1_000).clamp(1, samples);
            let idx = samples - count;
            if idx < upper {
                scratch[..upper].select_nth_unstable_by(idx, f64::total_cmp);
                upper = idx;
            }
            let mean = scratch[idx..].iter().sum::<f64>() / count as f64;
            (mean > 0.0).then(|| 1000.0 / mean)
        } else {
            None
        };
        let low1_fps = if samples >= MIN_LOW_1_SAMPLES {
            let count = samples.div_ceil(100).clamp(1, samples);
            let idx = samples - count;
            if idx < upper {
                scratch[..upper].select_nth_unstable_by(idx, f64::total_cmp);
                upper = idx;
            }
            let mean = scratch[idx..].iter().sum::<f64>() / count as f64;
            (mean > 0.0).then(|| 1000.0 / mean)
        } else {
            None
        };

        let p99_ms = select_percentile(&mut scratch, &mut upper, 99);
        let p95_ms = select_percentile(&mut scratch, &mut upper, 95);
        let p50_ms = select_percentile(&mut scratch, &mut upper, 50);

        Some(FrameStats {
            samples,
            avg_ms,
            recent_ms: if recent_count > 0 {
                recent_sum / recent_count as f64
            } else {
                avg_ms
            },
            p50_ms,
            p95_ms,
            p99_ms,
            avg_fps: 1000.0 / avg_ms,
            low1_fps,
            low01_fps,
        })
    }
}

fn select_percentile(data: &mut [f64], upper: &mut usize, percent: usize) -> f64 {
    let rank = (data.len() * percent).div_ceil(100);
    let idx = rank.clamp(1, data.len()) - 1;
    if idx < *upper {
        data[..*upper].select_nth_unstable_by(idx, f64::total_cmp);
        *upper = idx;
    }
    data[idx]
}

fn round(value: f64, places: i32) -> f64 {
    let scale = 10_f64.powi(places);
    (value * scale).round() / scale
}

impl FrameStats {
    /// Values as the HUD shows them, so that unchanged displays are not republished.
    pub(crate) fn display_key(self) -> (i64, i64, i64) {
        let whole = |value: Option<f64>| value.map_or(-1, |value| value.round() as i64);
        (
            (self.recent_ms * 10.0).round() as i64,
            whole(self.low1_fps),
            whole(self.low01_fps),
        )
    }

    fn report(&self, generation: u64, at_ms: u64) -> Value {
        let mut report = Map::new();
        report.insert("type".into(), json!("frameStats"));
        report.insert("generation".into(), json!(generation));
        report.insert("at".into(), json!(at_ms));
        report.insert("samples".into(), json!(self.samples));
        report.insert("avgMs".into(), json!(round(self.avg_ms, 2)));
        report.insert("p50Ms".into(), json!(round(self.p50_ms, 2)));
        report.insert("p95Ms".into(), json!(round(self.p95_ms, 2)));
        report.insert("p99Ms".into(), json!(round(self.p99_ms, 2)));
        report.insert("avgFps".into(), json!(round(self.avg_fps, 1)));
        if let Some(low) = self.low1_fps {
            report.insert("low1Fps".into(), json!(round(low, 1)));
        }
        if let Some(low) = self.low01_fps {
            report.insert("low01Fps".into(), json!(round(low, 1)));
        }
        Value::Object(report)
    }
}

/// Decides which statistics lines are written to the desktop app.
///
/// Every target switch starts a new generation. The desktop app clears its copy
/// when it sees the reset line, so figures never carry over to another process.
#[derive(Debug, Default)]
pub(crate) struct StatsReporter {
    generation: u64,
    announced: bool,
    last_report: Option<Duration>,
}

impl StatsReporter {
    /// Starts a new generation. Returns a reset line when the previous one was announced.
    pub(crate) fn switch_target(&mut self) -> Option<String> {
        let reset = self.reset_line();
        self.generation += 1;
        self.last_report = None;
        reset
    }

    /// Returns the line to write for the current statistics, at most once per second.
    ///
    /// Losing the statistics after they were announced yields a single reset line.
    pub(crate) fn observe(
        &mut self,
        stats: Option<&FrameStats>,
        elapsed: Duration,
        unix_ms: u64,
    ) -> Option<String> {
        let Some(stats) = stats else {
            return self.reset_line();
        };
        if self
            .last_report
            .is_some_and(|last| elapsed.saturating_sub(last) < REPORT_INTERVAL)
        {
            return None;
        }
        self.last_report = Some(elapsed);
        self.announced = true;
        Some(format!("{}\n", stats.report(self.generation, unix_ms)))
    }

    fn reset_line(&mut self) -> Option<String> {
        if !std::mem::take(&mut self.announced) {
            return None;
        }
        self.last_report = None;
        Some(format!(
            "{}\n",
            json!({ "type": "frameStats", "generation": self.generation, "reset": true })
        ))
    }
}

/// Whether a HUD line shows a frame statistic that needs a frame capture.
pub(crate) fn is_statistic_line(line: &MetricLine) -> bool {
    matches!(line.metric.as_deref(), Some("frametime" | "low1" | "low01"))
}

/// Fills the frame statistics lines of the HUD. Absent statistics show `--`.
pub(crate) fn apply_lines(lines: &mut [MetricLine], stats: Option<&FrameStats>) {
    for line in lines {
        let reading = match line.metric.as_deref() {
            Some("frametime") => stats.map(|stats| (stats.recent_ms, 1)),
            Some("low1") => stats.and_then(|stats| stats.low1_fps).map(|fps| (fps, 0)),
            Some("low01") => stats.and_then(|stats| stats.low01_fps).map(|fps| (fps, 0)),
            _ => continue,
        };
        let is_time = line.metric.as_deref() == Some("frametime");
        match reading {
            Some((value, places)) => {
                line.value = format!("{value:.places$}");
                let fps = if is_time { 1000.0 / value } else { value };
                line.status = Some(MetricStatus::from_fps(Some(fps.round() as u32)));
            }
            None => {
                line.value = "--".to_owned();
                line.status = Some(MetricStatus::Unknown);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window_of(intervals: impl IntoIterator<Item = f64>) -> FrameWindow {
        let mut window = FrameWindow::default();
        let mut at = 0;
        for ms in intervals {
            at += (ms * 1000.0) as u64;
            assert!(window.record(at, ms));
        }
        window
    }

    fn assert_close(actual: f64, expected: f64) {
        assert!(
            (actual - expected).abs() < 0.01,
            "expected {expected}, got {actual}"
        );
    }

    fn line(metric: &str) -> MetricLine {
        MetricLine {
            metric: Some(metric.to_owned()),
            label: metric.to_owned(),
            value: "--".to_owned(),
            unit: String::new(),
            status: None,
        }
    }

    #[test]
    fn known_sequence_matches_the_documented_formulas() {
        let stats = window_of((1..=100).map(f64::from)).stats().unwrap();
        assert_eq!(stats.samples, 100);
        assert_close(stats.avg_ms, 50.5);
        assert_close(stats.p50_ms, 50.0);
        assert_close(stats.p95_ms, 95.0);
        assert_close(stats.p99_ms, 99.0);
        assert_close(stats.avg_fps, 1000.0 / 50.5);
        assert_close(stats.low1_fps.unwrap(), 10.0);
        assert_eq!(stats.low01_fps, None);
    }

    #[test]
    fn steady_sixty_frames_per_second_has_flat_percentiles() {
        let stats = window_of(std::iter::repeat_n(1000.0 / 60.0, 600))
            .stats()
            .unwrap();
        assert_close(stats.avg_fps, 60.0);
        assert_close(stats.p50_ms, 16.67);
        assert_close(stats.p99_ms, 16.67);
        assert_close(stats.low1_fps.unwrap(), 60.0);
        assert_eq!(stats.low01_fps, None);
    }

    #[test]
    fn stutter_lowers_both_lows_while_the_median_stays_flat() {
        let frames = std::iter::repeat_n(10.0, 990).chain(std::iter::repeat_n(100.0, 10));
        let stats = window_of(frames).stats().unwrap();
        assert_eq!(stats.samples, 1000);
        assert_close(stats.p50_ms, 10.0);
        assert_close(stats.p99_ms, 10.0);
        assert_close(stats.low1_fps.unwrap(), 10.0);
        assert_close(stats.low01_fps.unwrap(), 10.0);
        assert_close(stats.avg_fps, 1000.0 / 10.9);
    }

    #[test]
    fn single_slow_frame_only_reaches_the_point_one_percent_low() {
        let frames = std::iter::repeat_n(10.0, 999).chain(std::iter::once(200.0));
        let stats = window_of(frames).stats().unwrap();
        assert_close(stats.low01_fps.unwrap(), 5.0);
        assert_close(
            stats.low1_fps.unwrap(),
            1000.0 / ((9.0 * 10.0 + 200.0) / 10.0),
        );
    }

    #[test]
    fn too_few_samples_publish_nothing() {
        assert!(window_of(std::iter::repeat_n(16.0, MIN_SAMPLES - 1))
            .stats()
            .is_none());
        let stats = window_of(std::iter::repeat_n(16.0, MIN_SAMPLES))
            .stats()
            .unwrap();
        assert_eq!(stats.low1_fps, None);
        assert_eq!(stats.low01_fps, None);
        let stats = window_of(std::iter::repeat_n(16.0, MIN_LOW_1_SAMPLES))
            .stats()
            .unwrap();
        assert!(stats.low1_fps.is_some());
        assert_eq!(stats.low01_fps, None);
    }

    #[test]
    fn invalid_intervals_are_rejected() {
        let mut window = FrameWindow::default();
        for ms in [f64::NAN, f64::INFINITY, -1.0, 0.0, 0.1, 5_000.5] {
            assert!(!window.record(1_000, ms));
        }
        assert_eq!(window.len(), 0);
        assert!(window.record(1_000, MIN_FRAME_MS));
        assert!(window.record(2_000, MAX_FRAME_MS));
        assert_eq!(window.len(), 2);
    }

    #[test]
    fn window_is_bounded_by_time_and_by_capacity() {
        let mut window = FrameWindow::default();
        for second in 0..180_u64 {
            window.record(second * 1_000_000, 16.0);
        }
        assert_eq!(window.len(), 61);

        let mut dense = FrameWindow::default();
        for index in 0..(CAPACITY as u64 * 3) {
            dense.record(index, 1.0);
        }
        assert_eq!(dense.len(), CAPACITY);
    }

    #[test]
    fn backwards_timestamps_restart_the_window() {
        let mut window = window_of(std::iter::repeat_n(16.0, 50));
        assert!(window.record(1, 16.0));
        assert_eq!(window.len(), 1);
        assert!(window.stats().is_none());
    }

    #[test]
    fn recent_time_follows_the_last_second_only() {
        let frames = std::iter::repeat_n(10.0, 200).chain(std::iter::repeat_n(50.0, 40));
        let stats = window_of(frames).stats().unwrap();
        assert_close(stats.recent_ms, 50.0);
        assert_close(stats.avg_ms, 4000.0 / 240.0);
    }

    #[test]
    fn timestamps_become_intervals_and_skip_duplicates() {
        let mut window = FrameWindow::default();
        assert!(!window.record_timestamp(1_000_000));
        assert!(window.record_timestamp(1_016_667));
        assert!(!window.record_timestamp(1_016_667));
        assert!(window.record_timestamp(1_033_334));
        assert_eq!(window.len(), 2);
    }

    #[test]
    fn backwards_timestamps_restart_interval_tracking() {
        let mut window = FrameWindow::default();
        for index in 0..50_u64 {
            window.record_timestamp(1_000_000 + index * 16_667);
        }
        assert_eq!(window.len(), 49);
        assert!(!window.record_timestamp(500));
        assert_eq!(window.len(), 0);
        assert!(window.record_timestamp(17_167));
        assert_eq!(window.len(), 1);
    }

    #[test]
    fn reporter_throttles_to_one_line_per_second_and_resets_on_switch() {
        let stats = window_of(std::iter::repeat_n(16.0, 200)).stats().unwrap();
        let mut reporter = StatsReporter::default();
        let first = reporter
            .observe(Some(&stats), Duration::from_secs(10), 1_700_000_000_000)
            .unwrap();
        let first: Value = serde_json::from_str(first.trim()).unwrap();
        assert_eq!(first["type"], "frameStats");
        assert_eq!(first["generation"], 0);
        assert_eq!(first["samples"], 200);
        assert_eq!(first["p99Ms"], 16.0);
        assert!(first.get("low01Fps").is_none());
        assert!(reporter
            .observe(Some(&stats), Duration::from_millis(10_500), 0)
            .is_none());
        assert!(reporter
            .observe(Some(&stats), Duration::from_millis(11_000), 0)
            .is_some());

        let reset: Value = serde_json::from_str(reporter.switch_target().unwrap().trim()).unwrap();
        assert_eq!(reset["reset"], true);
        assert_eq!(reset["generation"], 0);
        assert!(reporter.switch_target().is_none());
        let next: Value = serde_json::from_str(
            reporter
                .observe(Some(&stats), Duration::from_millis(11_100), 0)
                .unwrap()
                .trim(),
        )
        .unwrap();
        assert_eq!(next["generation"], 2);
    }

    #[test]
    fn reporter_announces_lost_statistics_once() {
        let stats = window_of(std::iter::repeat_n(16.0, 200)).stats().unwrap();
        let mut reporter = StatsReporter::default();
        assert!(reporter.observe(None, Duration::ZERO, 0).is_none());
        reporter.observe(Some(&stats), Duration::from_secs(1), 0);
        assert!(reporter
            .observe(None, Duration::from_secs(2), 0)
            .unwrap()
            .contains("\"reset\":true"));
        assert!(reporter.observe(None, Duration::from_secs(3), 0).is_none());
    }

    #[test]
    fn display_key_ignores_changes_below_hud_precision() {
        let base = window_of(std::iter::repeat_n(10.0, 200)).stats().unwrap();
        let mut nearly = base;
        nearly.recent_ms += 0.04;
        nearly.avg_fps += 0.2;
        assert_eq!(base.display_key(), nearly.display_key());
        let mut slower = base;
        slower.recent_ms += 0.1;
        assert_ne!(base.display_key(), slower.display_key());
        let mut without_low = base;
        without_low.low1_fps = None;
        assert_ne!(base.display_key(), without_low.display_key());
    }

    #[test]
    fn only_statistic_lines_request_a_capture() {
        for metric in ["frametime", "low1", "low01"] {
            assert!(is_statistic_line(&line(metric)));
        }
        for metric in ["fps", "cpu", "displayHz"] {
            assert!(!is_statistic_line(&line(metric)));
        }
        let mut unnamed = line("fps");
        unnamed.metric = None;
        assert!(!is_statistic_line(&unnamed));
    }

    #[test]
    fn hud_lines_show_statistics_or_dashes() {
        let mut lines = vec![line("frametime"), line("low1"), line("low01"), line("cpu")];
        let stats = window_of(std::iter::repeat_n(10.0, 200)).stats().unwrap();
        apply_lines(&mut lines, Some(&stats));
        assert_eq!(lines[0].value, "10.0");
        assert_eq!(lines[0].status, Some(MetricStatus::Good));
        assert_eq!(lines[1].value, "100");
        assert_eq!(lines[2].value, "--");
        assert_eq!(lines[2].status, Some(MetricStatus::Unknown));
        assert_eq!(lines[3].value, "--");
        assert_eq!(lines[3].status, None);

        apply_lines(&mut lines, None);
        assert!(lines[..3].iter().all(|line| line.value == "--"));
    }

    #[test]
    fn selection_stats_match_full_sort_reference() {
        let mut seed: u64 = 0x9E37_79B9_7F4A_7C15;
        let samples: Vec<f64> = (0..1_337)
            .map(|i| {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                if i % 73 == 0 {
                    42.5 // duplicates
                } else {
                    1.0 + ((seed >> 33) as f64 / u32::MAX as f64) * 80.0
                }
            })
            .collect();
        let window = window_of(samples.iter().copied());
        let actual = window.stats().unwrap();

        let mut sorted = samples.clone();
        sorted.sort_by(f64::total_cmp);
        let pct = |p: usize| {
            let rank = (sorted.len() * p).div_ceil(100);
            sorted[rank.clamp(1, sorted.len()) - 1]
        };
        let low = |one_in: usize| {
            let count = sorted.len().div_ceil(one_in).clamp(1, sorted.len());
            1000.0 / (sorted[sorted.len() - count..].iter().sum::<f64>() / count as f64)
        };

        assert_eq!(actual.samples, sorted.len());
        assert_close(actual.p50_ms, pct(50));
        assert_close(actual.p95_ms, pct(95));
        assert_close(actual.p99_ms, pct(99));
        assert_close(actual.low1_fps.unwrap(), low(100));
        assert_close(actual.low01_fps.unwrap(), low(1_000));
    }
}
