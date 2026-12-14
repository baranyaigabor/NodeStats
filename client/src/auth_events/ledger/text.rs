//! Counting of entries that arrive as log text, with the memory that recognises an entry read twice.

use super::Ledger;
use crate::{auth_events::classify::classify, section_wire::short_hash};
use time::OffsetDateTime;

const MAX_SEEN: usize = 1024;
const SEEN_HASH_BYTES: usize = 8;

impl Ledger {
    /// Remembers the entry with this key and says whether it was new. The memory is bounded, so
    /// only recent entries are recognised, which is what a read that overlaps the last one needs.
    pub(crate) fn first_sight(&mut self, key: &str) -> bool {
        let hash = short_hash(key.as_bytes(), SEEN_HASH_BYTES);
        if self.seen.contains(&hash) {
            return false;
        }
        if self.seen.len() >= MAX_SEEN {
            self.seen.pop_front();
        }
        self.seen.push_back(hash);
        true
    }

    /// Counts the event a log message describes, if it describes one. Returns whether it counted.
    pub(crate) fn count(
        &mut self,
        at: i64,
        identifier: &str,
        message: &str,
        now: OffsetDateTime,
        with_sources: bool,
    ) -> bool {
        classify(identifier, message).is_some_and(|event| self.record(at, event, now, with_sources))
    }
}
