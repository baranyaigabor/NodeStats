use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::Duration;

use crate::desktop_target::FrameTarget;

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

pub(crate) struct FrameMonitor {
    requests: Option<mpsc::Sender<Option<FrameTarget>>>,
    worker: Option<thread::JoinHandle<()>>,
}

impl FrameMonitor {
    pub(crate) fn new(
        publish: impl Fn(Option<FrameTarget>, Option<FrameRate>) -> bool + Send + 'static,
    ) -> Self {
        let (requests, changes) = mpsc::channel();
        let worker = thread::spawn(move || {
            const PUBLICATION: Duration = Duration::from_millis(200);
            let mut active = None;
            let mut capture: Option<imp::Capture> = None;
            let mut previous = None;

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
                            active = target;
                            previous = None;
                            capture = target.and_then(imp::Capture::open);
                        }
                    }
                    Err(RecvTimeoutError::Timeout) => {
                        let rate = match capture.as_mut().map(imp::Capture::sample) {
                            Some(Ok(rate)) => rate,
                            _ => {
                                drop(capture.take());
                                None
                            }
                        };
                        if rate != previous {
                            if !publish(active, rate) {
                                break;
                            }
                            previous = rate;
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
