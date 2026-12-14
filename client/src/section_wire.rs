//! Vocabulary shared by the network sections.
//!
//! The registry stamps `status` on a whole section from the age of its collection. A section that
//! reads several independent sources also needs the state of each source, using the same words as
//! `docs/spec/contracts.md`, so a missing permission never looks like an empty result.

use ring::digest;
use serde::Serialize;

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

#[cfg(test)]
mod tests {
    use super::*;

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
}
