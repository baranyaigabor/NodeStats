//! The fan check: every fan that reports a speed, and a stopped fan on a hot machine.

use super::{
    feed::{FAN_PREFIX, Snapshot},
    model::{Check, CheckId, Item, Verdict},
    thresholds,
};
use crate::metrics::Metric;

const COUNT_KEY: &str = "fan.count";
const NO_SAMPLE: &str = "No fan reading has been published yet.";
const NOT_REPORTED: &str = "The platform did not report whether this machine has fans.";
const SPEED_SUFFIXES: [&str; 2] = [" target speed", " speed"];

/// Judges the fans of a published sample.
pub(crate) fn check(snapshot: Option<&Snapshot>) -> Check {
    let Some(snapshot) = snapshot else {
        return Check::unavailable(CheckId::Fans, NO_SAMPLE);
    };
    let Some(count) = snapshot.fans.iter().find(|row| row.key == COUNT_KEY) else {
        return Check::unavailable(CheckId::Fans, NO_SAMPLE);
    };
    match count.value {
        None => Check::unavailable(CheckId::Fans, count.reason.unwrap_or(NOT_REPORTED)),
        Some(0.0) => {
            Check::new(CheckId::Fans, Verdict::Ok, "This machine has no fan.").measured(0.0, "fans")
        }
        Some(_) => judge(snapshot),
    }
}

fn judge(snapshot: &Snapshot) -> Check {
    let items: Vec<(f64, Item)> = snapshot
        .fans
        .iter()
        .filter(|row| is_speed(row))
        .filter_map(|row| {
            let rpm = row.value?;
            let verdict = thresholds::fan(rpm, snapshot.hottest_celsius);
            let reason = if verdict == Verdict::Ok {
                format!("{rpm:.0} rpm.")
            } else {
                format!(
                    "The fan is stopped while the machine is at {:.0} °C.",
                    snapshot.hottest_celsius.unwrap_or_default()
                )
            };
            Some((
                rpm,
                Item::new(name(row), verdict)
                    .because(reason)
                    .measured(rpm, "RPM"),
            ))
        })
        .collect();
    if items.is_empty() {
        return Check::unavailable(CheckId::Fans, "The fans report no speed.");
    }
    let fastest = items.iter().map(|(rpm, _)| *rpm).fold(0.0_f64, f64::max);
    let items: Vec<Item> = items.into_iter().map(|(_, item)| item).collect();
    let verdict = items
        .iter()
        .map(Item::verdict)
        .fold(Verdict::Ok, Verdict::worst);
    let reason = match verdict {
        Verdict::Ok => format!(
            "{} fan(s) running, the fastest at {fastest:.0} rpm.",
            items.len()
        ),
        _ => "A fan is stopped while the machine is hot.".to_owned(),
    };
    Check::new(CheckId::Fans, verdict, reason)
        .measured(fastest, "RPM")
        .with_items(items)
}

fn is_speed(row: &Metric) -> bool {
    row.key
        .strip_prefix(FAN_PREFIX)
        .is_some_and(|rest| rest.ends_with(".rpm"))
}

fn name(row: &Metric) -> String {
    SPEED_SUFFIXES
        .iter()
        .find_map(|suffix| row.label.strip_suffix(suffix))
        .unwrap_or(&row.label)
        .to_owned()
}

#[cfg(test)]
mod tests;
