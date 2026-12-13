use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

use csv::StringRecord;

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

#[derive(Default)]
pub(super) struct Displays(VecDeque<(Instant, u64, f64)>);

impl Displays {
    pub(super) fn push(&mut self, chain: u64, duration: f64, now: Instant) {
        while self
            .0
            .front()
            .is_some_and(|(at, _, _)| now.duration_since(*at) > Duration::from_secs(1))
            || self.0.len() >= 1024
        {
            self.0.pop_front();
        }
        self.0.push_back((now, chain, duration));
    }

    pub(super) fn rate(&self, now: Instant) -> Option<u32> {
        let mut chains = HashMap::<u64, (usize, f64)>::new();
        for (at, chain, duration) in &self.0 {
            if now.duration_since(*at) <= Duration::from_secs(1) {
                let current = chains.entry(*chain).or_default();
                current.0 += 1;
                current.1 += duration;
            }
        }
        // Overlay and video swap chains can coexist with the game's main chain.
        // Use the dominant chain instead of summing presents across all of them.
        let (count, duration) = chains
            .into_values()
            .max_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.total_cmp(&a.1)))?;
        (count >= 2).then(|| (count as f64 * 1000.0 / duration).round() as u32)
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
}
