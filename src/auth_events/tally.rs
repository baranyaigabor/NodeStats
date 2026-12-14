//! Absolute event counts per time bucket.
//!
//! The section reports the counts of the whole retention window on every delivery instead of
//! increments, so a repeated delivery replaces the earlier one and never double counts.

use super::classify::{Classified, Kind, Service};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// The width of one time bucket.
pub(crate) const BUCKET_SECS: i64 = 300;
/// How long counts are kept.
pub(crate) const WINDOW_SECS: i64 = 24 * 60 * 60;
/// Events stamped further than this ahead of the clock are ignored.
pub(crate) const FUTURE_SLACK_SECS: i64 = 5 * 60;
const MAX_BUCKETS: usize = 4096;
const MAX_NAMED: usize = 8;

/// A user name or address with the number of events that named it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Named {
    pub name: String,
    pub count: u32,
}

/// The events of one kind and service inside one time bucket.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Bucket {
    pub start: i64,
    pub kind: Kind,
    pub service: Service,
    pub count: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub users: Vec<Named>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub addresses: Vec<Named>,
}

fn tally_name(list: &mut Vec<Named>, name: String) {
    if let Some(entry) = list.iter_mut().find(|entry| entry.name == name) {
        entry.count = entry.count.saturating_add(1);
    } else if list.len() < MAX_NAMED {
        list.push(Named { name, count: 1 });
    }
}

/// The counts of the retention window.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Tally {
    buckets: BTreeMap<(i64, Kind, Service), Bucket>,
}

impl Tally {
    /// Rebuilds a tally from stored buckets, dropping duplicates of the same key.
    pub(crate) fn from_records(records: Vec<Bucket>) -> Self {
        Self {
            buckets: records
                .into_iter()
                .map(|bucket| ((bucket.start, bucket.kind, bucket.service), bucket))
                .collect(),
        }
    }

    /// The buckets in key order, for storing.
    pub(crate) fn records(&self) -> Vec<Bucket> {
        self.buckets.values().cloned().collect()
    }

    /// Adds one event that happened at `at` (seconds since the epoch). Returns whether it counted.
    ///
    /// The user and the address are kept only when `with_sources` is set.
    pub(crate) fn record(
        &mut self,
        at: i64,
        event: Classified,
        now: i64,
        with_sources: bool,
    ) -> bool {
        if at < now - WINDOW_SECS || at > now + FUTURE_SLACK_SECS {
            return false;
        }
        let start = at - at.rem_euclid(BUCKET_SECS);
        let bucket = self
            .buckets
            .entry((start, event.kind, event.service))
            .or_insert_with(|| Bucket {
                start,
                kind: event.kind,
                service: event.service,
                count: 0,
                users: Vec::new(),
                addresses: Vec::new(),
            });
        bucket.count = bucket.count.saturating_add(1);
        if with_sources {
            if let Some(user) = event.user {
                tally_name(&mut bucket.users, user);
            }
            if let Some(address) = event.address {
                tally_name(&mut bucket.addresses, address.to_string());
            }
        }
        true
    }

    /// Drops buckets older than the window and, if still too many, the oldest ones.
    pub(crate) fn prune(&mut self, now: i64) {
        let oldest = now - WINDOW_SECS - BUCKET_SECS;
        self.buckets.retain(|(start, _, _), _| *start >= oldest);
        while self.buckets.len() > MAX_BUCKETS {
            self.buckets.pop_first();
        }
    }

    /// Removes the user names and addresses, used when sources are switched off. Returns whether
    /// there was anything to remove.
    pub(crate) fn strip_sources(&mut self) -> bool {
        let mut stripped = false;
        for bucket in self.buckets.values_mut() {
            stripped |= !bucket.users.is_empty() || !bucket.addresses.is_empty();
            bucket.users.clear();
            bucket.addresses.clear();
        }
        stripped
    }

    /// The newest `limit` buckets in ascending order and how many older ones were left out.
    pub(crate) fn newest(&self, limit: usize) -> (Vec<&Bucket>, usize) {
        let skip = self.buckets.len().saturating_sub(limit);
        (self.buckets.values().skip(skip).collect(), skip)
    }

    /// The number of buckets held.
    pub(crate) fn len(&self) -> usize {
        self.buckets.len()
    }
}
