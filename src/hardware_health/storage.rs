//! The drive checks: SMART status and SSD wear.
//!
//! Both read the SMART rows (`storage.smart.<drive>.<field>`) that `smart.rs` already collects, so
//! the report adds verdict rules and no second `smartctl` run.

use super::{
    feed::{SMART_ENABLED_KEY, SMART_PREFIX, SMART_STATUS_KEY, Snapshot},
    model::{Check, CheckId, Item, Verdict},
    thresholds::{self, SmartFindings},
};
use crate::metrics::Metric;
use std::collections::BTreeMap;

const LABEL_SEPARATOR: &str = " · ";
const NO_SAMPLE: &str = "No sample has been published yet.";
const SMART_OFF: &str = "SMART collection is off for this agent. Turn it on in the agent settings.";
const NO_ASSESSMENT: &str = "No drive reported a SMART assessment.";
const NO_WEAR: &str = "No drive reports the share of its rated endurance used.";
const FAILED_ASSESSMENT: &str = "The drive failed its SMART self-assessment.";
/// The check's sentence for a failed drive. It predates the item sentence and the golden files pin it.
const FAILED_HEADLINE: &str = "A drive failed its SMART self-assessment.";
const PASSED_ASSESSMENT: &str = "The drive passed its SMART self-assessment.";
const MEDIA_ERRORS: &str = "The drive logged media errors.";
/// The NVMe critical warning bits, from bit 0 up. A set bit past these is named by its number.
const CRITICAL_WARNING_BITS: [&str; 6] = [
    "available spare is below its threshold",
    "temperature is outside its threshold",
    "NVM subsystem reliability is degraded",
    "media is read-only",
    "volatile memory backup failed",
    "persistent memory region is unreliable",
];

#[derive(Default)]
struct Drive {
    name: String,
    passed: Option<bool>,
    media_errors: Option<f64>,
    endurance_used: Option<f64>,
    critical_warning: Option<f64>,
    reallocated: Option<f64>,
    pending: Option<f64>,
    uncorrectable: Option<f64>,
    last_self_test_passed: Option<bool>,
}

fn drives(rows: &[Metric]) -> Vec<Drive> {
    let mut by_id: BTreeMap<&str, Drive> = BTreeMap::new();
    for row in rows {
        let Some(rest) = row.key.strip_prefix(SMART_PREFIX) else {
            continue;
        };
        let Some((id, field)) = rest.split_once('.') else {
            continue;
        };
        let Some(value) = row.value else {
            continue;
        };
        let drive = by_id.entry(id).or_default();
        if drive.name.is_empty() {
            drive.name = row
                .label
                .split(LABEL_SEPARATOR)
                .next()
                .unwrap_or("Drive")
                .to_owned();
        }
        match field {
            "health" => drive.passed = Some(value >= 1.0),
            "media_errors" => drive.media_errors = Some(value),
            "endurance" => drive.endurance_used = Some(value),
            "critical_warning" => drive.critical_warning = Some(value),
            "reallocated_sectors" => drive.reallocated = Some(value),
            "pending_sectors" => drive.pending = Some(value),
            "uncorrectable_sectors" => drive.uncorrectable = Some(value),
            "self_test" => drive.last_self_test_passed = Some(value >= 1.0),
            _ => {}
        }
    }
    by_id.into_values().collect()
}

fn missing_reason(snapshot: &Snapshot) -> String {
    let enabled = snapshot
        .smart
        .iter()
        .any(|row| row.key == SMART_ENABLED_KEY);
    if !enabled {
        return SMART_OFF.to_owned();
    }
    snapshot
        .smart
        .iter()
        .find(|row| row.key == SMART_STATUS_KEY)
        .and_then(|row| row.reason)
        .unwrap_or(NO_ASSESSMENT)
        .to_owned()
}

fn worst(items: &[Item]) -> Verdict {
    items
        .iter()
        .map(Item::verdict)
        .fold(Verdict::Ok, Verdict::worst)
}

/// The verdict of one drive, its item and the sentence the check reports when this drive decides it.
struct Judgement {
    verdict: Verdict,
    item: Item,
    headline: String,
}

/// The names of the critical warning bits that are set, joined into one phrase.
fn critical_warning_causes(bits: f64) -> String {
    let bits = bits as u64;
    (0..8_u32)
        .filter(|&bit| bits & (1_u64 << bit) != 0)
        .map(|bit| {
            CRITICAL_WARNING_BITS
                .get(bit as usize)
                .map_or_else(|| format!("bit {bit} is set"), |cause| (*cause).to_owned())
        })
        .collect::<Vec<_>>()
        .join("; ")
}

