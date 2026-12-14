//! Vocabulary shared by the network sections.
//!
//! The registry stamps `status` on a whole section from the age of its collection. A section that
//! reads several independent sources also needs the state of each source, using the same words as
//! `docs/spec/contracts.md`, so a missing permission never looks like an empty result.

use ring::digest;
use serde::Serialize;
use serde_json::Value;

/// The state of one data source of a section.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SourceStatus {
    /// The latest read succeeded.
    Ok,
    /// The latest read failed and the value is an older one.
    Stale,
    /// The source could not be read for a reason that may pass, and nothing older is kept.
    Unknown,
    /// The source exists but this account may not read it.
    Denied,
    /// The source does not exist on this machine, or on this platform.
    Unsupported,
}

/// Removes control characters, trims the text and keeps at most `max_chars` characters.
pub(crate) fn bounded_text(input: &str, max_chars: usize) -> String {
    let cleaned: String = input.chars().filter(|c| !c.is_control()).collect();
    cleaned.trim().chars().take(max_chars).collect()
}

/// A stable identifier derived from a secret-free identity string.
///
/// It is the first `bytes` bytes of the SHA-256 of `identity` as lower-case hex, so the original
/// value, which can be a public key, never leaves the process.
pub(crate) fn short_hash(identity: &[u8], bytes: usize) -> String {
    digest::digest(&digest::SHA256, identity)
        .as_ref()
        .iter()
        .take(bytes)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The serialized size a section value stays under, with room below the registry limit.
pub(crate) const SECTION_BUDGET_BYTES: usize = 200 * 1024;
const FIT_ROUNDS: usize = 6;
const FIT_MARGIN_PERCENT: usize = 90;

/// Builds a section value that shows as many of `count` entries as fit the size budget.
///
/// `build` renders the value with the first `shown` entries. When the value is larger than
/// [`SECTION_BUDGET_BYTES`] the entry count is cut in proportion and the value is built again, so
/// a crowded machine loses entries at the end of the list instead of the whole section, which the
/// registry would refuse. Returns the value and the number of entries it shows.
pub(crate) fn fit_entries(
    count: usize,
    mut build: impl FnMut(usize) -> Option<Value>,
) -> Option<(Value, usize)> {
    let mut shown = count;
    for _ in 0..FIT_ROUNDS {
        let value = build(shown)?;
        let size = serde_json::to_vec(&value).ok()?.len();
        if size <= SECTION_BUDGET_BYTES || shown == 0 {
            return Some((value, shown));
        }
        shown = shown * SECTION_BUDGET_BYTES / size * FIT_MARGIN_PERCENT / 100;
    }
    build(0).map(|value| (value, 0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn bounded_text_drops_control_characters_and_truncates_by_characters() {
        assert_eq!(bounded_text("  a\u{7}b\nc  ", 10), "abc");
        assert_eq!(bounded_text("ééééé", 3), "ééé");
        assert_eq!(bounded_text("\u{0}\u{1}", 5), "");
    }

    #[test]
    fn short_hash_is_a_stable_prefix_of_the_sha256_digest() {
        assert_eq!(short_hash(b"abc", 4), "ba7816bf");
        assert_eq!(short_hash(b"abc", 4), short_hash(b"abc", 4));
        assert_ne!(short_hash(b"abc", 4), short_hash(b"abd", 4));
        assert_eq!(short_hash(b"abc", 12).len(), 24);
    }

    fn entries(shown: usize, width: usize) -> Option<Value> {
        Some(json!({ "items": vec!["x".repeat(width); shown] }))
    }

    #[test]
    fn a_value_within_the_budget_is_kept_whole() {
        let (value, shown) = fit_entries(10, |shown| entries(shown, 100)).unwrap();
        assert_eq!(shown, 10);
        assert_eq!(value["items"].as_array().unwrap().len(), 10);
    }

    #[test]
    fn an_oversized_value_loses_entries_until_it_fits() {
        let (value, shown) = fit_entries(5_000, |shown| entries(shown, 1_000)).unwrap();
        assert!(shown > 0 && shown < 5_000);
        assert_eq!(value["items"].as_array().unwrap().len(), shown);
        assert!(serde_json::to_vec(&value).unwrap().len() <= SECTION_BUDGET_BYTES);
    }

    #[test]
    fn a_builder_that_refuses_ends_the_search() {
        assert!(fit_entries(3, |_| None).is_none());
    }

    #[test]
    fn an_entry_that_never_fits_leaves_an_empty_list() {
        let (value, shown) = fit_entries(3, |shown| entries(shown, SECTION_BUDGET_BYTES)).unwrap();
        assert_eq!(shown, 0);
        assert!(value["items"].as_array().unwrap().is_empty());
    }
}
