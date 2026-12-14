//! The last good reading of every UPS and how long it has been missing.
//!
//! A UPS that stops answering is not dropped at once. Its last values stay visible with a count of
//! the missed polls, turn `stale` after [`STALE_AFTER_MISSED_POLLS`] and disappear after
//! [`DROP_AFTER_MISSED_POLLS`], so a short outage never looks like a measurement and a long one
//! never leaves a ghost behind.

use super::super::model::PowerDevice;
use crate::hardware::{SourceState, SourceStatus};
use std::collections::BTreeMap;

/// Missed polls after which a cached reading is reported as stale.
pub(crate) const STALE_AFTER_MISSED_POLLS: u32 = 3;
/// Missed polls after which a cached reading is dropped.
pub(crate) const DROP_AFTER_MISSED_POLLS: u32 = 10;

/// What one poll found for one UPS.
#[derive(Clone, Debug)]
pub(crate) struct Polled {
    pub(crate) ups: String,
    pub(crate) outcome: Result<PowerDevice, SourceState>,
}

struct Entry {
    device: PowerDevice,
    missed_polls: u32,
}

/// The cache of the NUT adapter.
pub(crate) struct UpsCache {
    entries: BTreeMap<String, Entry>,
    state: SourceState,
}

impl UpsCache {
    /// An empty cache that has not polled yet.
    pub(crate) fn new() -> Self {
        Self {
            entries: BTreeMap::new(),
            state: SourceState::unknown("the UPS server has not been polled yet"),
        }
    }

    /// Records the outcome of a poll that reached the server.
    ///
    /// A UPS missing from `polled` counts as a missed poll, like one that failed.
    pub(crate) fn record_poll(&mut self, polled: Vec<Polled>) {
        let mut seen: Vec<&str> = Vec::new();
        let mut first_failure: Option<SourceState> = None;
        for item in &polled {
            seen.push(&item.ups);
            match &item.outcome {
                Ok(device) => {
                    self.entries.insert(
                        item.ups.clone(),
                        Entry {
                            device: device.clone(),
                            missed_polls: 0,
                        },
                    );
                }
                Err(state) => {
                    first_failure.get_or_insert_with(|| state.clone());
                    if let Some(entry) = self.entries.get_mut(&item.ups) {
                        entry.missed_polls += 1;
                    }
                }
            }
        }
        for (ups, entry) in &mut self.entries {
            if !seen.contains(&ups.as_str()) {
                entry.missed_polls += 1;
            }
        }
        self.state = first_failure.unwrap_or_else(SourceState::ok);
        self.drop_expired();
    }

    /// Records a poll that could not reach the server at all.
    pub(crate) fn record_unreachable(&mut self, state: SourceState) {
        for entry in self.entries.values_mut() {
            entry.missed_polls += 1;
        }
        self.state = state;
        self.drop_expired();
    }

    /// Forgets everything, for a changed or removed configuration.
    pub(crate) fn clear(&mut self) {
        *self = Self::new();
    }

    /// The devices to report, stale ones marked, ordered by identifier.
    pub(crate) fn devices(&self) -> Vec<PowerDevice> {
        self.entries.values().map(report).collect()
    }

    /// How the last poll went.
    pub(crate) fn state(&self) -> SourceState {
        self.state.clone()
    }

    fn drop_expired(&mut self) {
        self.entries
            .retain(|_, entry| entry.missed_polls < DROP_AFTER_MISSED_POLLS);
    }
}

fn report(entry: &Entry) -> PowerDevice {
    let mut device = entry.device.clone();
    if entry.missed_polls == 0 {
        return device;
    }
    if let Some(ups) = device.ups.as_mut() {
        ups.missed_polls = Some(entry.missed_polls);
    }
    if entry.missed_polls >= STALE_AFTER_MISSED_POLLS {
        device.status = SourceStatus::Stale;
        device.reason = Some(format!(
            "no fresh data for {} polls, the values are from the last good poll",
            entry.missed_polls
        ));
    }
    device
}

#[cfg(test)]
mod tests;
