//! Decoding of the System Management Controller fan keys.
//!
//! The reader works on any [`KeySource`], so tests feed it dumps of key values and the native
//! IOKit client of `native.rs` feeds it a real Mac.

use super::{Fan, Fans, MAX_FANS};

/// The key that holds the number of fans.
const FAN_COUNT_KEY: [u8; 4] = *b"FNum";
const NO_COUNT: &str = "The SMC does not report a fan count.";

/// The raw answer of the SMC for one key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct KeyValue {
    pub(super) data_type: [u8; 4],
    pub(super) bytes: Vec<u8>,
}

/// Something that can read SMC keys.
pub(super) trait KeySource {
    /// The value of `key`, or `None` when the key does not exist or cannot be read.
    fn read(&mut self, key: [u8; 4]) -> Option<KeyValue>;
}

/// Decodes the numeric types the fan keys use: `flt ` (little endian float), `ui8 `, `ui16`,
/// `ui32` (big endian integers) and `fpe2` (unsigned fixed point with two fraction bits, used by
/// Intel Macs).
pub(super) fn decode(value: &KeyValue) -> Option<f64> {
    let bytes = value.bytes.as_slice();
    match (&value.data_type, bytes.len()) {
        (b"flt ", 4) => {
            let raw: [u8; 4] = bytes.try_into().ok()?;
            Some(f64::from(f32::from_le_bytes(raw)))
        }
        (b"ui8 ", 1) => Some(f64::from(bytes[0])),
        (b"ui16", 2) => Some(f64::from(u16::from_be_bytes([bytes[0], bytes[1]]))),
        (b"ui32", 4) => {
            let raw: [u8; 4] = bytes.try_into().ok()?;
            Some(f64::from(u32::from_be_bytes(raw)))
        }
        (b"fpe2", 2) => Some(f64::from(u16::from_be_bytes([bytes[0], bytes[1]])) / 4.0),
        _ => None,
    }
}

fn fan_key(index: usize, suffix: &str) -> Option<[u8; 4]> {
    let digit = u8::try_from(index).ok().filter(|digit| *digit < 10)?;
    let text = format!("F{digit}{suffix}");
    text.as_bytes().try_into().ok()
}

fn number(source: &mut impl KeySource, index: usize, suffix: &str) -> Option<f64> {
    let key = fan_key(index, suffix)?;
    decode(&source.read(key)?)
}

/// Cached static SMC fan metadata (`FNum`, `F{n}Mn`, `F{n}Mx`) so fast ticks only query `F{n}Ac`.
#[derive(Clone, Debug, Default)]
pub(super) struct FanMetadata {
    pub(super) count: Option<usize>,
    pub(super) limits: Vec<(Option<f64>, Option<f64>)>,
}

/// Reads every fan the SMC reports, using and populating `cache` for static keys.
pub(super) fn read_fans_cached(source: &mut impl KeySource, cache: &mut FanMetadata) -> Fans {
    let count = match cache.count {
        Some(count) => count,
        None => {
            let count = source
                .read(FAN_COUNT_KEY)
                .and_then(|value| decode(&value))
                .filter(|count| *count >= 0.0 && count.fract() == 0.0);
            let Some(count) = count else {
                return Fans::Unavailable(NO_COUNT);
            };
            let count = (count as usize).min(MAX_FANS.min(10));
            let limits = (0..count)
                .map(|index| (number(source, index, "Mn"), number(source, index, "Mx")))
                .collect();
            cache.count = Some(count);
            cache.limits = limits;
            count
        }
    };
    if count == 0 {
        return Fans::NoFan;
    }
    let fans: Vec<Fan> = (0..count)
        .filter_map(|index| {
            let rpm = number(source, index, "Ac")?;
            let (min, max) = cache.limits.get(index).copied().unwrap_or((None, None));
            Fan {
                min,
                max,
                ..Fan::new(index, rpm)
            }
            .sanitized()
        })
        .collect();
    if fans.is_empty() {
        Fans::Unavailable("The SMC lists fans but reports no speed for them.")
    } else {
        Fans::Present(fans)
    }
}

/// Reads every fan the SMC reports.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub(super) fn read_fans(source: &mut impl KeySource) -> Fans {
    let mut cache = FanMetadata::default();
    read_fans_cached(source, &mut cache)
}
