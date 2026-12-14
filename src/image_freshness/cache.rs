//! The remembered registry answers, so the registry is asked rarely.

use super::registry::Reason;
use std::{
    collections::{BTreeMap, BTreeSet},
    time::{Duration, Instant},
};
use time::OffsetDateTime;

/// How long a failed lookup is remembered before it is retried.
pub(super) const FAILURE_RETRY: Duration = Duration::from_secs(30 * 60);

/// One remembered registry answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Entry {
    pub lookup: Result<String, Reason>,
    pub checked: Instant,
    pub checked_at: OffsetDateTime,
}

/// The registry answers by normalized reference.
#[derive(Debug, Default)]
pub(super) struct Cache {
    entries: BTreeMap<String, Entry>,
}

impl Cache {
    /// Whether the reference has to be asked again at `now` for a lookup `interval`.
    ///
    /// A failure is retried after [`FAILURE_RETRY`] or the interval, whichever is shorter.
    pub(super) fn due(&self, key: &str, now: Instant, interval: Duration) -> bool {
        match self.entries.get(key) {
            None => true,
            Some(entry) => {
                let lifetime = if entry.lookup.is_ok() {
                    interval
                } else {
                    interval.min(FAILURE_RETRY)
                };
                now.saturating_duration_since(entry.checked) >= lifetime
            }
        }
    }

    pub(super) fn store(&mut self, key: String, entry: Entry) {
        self.entries.insert(key, entry);
    }

    pub(super) fn get(&self, key: &str) -> Option<&Entry> {
        self.entries.get(key)
    }

    /// Forgets the references that no longer run.
    pub(super) fn retain(&mut self, keep: &BTreeSet<String>) {
        self.entries.retain(|key, _| keep.contains(key));
    }

    pub(super) fn clear(&mut self) {
        self.entries.clear();
    }
}
