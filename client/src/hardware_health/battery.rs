//! The battery check: capacity against the design capacity, with the cycle count as context.

use super::{
    model::{Check, CheckId, Item, Verdict},
    thresholds,
};
use crate::hardware::power_devices::{
    model::{BatteryReading, DeviceKind, PowerDevice},
    read_batteries,
};

const NO_BATTERY: &str = "This machine has no battery.";
const NO_CAPACITY: &str = "The battery does not report its design and full charge capacity.";

/// Reads the batteries of this machine and judges them.
pub(crate) fn check() -> Check {
    check_reading(&read_batteries())
}

/// Judges the batteries of `reading`.
pub(crate) fn check_reading(reading: &BatteryReading) -> Check {
    let batteries: Vec<&PowerDevice> = reading
        .devices
        .iter()
        .filter(|device| device.kind == DeviceKind::Battery)
        .collect();
    if batteries.is_empty() {
        let reason = reading.state.reason.as_deref().unwrap_or(NO_BATTERY);
        return Check::unavailable(CheckId::Battery, reason);
    }
    let items: Vec<Item> = batteries.into_iter().map(item).collect();
    let judged: Vec<&Item> = items
        .iter()
        .filter(|item| item.verdict() != Verdict::Unavailable)
        .collect();
    if judged.is_empty() {
        return Check::unavailable(CheckId::Battery, NO_CAPACITY).with_items(items);
    }
    let verdict = judged
        .iter()
        .map(|item| item.verdict())
        .fold(Verdict::Ok, Verdict::worst);
    let lowest = judged
        .iter()
        .filter_map(|item| item.value())
        .fold(f64::INFINITY, f64::min);
    let qualifier = if verdict == Verdict::Critical {
        "only "
    } else {
        ""
    };
    let reason = format!("The battery holds {qualifier}{lowest:.0}% of its design capacity.");
    Check::new(CheckId::Battery, verdict, reason)
        .measured(lowest, "%")
        .with_items(items)
}

fn item(device: &PowerDevice) -> Item {
    let name = device.name.as_deref().unwrap_or(device.id.as_str());
    let Some(health) = device.health_percent else {
        return Item::new(name, Verdict::Unavailable).because(NO_CAPACITY);
    };
    let cycles = device
        .cycle_count
        .map(|cycles| format!(" after {cycles} cycles"))
        .unwrap_or_default();
    Item::new(name, thresholds::battery(health))
        .because(format!("{health:.0}% of the design capacity{cycles}."))
        .measured(health, "%")
}

#[cfg(test)]
mod tests;
