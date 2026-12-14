use std::io::{self, Write};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::desktop_target::FrameTarget;
use crate::frametime::{FrameStats, StatsReporter};

#[cfg(windows)]
#[path = "frame_capture/presentmon.rs"]
mod imp;
#[cfg(target_os = "linux")]
#[path = "frame_capture/x11.rs"]
mod imp;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FrameRate {
    pub value: u32,
    pub estimated: bool,
}

/// One publication of a capture: the displayed rate and, only when the source
/// delivers per-frame intervals, their window statistics.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct FrameReading {
    pub rate: Option<FrameRate>,
    pub stats: Option<FrameStats>,
}

impl FrameReading {
    fn differs_on_screen(&self, other: &Self) -> bool {
        self.rate != other.rate
            || self.stats.map(FrameStats::display_key) != other.stats.map(FrameStats::display_key)
    }
}

fn write_report(line: Option<String>) {
    if let Some(line) = line {
        let mut output = io::stdout().lock();
        let _ = output.write_all(line.as_bytes());
        let _ = output.flush();
    }
}

fn unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

pub(crate) struct FrameMonitor {
    requests: Option<mpsc::Sender<Option<FrameTarget>>>,
    worker: Option<thread::JoinHandle<()>>,
}

impl FrameMonitor {
    pub(crate) fn new(
        publish: impl Fn(Option<FrameTarget>, FrameReading) -> bool + Send + 'static,
    ) -> Self {
        let (requests, changes) = mpsc::channel();
        let worker = thread::spawn(move || {
            const PUBLICATION: Duration = Duration::from_millis(200);
            let mut active = None;
            let mut capture: Option<imp::Capture> = None;
            let mut previous = FrameReading::default();
            let mut reporter = StatsReporter::default();
            let started = Instant::now();

            loop {
                let change = if capture.is_some() {
                    changes.recv_timeout(PUBLICATION)
                } else {
                    changes.recv().map_err(|_| RecvTimeoutError::Disconnected)
                };
                match change {
                    Ok(mut target) => {
                        // Focus can change several times while the OS tears down a capture.
                        while let Ok(next) = changes.try_recv() {
                            target = next;
                        }
                        if target != active {
                            drop(capture.take());
                            write_report(reporter.switch_target());
                            active = target;
                            previous = FrameReading::default();
                            capture = target.and_then(imp::Capture::open);
                        }
                    }
                    Err(RecvTimeoutError::Timeout) => {
                        let reading = match capture.as_mut().map(imp::Capture::sample) {
                            Some(Ok(reading)) => reading,
                            _ => {
                                drop(capture.take());
                                FrameReading::default()
                            }
                        };
                        write_report(reporter.observe(
                            reading.stats.as_ref(),
                            started.elapsed(),
                            unix_millis(),
                        ));
                        if reading.differs_on_screen(&previous) {
                            if !publish(active, reading) {
                                break;
                            }
                            previous = reading;
                        }
                    }
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            }
        });
        Self {
            requests: Some(requests),
            worker: Some(worker),
        }
    }

    pub(crate) fn set_target(&self, target: Option<FrameTarget>) {
        if let Some(requests) = &self.requests {
            let _ = requests.send(target);
        }
    }
}

impl Drop for FrameMonitor {
    fn drop(&mut self) {
        self.requests.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
