//! The clock of each performance state of the graphics cores, from the voltage tables that the power
//! manager publishes in the I/O registry.
//!
//! A table is one `voltage-states<n>` property: pairs of little endian `u32` values, frequency in Hz
//! then voltage in mV. The first entry of a table with an off state is zero. A table is used only
//! when its number of performance states equals the number the GPU state channel reports, and when
//! every table of that size agrees. Otherwise no clock is known and none is guessed.

#[cfg(target_os = "macos")]
use std::ffi::CString;

/// The lowest clock that counts as a graphics clock, in MHz.
pub(crate) const MIN_CLOCK_MHZ: u32 = 100;
/// The highest clock that counts as a graphics clock, in MHz.
pub(crate) const MAX_CLOCK_MHZ: u32 = 10_000;
const HZ_PER_MHZ: u32 = 1_000_000;
#[cfg(target_os = "macos")]
const TABLE_PREFIX: &str = "voltage-states";
/// The highest table index read. The power manager of current chips publishes about thirty.
#[cfg(target_os = "macos")]
const MAX_TABLE_INDEX: u32 = 63;
const ENTRY_BYTES: usize = 8;
#[cfg(target_os = "macos")]
const POWER_MANAGER: &std::ffi::CStr = c"IODeviceTree:/arm-io/pmgr";

/// A clock in MHz when it is a plausible graphics clock. Anything else is `None`.
pub(crate) fn plausible_mhz(value: f64) -> Option<u32> {
    (value.is_finite()
        && value.fract() == 0.0
        && value >= f64::from(MIN_CLOCK_MHZ)
        && value <= f64::from(MAX_CLOCK_MHZ))
    .then_some(value as u32)
}

/// Decodes one voltage table into clocks in MHz. `None` when the bytes are not a whole number of
/// pairs, a frequency is not a whole megahertz, a value is implausible or the clocks do not rise.
pub(crate) fn decode_table(bytes: &[u8]) -> Option<Vec<u32>> {
    if bytes.is_empty() || !bytes.len().is_multiple_of(ENTRY_BYTES) {
        return None;
    }
    let (pairs, _) = bytes.as_chunks::<ENTRY_BYTES>();
    let mut hertz: Vec<u32> = pairs
        .iter()
        .map(|pair| u32::from_le_bytes([pair[0], pair[1], pair[2], pair[3]]))
        .collect();
    if hertz.first() == Some(&0) {
        hertz.remove(0);
    }
    let mut clocks = Vec::with_capacity(hertz.len());
    for value in hertz {
        if value % HZ_PER_MHZ != 0 {
            return None;
        }
        clocks.push(plausible_mhz(f64::from(value / HZ_PER_MHZ))?);
    }
    if clocks.is_empty() || !clocks.windows(2).all(|pair| pair[0] < pair[1]) {
        return None;
    }
    Some(clocks)
}

/// The clocks of the `states` performance states, from the tables of the right size. Empty when no
/// table has that size, or when two tables of that size disagree.
pub(crate) fn registry_clocks(tables: &[Vec<u32>], states: usize) -> Vec<u32> {
    if states == 0 {
        return Vec::new();
    }
    let mut matching = tables.iter().filter(|table| table.len() == states);
    let Some(first) = matching.next() else {
        return Vec::new();
    };
    if matching.all(|table| table == first) {
        first.clone()
    } else {
        Vec::new()
    }
}

/// Every plausible voltage table of the power manager, decoded to MHz. Read once per process.
#[cfg(target_os = "macos")]
pub(crate) fn registry_tables() -> Vec<Vec<u32>> {
    use plist::Value;
    let Some(manager) = crate::iokit::entry_at(POWER_MANAGER) else {
        return Vec::new();
    };
    (0..=MAX_TABLE_INDEX)
        .filter_map(|index| {
            let key = CString::new(format!("{TABLE_PREFIX}{index}")).ok()?;
            match manager.property(&key)? {
                Value::Data(bytes) => decode_table(&bytes),
                _ => None,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests;
