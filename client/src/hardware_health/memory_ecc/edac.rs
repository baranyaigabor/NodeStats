//! Reads the EDAC counters of a directory tree and judges them. The reader takes the root as an
//! argument, so tests run it on a fixture tree.

use crate::hardware_health::{
    counters::CounterHistory,
    model::{Check, CheckId, Item},
    thresholds,
};
use std::{
    fs, io,
    path::Path,
    time::{Duration, Instant},
};

/// The most memory controllers one reading covers.
const MAX_CONTROLLERS: usize = 32;
const NOT_REGISTERED: &str = "No EDAC memory controller is registered. The machine has no ECC memory or the driver is not loaded.";
const NOT_READABLE: &str = "The EDAC counters are not readable by this account.";

/// The error counts of all memory controllers, summed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Counts {
    pub(super) corrected: u64,
    pub(super) uncorrected: u64,
    pub(super) controllers: usize,
}

/// Why the counters could not be read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Unreadable {
    NotRegistered,
    Denied,
}

fn count(path: &Path) -> Result<u64, io::Error> {
    fs::read_to_string(path)?
        .trim()
        .parse()
        .map_err(|_| io::Error::from(io::ErrorKind::InvalidData))
}

/// Sums the counters of every `mc*` controller below `root`.
pub(super) fn read(root: &Path) -> Result<Counts, Unreadable> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            return Err(Unreadable::Denied);
        }
        Err(_) => return Err(Unreadable::NotRegistered),
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.starts_with("mc") && name[2..].bytes().all(|b| b.is_ascii_digit()))
        .collect();
    names.sort();
    names.truncate(MAX_CONTROLLERS);
    let mut counts = Counts::default();
    let mut denied = false;
    for name in &names {
        let controller = root.join(name);
        let corrected = count(&controller.join("ce_count"));
        let uncorrected = count(&controller.join("ue_count"));
        match (corrected, uncorrected) {
            (Ok(corrected), Ok(uncorrected)) => {
                counts.corrected = counts.corrected.saturating_add(corrected);
                counts.uncorrected = counts.uncorrected.saturating_add(uncorrected);
                counts.controllers += 1;
            }
            (Err(error), _) | (_, Err(error))
                if error.kind() == io::ErrorKind::PermissionDenied =>
            {
                denied = true;
            }
            _ => {}
        }
    }
    match (counts.controllers, denied) {
        (0, true) => Err(Unreadable::Denied),
        (0, false) => Err(Unreadable::NotRegistered),
        _ => Ok(counts),
    }
}

/// Judges the counters below `root`. `history` remembers the corrected count between calls.
pub(super) fn check(root: &Path, history: &mut CounterHistory, now: Instant) -> Check {
    match read(root) {
        Ok(counts) => judge(counts, history, now),
        Err(Unreadable::NotRegistered) => Check::unavailable(CheckId::MemoryEcc, NOT_REGISTERED),
        Err(Unreadable::Denied) => Check::unavailable(CheckId::MemoryEcc, NOT_READABLE),
    }
}

fn judge(counts: Counts, history: &mut CounterHistory, now: Instant) -> Check {
    let rise = history.record(now, counts.corrected);
    let verdict = thresholds::ecc(counts.uncorrected, rise.rising());
    let reason = if counts.uncorrected > 0 {
        format!(
            "{} uncorrected memory error(s) since boot. Data may have been corrupted.",
            counts.uncorrected
        )
    } else if rise.rising() {
        format!(
            "{} corrected memory error(s) in the last {} h. The count is rising.",
            rise.delta,
            hours(rise.covered)
        )
    } else if counts.corrected > 0 {
        format!(
            "{} corrected memory error(s) since boot, none rising in the last {} h.",
            counts.corrected,
            hours(rise.covered)
        )
    } else {
        "No memory errors since boot.".to_owned()
    };
    let controllers = Item::new(
        format!("{} memory controller(s)", counts.controllers),
        verdict,
    )
    .because(format!(
        "{} corrected, {} uncorrected.",
        counts.corrected, counts.uncorrected
    ));
    let decisive = if counts.uncorrected > 0 {
        counts.uncorrected
    } else {
        counts.corrected
    };
    Check::new(CheckId::MemoryEcc, verdict, reason)
        .measured(decisive as f64, "errors")
        .with_items(vec![controllers])
}

fn hours(covered: Duration) -> u64 {
    covered.as_secs().div_ceil(3600).max(1)
}

#[cfg(test)]
mod tests;
