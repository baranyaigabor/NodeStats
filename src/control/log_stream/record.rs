//! Shapes a line of a source into the record the protocol carries.

use super::{super::wire::LogRecord, source::RawLine};
use std::collections::HashMap;
use time::{OffsetDateTime, UtcOffset, format_description::well_known::Rfc3339};

/// The longest source name the protocol accepts, in characters.
pub(super) const MAX_SOURCE_CHARS: usize = 64;
const FALLBACK_SOURCE: &str = "workload";

/// Counts the lines of every source, so equal timestamps keep their order on the server.
#[derive(Default)]
pub(super) struct Sequences {
    next: HashMap<String, u64>,
}

impl Sequences {
    fn take(&mut self, source: &str) -> u64 {
        let counter = self.next.entry(source.to_owned()).or_insert(0);
        let current = *counter;
        *counter = counter.saturating_add(1);
        current
    }
}

/// Builds the record of `line`: terminal sequences and control characters removed, the text cut to
/// `max_chars` characters and marked when it was, the timestamp in UTC with milliseconds and the next sequence of its source.
pub(super) fn shape(line: RawLine, max_chars: usize, sequences: &mut Sequences) -> LogRecord {
    let source = source_name(&line.source);
    let seq = sequences.take(&source);
    let (text, truncated) = clean(&line.text, max_chars);
    LogRecord {
        timestamp: format_timestamp(line.timestamp),
        text,
        truncated: truncated.then_some(true),
        seq: Some(seq),
        stream: Some(line.channel),
        source,
    }
}

/// Splits the RFC 3339 timestamp `docker logs --timestamps` puts in front of a line.
///
/// A line without a usable timestamp keeps its whole text and gets `fallback` as its time.
pub(super) fn split_timestamp(line: &str, fallback: OffsetDateTime) -> (OffsetDateTime, &str) {
    line.split_once(' ')
        .and_then(|(stamp, text)| {
            OffsetDateTime::parse(stamp, &Rfc3339)
                .ok()
                .map(|parsed| (parsed, text))
        })
        .unwrap_or((fallback, line))
}

/// The timestamp in UTC with exactly three fractional digits, the form of the protocol document.
pub(super) fn format_timestamp(timestamp: OffsetDateTime) -> String {
    let utc = timestamp.to_offset(UtcOffset::UTC);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        utc.year(),
        u8::from(utc.month()),
        utc.day(),
        utc.hour(),
        utc.minute(),
        utc.second(),
        utc.millisecond()
    )
}

/// The source name as the protocol carries it: no control characters, at most 64 characters,
/// never empty.
pub(super) fn source_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|character| !character.is_control())
        .take(MAX_SOURCE_CHARS)
        .collect();
    if cleaned.is_empty() {
        FALLBACK_SOURCE.to_owned()
    } else {
        cleaned
    }
}

/// The readable text of a line and whether it was cut.
fn clean(text: &str, max_chars: usize) -> (String, bool) {
    let mut cleaned = String::new();
    let mut length = 0;
    let mut rest = text.chars();
    while let Some(character) = rest.next() {
        if character == ESCAPE {
            skip_sequence(&mut rest);
        } else if !character.is_control() || character == '\t' {
            if length == max_chars {
                return (cleaned, true);
            }
            cleaned.push(character);
            length += 1;
        }
    }
    (cleaned, false)
}

const ESCAPE: char = '\u{1b}';
const BELL: char = '\u{7}';

