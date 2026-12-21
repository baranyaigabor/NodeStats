//! The drive checks: SMART status and SSD wear.
//!
//! Both read the SMART rows (`storage.smart.<drive>.<field>`) that `smart.rs` already collects, so
//! the report adds verdict rules and no second `smartctl` run.

use super::{
    feed::{SMART_ENABLED_KEY, SMART_PREFIX, SMART_STATUS_KEY, Snapshot},
    model::{Check, CheckId, Item, Verdict},
    thresholds,
};
use crate::metrics::Metric;
use std::collections::BTreeMap;

const LABEL_SEPARATOR: &str = " · ";
const NO_SAMPLE: &str = "No sample has been published yet.";
const SMART_OFF: &str = "SMART collection is off for this agent. Turn it on in the agent settings.";
const NO_ASSESSMENT: &str = "No drive reported a SMART assessment.";
const NO_WEAR: &str =
    "No drive reports the share of its rated endurance used. Only NVMe drives expose it.";

#[derive(Default)]
struct Drive {
    name: String,
    passed: Option<bool>,
    media_errors: Option<f64>,
    endurance_used: Option<f64>,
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

/// The SMART status check of every drive that reported an assessment.
pub(crate) fn smart_check(snapshot: Option<&Snapshot>) -> Check {
    let Some(snapshot) = snapshot else {
        return Check::unavailable(CheckId::Smart, NO_SAMPLE);
    };
    let items: Vec<Item> = drives(&snapshot.smart)
        .into_iter()
        .filter_map(|drive| {
            let passed = drive.passed?;
            let verdict = thresholds::smart(passed, drive.media_errors);
            let item = Item::new(&drive.name, verdict);
            Some(match (passed, drive.media_errors) {
                (false, _) => item.because("The drive failed its SMART self-assessment."),
                (true, Some(errors)) if errors > 0.0 => item
                    .because("The drive logged media errors.")
                    .measured(errors, "errors"),
                _ => item.because("The drive passed its SMART self-assessment."),
            })
        })
        .collect();
    if items.is_empty() {
        return Check::unavailable(CheckId::Smart, missing_reason(snapshot));
    }
    let verdict = worst(&items);
    let reason = match verdict {
        Verdict::Critical => "A drive failed its SMART self-assessment.".to_owned(),
        Verdict::Warning => "A drive logged media errors.".to_owned(),
        Verdict::Ok | Verdict::Unavailable | Verdict::Unsupported => {
            format!("{} drive(s) passed the SMART self-assessment.", items.len())
        }
    };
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
