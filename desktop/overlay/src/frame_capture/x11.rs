use std::collections::VecDeque;
use std::time::{Duration, Instant};

use x11rb::connection::Connection;
use x11rb::protocol::{damage, present, Event};
use x11rb::rust_connection::RustConnection;

use super::{FrameRate, FrameReading};
use crate::desktop_target::FrameTarget;
use crate::frametime::{FrameStats, FrameWindow};

#[derive(Default)]
struct FrameTimes {
    times: VecDeque<u64>,
    latest: Option<Instant>,
}

impl FrameTimes {
    fn record(&mut self, time: u64) {
        if self.times.back().is_some_and(|last| time < *last) {
            self.times.clear();
        }
        if self.times.back() == Some(&time) {
            return;
        }
        while self
            .times
            .front()
            .is_some_and(|first| time - first > 1_000_000)
            || self.times.len() >= 1024
        {
            self.times.pop_front();
        }
        self.times.push_back(time);
        self.latest = Some(Instant::now());
    }

    fn is_fresh(&self) -> bool {
        self.latest
            .is_some_and(|latest| latest.elapsed() <= Duration::from_secs(1))
    }

    fn rate(&self) -> Option<u32> {
        if !self.is_fresh() {
            return None;
        }
        let span = self.times.back()? - self.times.front()?;
        // A short burst after focus returns is too small to estimate a stable rate.
        (span >= 200_000)
            .then(|| ((self.times.len() - 1) as f64 * 1_000_000.0 / span as f64).round() as u32)
    }
}

#[derive(Default)]
struct PresentFrames {
    times: FrameTimes,
    window: FrameWindow,
}

impl PresentFrames {
    fn record(&mut self, time: u64) {
        self.times.record(time);
        self.window.record_timestamp(time);
    }

    fn rate(&self) -> Option<u32> {
        self.times.rate()
    }

    fn stats(&self) -> Option<FrameStats> {
        if self.times.is_fresh() {
            self.window.stats()
        } else {
            None
        }
    }
}

pub(super) struct Capture {
    connection: RustConnection,
    window: u32,
    present_event: Option<u32>,
    damage_id: Option<u32>,
    presents: PresentFrames,
    updates: FrameTimes,
}

impl Capture {
    pub(super) fn open(target: FrameTarget) -> Option<Self> {
        let (connection, _) = x11rb::connect(None).ok()?;
        let window = u32::try_from(target.window).ok()?;
        let present_event = Self::subscribe_present(&connection, window);
        let damage_id = Self::subscribe_damage(&connection, window);
        if present_event.is_none() && damage_id.is_none() {
            return None;
        }
        Some(Self {
            connection,
            window,
            present_event,
            damage_id,
            presents: PresentFrames::default(),
            updates: FrameTimes::default(),
        })
    }

    fn subscribe_present(connection: &RustConnection, window: u32) -> Option<u32> {
        present::query_version(connection, 1, 0)
            .ok()?
            .reply()
            .ok()?;
        let event = connection.generate_id().ok()?;
        present::select_input(
            connection,
            event,
            window,
            present::EventMask::COMPLETE_NOTIFY,
        )
        .ok()?
        .check()
        .ok()?;
        Some(event)
    }

    fn subscribe_damage(connection: &RustConnection, window: u32) -> Option<u32> {
        damage::query_version(connection, 1, 1).ok()?.reply().ok()?;
        let id = connection.generate_id().ok()?;
        damage::create(connection, id, window, damage::ReportLevel::RAW_RECTANGLES)
            .ok()?
            .check()
            .ok()?;
        Some(id)
    }