/// Skips a terminal sequence, such as a colour, whose escape character was just read. Without its
/// first character the rest would stay in the text as `[31m`.
fn skip_sequence(rest: &mut std::str::Chars<'_>) {
    match rest.next() {
        Some('[') => {
            rest.find(|character| ('@'..='~').contains(character));
        }
        // A title or a link ends with a bell or with an escape and a backslash.
        Some(']') => {
            if rest.find(|character| matches!(*character, BELL | ESCAPE)) == Some(ESCAPE) {
                rest.next();
            }
        }
        // A character set is named by one more character.
        Some('(' | ')') => {
            rest.next();
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::control::wire::LogChannel;

    fn line(source: &str, text: &str) -> RawLine {
        RawLine {
            source: source.into(),
            channel: LogChannel::Stdout,
            timestamp: OffsetDateTime::from_unix_timestamp(1_767_225_600).unwrap(),
            text: text.into(),
        }
    }

    #[test]
    fn a_record_has_a_utc_millisecond_timestamp_and_a_sequence_per_source() {
        let mut sequences = Sequences::default();
        let first = shape(line("web", "one"), 4096, &mut sequences);
        let other = shape(line("db", "two"), 4096, &mut sequences);
        let second = shape(line("web", "three"), 4096, &mut sequences);
        assert_eq!(first.timestamp, "2026-01-01T00:00:00.000Z");
        assert_eq!(
            (first.seq, other.seq, second.seq),
            (Some(0), Some(0), Some(1))
        );
        assert_eq!(first.stream, Some(LogChannel::Stdout));
    }

    #[test]
    fn control_characters_are_removed_and_the_text_is_cut_by_characters() {
        let mut sequences = Sequences::default();
        let record = shape(line("web", "\u{1b}[31mred\u{7}\ttab\r"), 5, &mut sequences);
        assert_eq!(
            (record.text.as_str(), record.truncated),
            ("red\tt", Some(true))
        );
        let wide = shape(line("web", "ééééé"), 3, &mut sequences);
        assert_eq!((wide.text.as_str(), wide.truncated), ("ééé", Some(true)));
        let whole = shape(line("web", "ééé\u{1b}[0m"), 3, &mut sequences);
        assert_eq!((whole.text.as_str(), whole.truncated), ("ééé", None));
    }

    #[test]
    fn terminal_sequences_disappear_as_a_whole() {
        for (raw, text) in [
            ("\u{1b}[1;31mERROR\u{1b}[0m failed", "ERROR failed"),
            ("\u{1b}]0;title\u{7}after a title", "after a title"),
            (
                "\u{1b}]8;;https://nodestats.example\u{1b}\\link\u{1b}]8;;\u{1b}\\ end",
                "link end",
            ),
            ("\u{1b}(Bplain\u{1b}M", "plain"),
            ("rate[5m] and [31m stay", "rate[5m] and [31m stay"),
            ("cut off \u{1b}[3", "cut off "),
            ("\u{1b}", ""),
        ] {
            assert_eq!(clean(raw, 100), (text.to_owned(), false), "{raw:?}");
        }
    }

    #[test]
    fn source_names_are_bounded_and_never_empty() {
        let mut sequences = Sequences::default();
        let long = "x".repeat(200);
        assert_eq!(
            shape(line(&long, "a"), 10, &mut sequences)
                .source
                .chars()
                .count(),
            MAX_SOURCE_CHARS
        );
        assert_eq!(
            shape(line("\u{0}", "a"), 10, &mut sequences).source,
            "workload"
        );
    }

    #[test]
    fn the_timestamp_of_docker_is_split_off_and_a_missing_one_falls_back() {
        let fallback = OffsetDateTime::from_unix_timestamp(5).unwrap();
        let (stamp, text) =
            split_timestamp("2026-01-01T00:00:00.120123456Z GET /health 200", fallback);
        assert_eq!(format_timestamp(stamp), "2026-01-01T00:00:00.120Z");
        assert_eq!(text, "GET /health 200");
        let (stamp, text) = split_timestamp("no stamp here", fallback);
        assert_eq!((stamp, text), (fallback, "no stamp here"));
        let (stamp, text) = split_timestamp("2026-01-01T00:00:00Z", fallback);
        assert_eq!((stamp, text), (fallback, "2026-01-01T00:00:00Z"));
    }

    #[test]
    fn an_offset_timestamp_is_normalized_to_utc() {
        let fallback = OffsetDateTime::from_unix_timestamp(5).unwrap();
        let (stamp, _) = split_timestamp("2026-01-01T02:00:00.5+02:00 x", fallback);
        assert_eq!(format_timestamp(stamp), "2026-01-01T00:00:00.500Z");
    }
}