fn judge(drive: &Drive, passed: bool) -> Judgement {
    let sectors_at_risk = [drive.reallocated, drive.pending, drive.uncorrectable]
        .into_iter()
        .flatten()
        .reduce(|sum, count| sum + count);
    let verdict = thresholds::smart(SmartFindings {
        passed,
        media_errors: drive.media_errors,
        critical_warning: drive.critical_warning,
        sectors_at_risk,
        last_self_test_passed: drive.last_self_test_passed,
    });
    // Each cause has the sentence of the item and the sentence of the check. The most severe comes
    // first. A failed drive keeps its media errors out of the item, as before.
    let mut causes: Vec<(String, String)> = Vec::new();
    if !passed {
        causes.push((FAILED_ASSESSMENT.to_owned(), FAILED_HEADLINE.to_owned()));
    }
    if let Some(bits) = drive.critical_warning.filter(|bits| *bits > 0.0) {
        let named = critical_warning_causes(bits);
        causes.push((
            format!("Critical warning: {named}."),
            format!("{} reports a critical warning: {named}.", drive.name),
        ));
    }
    if passed && drive.media_errors.is_some_and(|errors| errors > 0.0) {
        causes.push((MEDIA_ERRORS.to_owned(), MEDIA_ERRORS.to_owned()));
    }
    for (count, kind) in [
        (drive.reallocated, "reallocated"),
        (drive.pending, "pending"),
        (drive.uncorrectable, "uncorrectable"),
    ] {
        if let Some(count) = count.filter(|count| *count > 0.0) {
            let note = format!("{count:.0} {kind} sector(s).");
            causes.push((note.clone(), format!("{} has {note}", drive.name)));
        }
    }
    if drive.last_self_test_passed == Some(false) {
        causes.push((
            "The last self-test failed.".to_owned(),
            format!("{}'s last self-test failed.", drive.name),
        ));
    }
    let headline = causes
        .first()
        .map(|(_, sentence)| sentence.clone())
        .unwrap_or_default();
    let reason = if causes.is_empty() {
        PASSED_ASSESSMENT.to_owned()
    } else {
        causes
            .iter()
            .map(|(note, _)| note.as_str())
            .collect::<Vec<_>>()
            .join(" ")
    };
    let mut item = Item::new(&drive.name, verdict).because(reason);
    if let Some(errors) = drive.media_errors.filter(|errors| passed && *errors > 0.0) {
        item = item.measured(errors, "errors");
    }
    Judgement {
        verdict,
        item,
        headline,
    }
}

/// The SMART status check of every drive that reported an assessment.
pub(crate) fn smart_check(snapshot: Option<&Snapshot>) -> Check {
    let Some(snapshot) = snapshot else {
        return Check::unavailable(CheckId::Smart, NO_SAMPLE);
    };
    let judgements: Vec<Judgement> = drives(&snapshot.smart)
        .into_iter()
        .filter_map(|drive| {
            let passed = drive.passed?;
            Some(judge(&drive, passed))
        })
        .collect();
    if judgements.is_empty() {
        return Check::unavailable(CheckId::Smart, missing_reason(snapshot));
    }
    let verdict = judgements
        .iter()
        .map(|judgement| judgement.verdict)
        .fold(Verdict::Ok, Verdict::worst);
    let reason = match verdict {
        Verdict::Critical | Verdict::Warning => judgements
            .iter()
            .find(|judgement| judgement.verdict == verdict)
            .map(|judgement| judgement.headline.clone())
            .unwrap_or_default(),
        Verdict::Ok | Verdict::Unavailable | Verdict::Unsupported => {
            format!(
                "{} drive(s) passed the SMART self-assessment.",
                judgements.len()
            )
        }
    };
    let items = judgements
        .into_iter()
        .map(|judgement| judgement.item)
        .collect();
    Check::new(CheckId::Smart, verdict, reason).with_items(items)
}

/// The SSD wear check of every drive that reported its used endurance.
pub(crate) fn wear_check(snapshot: Option<&Snapshot>) -> Check {
    let Some(snapshot) = snapshot else {
        return Check::unavailable(CheckId::SsdWear, NO_SAMPLE);
    };
    let items: Vec<Item> = drives(&snapshot.smart)
        .into_iter()
        .filter_map(|drive| {
            let used = drive.endurance_used?;
            let verdict = thresholds::ssd_wear(used);
            Some(
                Item::new(&drive.name, verdict)
                    .because(format!("{used:.0}% of the rated endurance is used."))
                    .measured(used, "%"),
            )
        })
        .collect();
    if items.is_empty() {
        let reason = if snapshot
            .smart
            .iter()
            .any(|row| row.key == SMART_ENABLED_KEY)
        {
            NO_WEAR.to_owned()
        } else {
            SMART_OFF.to_owned()
        };
        return Check::unavailable(CheckId::SsdWear, reason);
    }
    let most_worn = items
        .iter()
        .filter_map(|item| item.value())
        .fold(0.0_f64, f64::max);
    let verdict = worst(&items);
    let reason = format!("The most worn drive used {most_worn:.0}% of its rated endurance.");
    Check::new(CheckId::SsdWear, verdict, reason)
        .measured(most_worn, "%")
        .with_items(items)
}

#[cfg(test)]
mod tests;