    pub(super) fn sample(&mut self) -> Result<FrameReading, ()> {
        // Bound each drain to keep focus updates responsive even under window redraw floods.
        for _ in 0..4096 {
            let Some(event) = self.connection.poll_for_event().map_err(|_| ())? else {
                break;
            };
            match event {
                Event::PresentCompleteNotify(event)
                    if Some(event.event) == self.present_event
                        && event.window == self.window
                        && event.kind == present::CompleteKind::PIXMAP
                        && event.mode != present::CompleteMode::SKIP
                        && event.ust > 0 =>
                {
                    self.presents.record(event.ust);
                }
                Event::DamageNotify(event)
                    if Some(event.damage) == self.damage_id && event.drawable == self.window =>
                {
                    // XDamage can describe multiple rectangles for one update. Count
                    // each server timestamp once and label the result as estimated.
                    self.updates.record(u64::from(event.timestamp) * 1000);
                }
                _ => {}
            }
        }
        let rate = self
            .presents
            .rate()
            .map(|value| FrameRate {
                value,
                estimated: false,
            })
            .or_else(|| {
                self.updates.rate().map(|value| FrameRate {
                    value,
                    estimated: true,
                })
            });
        Ok(FrameReading {
            rate,
            stats: self.presents.stats(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use x11rb::protocol::xproto::{ConnectionExt, CreateWindowAux, WindowClass};

    #[test]
    fn rejects_duplicate_rectangles_and_subsecond_bursts() {
        let mut frames = FrameTimes::default();
        for index in 0..60 {
            frames.record(index * 16_667);
            frames.record(index * 16_667);
            if index < 12 {
                assert_eq!(frames.rate(), None);
            }
        }
        assert_eq!(frames.rate(), Some(60));
        frames.record(1);
        assert_eq!(frames.rate(), None);
    }

    #[test]
    fn presented_frames_produce_statistics_and_estimates_do_not() {
        let mut presents = PresentFrames::default();
        let mut updates = FrameTimes::default();
        for index in 0..120_u64 {
            presents.record(1_000_000 + index * 16_667);
            presents.record(1_000_000 + index * 16_667);
            updates.record(index * 16_667);
        }
        let stats = presents.stats().unwrap();
        assert_eq!(stats.samples, 119);
        assert!((stats.p50_ms - 16.667).abs() < 0.001);
        assert!((stats.avg_fps - 60.0).abs() < 0.1);
        assert_eq!(updates.rate(), Some(60));

        presents.record(5);
        assert!(presents.stats().is_none());
    }

    #[test]
    #[ignore = "requires an X server with the Present extension"]
    fn reads_presented_frames_from_a_real_x11_window() {
        let (connection, screen) = x11rb::connect(None).unwrap();
        let root = &connection.setup().roots[screen];
        let window = connection.generate_id().unwrap();
        connection
            .create_window(
                root.root_depth,
                window,
                root.root,
                0,
                0,
                160,
                100,
                0,
                WindowClass::INPUT_OUTPUT,
                root.root_visual,
                &CreateWindowAux::new().background_pixel(root.black_pixel),
            )
            .unwrap()
            .check()
            .unwrap();
        connection.map_window(window).unwrap().check().unwrap();
        let pixmap = connection.generate_id().unwrap();
        connection
            .create_pixmap(root.root_depth, pixmap, window, 160, 100)
            .unwrap()
            .check()
            .unwrap();
        let mut capture = Capture::open(FrameTarget {
            pid: std::process::id(),
            window: u64::from(window),
        })
        .unwrap();
        assert!(capture.present_event.is_some());
        for serial in 1..=35 {
            present::pixmap(
                &connection,
                window,
                pixmap,
                serial,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                present::Option::COPY.into(),
                0,
                0,
                0,
                &[],
            )
            .unwrap()
            .check()
            .unwrap();
            std::thread::sleep(Duration::from_millis(17));
        }
        let reading = capture.sample().unwrap();
        let rate = reading.rate.expect("expected presented frames");
        assert!(!rate.estimated);
        assert!((20..=120).contains(&rate.value), "{rate:?}");
        let stats = reading.stats.expect("expected frame intervals");
        assert!((8.0..=50.0).contains(&stats.p50_ms), "{stats:?}");
    }
}
