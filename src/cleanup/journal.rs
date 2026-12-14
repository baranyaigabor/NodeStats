//! The disk usage of the systemd journal, the one system log the inventory knows.

const BINARY_UNITS: [(char, u64); 5] = [
    ('K', 1 << 10),
    ('M', 1 << 20),
    ('G', 1 << 30),
    ('T', 1 << 40),
    ('P', 1 << 50),
];

/// Reads the size from the output of `journalctl --disk-usage`, for example
/// `Archived and active journals take up 3.9G in the file system.`
pub(super) fn parse_disk_usage(text: &str) -> Option<u64> {
    let after = text.split_once("take up ")?.1;
    let size = after.split_whitespace().next()?;
    let unit = size.chars().last().filter(char::is_ascii_alphabetic);
    let number = size.trim_end_matches(|character: char| character.is_ascii_alphabetic());
    let amount: f64 = number.parse().ok()?;
    let factor = match unit {
        None | Some('B') => 1,
        Some(letter) => BINARY_UNITS
            .iter()
            .find(|(prefix, _)| *prefix == letter)
            .map(|(_, factor)| *factor)?,
    };
    let bytes = (amount * factor as f64).round();
    (bytes.is_finite() && bytes >= 0.0).then_some(bytes as u64)
}
