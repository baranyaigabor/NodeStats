use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

use csv::StringRecord;

use crate::frametime::{FrameStats, FrameWindow};

pub(super) struct Fields {
    process: usize,
    swap_chain: usize,
    displayed_time: usize,
}

impl Fields {
    pub(super) fn from_header(header: &StringRecord) -> Option<Self> {
        let find = |name| header.iter().position(|field| field == name);
        Some(Self {
            process: find("ProcessID")?,
            swap_chain: find("SwapChainAddress")?,
            displayed_time: find("DisplayedTime")?,
        })
    }

    pub(super) fn display(&self, row: &StringRecord, pid: u32) -> Option<(u64, f64)> {
        if row.get(self.process)?.parse::<u32>().ok()? != pid {
            return None;
        }
        let chain = row.get(self.swap_chain)?;
        let chain = u64::from_str_radix(
            chain
                .strip_prefix("0x")
                .or_else(|| chain.strip_prefix("0X"))
                .unwrap_or(chain),
            16,
        )
        .ok()?;
        let duration = row.get(self.displayed_time)?.parse::<f64>().ok()?;
        (duration.is_finite() && (0.25..=5_000.0).contains(&duration)).then_some((chain, duration))
    }
}

const MAX_CHAINS: usize = 8;
const CHAIN_RETENTION: Duration = Duration::from_secs(10);

struct ChainFrames {
    window: FrameWindow,
    timeline_micros: f64,
    last_frame: Instant,
}

#[derive(Default)]
pub(super) struct Displays {
    recent: VecDeque<(Instant, u64, f64)>,
    chains: HashMap<u64, ChainFrames>,
}

impl Displays {
    pub(super) fn push(&mut self, chain: u64, duration: f64, now: Instant) {
        while self
            .recent
            .front()
            .is_some_and(|(at, _, _)| now.duration_since(*at) > Duration::from_secs(1))
            || self.recent.len() >= 1024
        {
            self.recent.pop_front();
        }
        self.recent.push_back((now, chain, duration));
        self.record_interval(chain, duration, now);
    }

    fn record_interval(&mut self, chain: u64, duration: f64, now: Instant) {
        self.chains
            .retain(|_, frames| now.duration_since(frames.last_frame) <= CHAIN_RETENTION);
        if !self.chains.contains_key(&chain) && self.chains.len() >= MAX_CHAINS {
            let stalest = self
                .chains
                .iter()
                .min_by_key(|(_, frames)| frames.last_frame)
                .map(|(chain, _)| *chain);
            if let Some(stalest) = stalest {
                self.chains.remove(&stalest);
            }
        }
        let frames = self.chains.entry(chain).or_insert_with(|| ChainFrames {
            window: FrameWindow::default(),
            timeline_micros: 0.0,
            last_frame: now,
        });
        frames.timeline_micros += duration * 1000.0;
        frames
            .window
            .record(frames.timeline_micros.round() as u64, duration);
        frames.last_frame = now;
    }

    fn dominant_chain(&self, now: Instant) -> Option<(u64, usize, f64)> {
        let mut chains = HashMap::<u64, (usize, f64)>::new();
        for (at, chain, duration) in &self.recent {
            if now.duration_since(*at) <= Duration::from_secs(1) {
                let current = chains.entry(*chain).or_default();
                current.0 += 1;
                current.1 += duration;
            }
        }
        // Overlay and video swap chains can coexist with the game's main chain.
        // Use the dominant chain instead of summing presents across all of them.
        chains
            .into_iter()
            .map(|(chain, (count, duration))| (chain, count, duration))
            .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.2.total_cmp(&a.2)))
    }

    pub(super) fn rate_and_stats(&self, now: Instant) -> (Option<u32>, Option<FrameStats>) {
        let Some((chain, count, duration)) = self.dominant_chain(now) else {
            return (None, None);
        };
        let rate = (count >= 2).then(|| (count as f64 * 1000.0 / duration).round() as u32);
        let stats = self.chains.get(&chain).and_then(|c| c.window.stats());
        (rate, stats)
    }

    #[cfg(test)]
    pub(super) fn rate(&self, now: Instant) -> Option<u32> {
        self.rate_and_stats(now).0
    }

    #[cfg(test)]
    pub(super) fn stats(&self, now: Instant) -> Option<FrameStats> {
        self.rate_and_stats(now).1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_counts_displayed_frames_from_the_target_and_dominant_chain() {
        let csv = b"Application,ProcessID,SwapChainAddress,DisplayedTime\n\"game, test.exe\",17,0x1,16.6667\nother.exe,18,0x1,5\ngame.exe,17,0x2,4\ngame.exe,17,0x1,NA\ngame.exe,17,0x1,16.6667\ngame.exe,17,0x1,16.6667\n";
        let mut reader = csv::Reader::from_reader(csv.as_slice());
        let fields = Fields::from_header(reader.headers().unwrap()).unwrap();
        let mut displays = Displays::default();
        let now = Instant::now();
        for row in reader.records().flatten() {
            if let Some((chain, duration)) = fields.display(&row, 17) {
                displays.push(chain, duration, now);
            }
        }
        assert_eq!(displays.rate(now), Some(60));
        assert_eq!(displays.rate(now + Duration::from_secs(2)), None);
    }

    #[test]
    fn statistics_follow_the_dominant_chain_only() {
        let mut displays = Displays::default();
        let start = Instant::now();
        for frame in 0..200_u32 {
            let now = start + Duration::from_millis(u64::from(frame) * 5);
            displays.push(1, 8.0, now);
            if frame % 20 == 0 {
                displays.push(2, 40.0, now);
            }
        }
        let now = start + Duration::from_millis(1_000);
        let stats = displays.stats(now).unwrap();
        assert_eq!(stats.samples, 200);
        assert!((stats.p99_ms - 8.0).abs() < f64::EPSILON);
        assert!((stats.avg_fps - 125.0).abs() < 0.01);
        assert_eq!(displays.stats(now + Duration::from_secs(3)), None);
    }

    #[test]
    fn few_frames_produce_no_statistics() {
        let mut displays = Displays::default();
        let now = Instant::now();
        for _ in 0..10 {
            displays.push(1, 16.6667, now);
        }
        assert!(displays.rate(now).is_some());
        assert_eq!(displays.stats(now), None);
    }

    #[test]
    fn tracked_chains_are_bounded() {
        let mut displays = Displays::default();
        let start = Instant::now();
        for chain in 0..64_u64 {
            displays.push(chain, 16.0, start + Duration::from_millis(chain));
        }
        assert!(displays.chains.len() <= MAX_CHAINS);
    }

    #[test]
    fn fractional_microseconds_do_not_truncate_timeline() {
        let mut displays = Displays::default();
        let start = Instant::now();
        // Each frame is 333.3 microseconds. Integer truncation would lose 0.3 us/frame (300 us over 1000 frames).
        for _ in 0..1_000 {
            displays.push(1, 0.3333, start);
        }
        let chain = displays.chains.get(&1).expect("chain 1 present");
        let expected = 1_000.0 * 333.3;
        assert!(
            (chain.timeline_micros - expected).abs() < 1e-6,
            "expected timeline_micros={expected}, got {}",
            chain.timeline_micros
        );
    }
}
