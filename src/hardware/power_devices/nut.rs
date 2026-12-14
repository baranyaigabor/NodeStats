//! A read-only, opt-in client for a Network UPS Tools server.
//!
//! Nothing runs unless `[nut]` in `config.toml` or `NODESTATS_NUT_HOST` names a server, and the
//! settings are re-read with the policy, so removing them stops the polling within seconds. The
//! adapter sends two list queries only (see [`protocol`]), keeps the last good reading of every UPS
//! in an expiring cache and reports a UPS that stops answering as stale, then drops it.

mod cache;
mod connection;
mod mapping;
mod protocol;
pub(crate) mod settings;

use super::model::PowerDevice;
use crate::hardware::SourceState;
use cache::{Polled, UpsCache};
use connection::{DeviceReply, Timeouts};
use protocol::NutError;
use settings::Endpoint;
use std::time::{Duration, Instant};
use time::OffsetDateTime;

pub(crate) use settings::NutSettings;

/// The shortest gap between two polls of the server. A shorter section interval reuses the cache.
const MIN_POLL_INTERVAL: Duration = Duration::from_secs(5);

/// What the adapter has to report right now.
#[derive(Clone, Debug)]
pub(crate) struct NutReading {
    pub(crate) devices: Vec<PowerDevice>,
    pub(crate) state: SourceState,
}

/// The adapter with its cache.
pub(crate) struct NutPoller {
    endpoint: Option<Endpoint>,
    cache: UpsCache,
    last_poll: Option<Instant>,
    timeouts: Timeouts,
    min_poll_interval: Duration,
}

impl NutPoller {
    /// An adapter with the production time limits.
    pub(crate) fn new() -> Self {
        Self::with_limits(Timeouts::STANDARD, MIN_POLL_INTERVAL)
    }

    fn with_limits(timeouts: Timeouts, min_poll_interval: Duration) -> Self {
        Self {
            endpoint: None,
            cache: UpsCache::new(),
            last_poll: None,
            timeouts,
            min_poll_interval,
        }
    }

    /// Brings the reading up to date for the current settings.
    ///
    /// Without settings nothing is contacted and the source is `unsupported`. Settings that fail
    /// validation make it `unknown` with the reason, again without any connection.
    pub(crate) fn refresh(&mut self, settings: Option<&NutSettings>) -> NutReading {
        let Some(settings) = settings else {
            self.forget();
            return NutReading {
                devices: Vec::new(),
                state: SourceState::unsupported("NUT is not configured"),
            };
        };
        let endpoint = match settings.endpoint() {
            Ok(endpoint) => endpoint,
            Err(reason) => {
                self.forget();
                return NutReading {
                    devices: Vec::new(),
                    state: SourceState::unknown(reason),
                };
            }
        };
        self.poll_if_due(endpoint);
        NutReading {
            devices: self.cache.devices(),
            state: self.cache.state(),
        }
    }

    fn poll_if_due(&mut self, endpoint: Endpoint) {
        if self.endpoint.as_ref() != Some(&endpoint) {
            self.cache.clear();
            self.last_poll = None;
            self.endpoint = Some(endpoint);
        }
        let due = self
            .last_poll
            .is_none_or(|polled| polled.elapsed() >= self.min_poll_interval);
        if !due {
            return;
        }
        self.last_poll = Some(Instant::now());
        let Some(endpoint) = self.endpoint.as_ref() else {
            return;
        };
        match connection::fetch(endpoint, self.timeouts) {
            Ok(replies) => self.cache.record_poll(polled(replies)),
            Err(error) => self.cache.record_unreachable(state_of(&error)),
        }
    }

    fn forget(&mut self) {
        self.endpoint = None;
        self.last_poll = None;
        self.cache.clear();
    }
}

fn polled(replies: Vec<DeviceReply>) -> Vec<Polled> {
    let collected_at = OffsetDateTime::now_utc();
    replies
        .into_iter()
        .map(|reply| Polled {
            outcome: reply
                .variables
                .map(|variables| mapping::device(&reply.ups, &variables, collected_at))
                .map_err(|error| state_of(&error)),
            ups: reply.ups,
        })
        .collect()
}

/// The source state that explains `error` to a reader of the section.
pub(crate) fn state_of(error: &NutError) -> SourceState {
    match error {
        NutError::AccessDenied => SourceState::denied("the UPS server refused this client"),
        NutError::DataStale => SourceState::unknown("the UPS driver delivers no data"),
        NutError::Server(code) => SourceState::unknown(format!("the UPS server answered {code}")),
        NutError::Connect(reason) => {
            SourceState::unknown(format!("cannot connect to the UPS server: {reason}"))
        }
        NutError::Io(reason) => SourceState::unknown(format!("the UPS server failed: {reason}")),
        NutError::Protocol(reason) => {
            SourceState::unknown(format!("the UPS server sent unexpected data: {reason}"))
        }
    }
}

#[cfg(test)]
mod fake_upsd;
#[cfg(test)]
mod tests;
