//! Reads one drive of a `smartctl --all --json` report into the `storage.smart.<id>.<field>` rows.
//!
//! Every row is written only when the report carries the value. A field that is missing is absent,
//! never zero. Nothing here starts a self-test: the self-test logs are only read.

use super::SCOPE;
use crate::metrics::Metric;
use serde_json::Value;

/// SATA attribute ids of the reallocated, pending, uncorrectable and CRC sector counters.
const REALLOCATED: u64 = 5;
const PENDING: u64 = 197;
const UNCORRECTABLE: u64 = 198;
const CRC_ERRORS: u64 = 199;
/// The Device Statistics entry that counts the endurance used by an SATA SSD.
const ENDURANCE_STATISTIC: &str = "Percentage Used Endurance Indicator";

/// The rows of one drive, or `None` when the report has no serial number or no usable telemetry.
pub(super) fn metrics(report: &Value) -> Option<Vec<Metric>> {
    let serial = report["serial_number"].as_str()?.trim();
    if serial.is_empty() {
        return None;
    }
    let model = report["model_name"]
        .as_str()
        .or_else(|| report["product"].as_str())
        .filter(|model| !model.trim().is_empty())
        .unwrap_or("Physical drive");
    let identity = ring::digest::digest(
        &ring::digest::SHA256,
        format!("{model}\0{serial}").as_bytes(),
    );
    let id: String = identity.as_ref()[..12]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let nvme = &report["nvme_smart_health_information_log"];
    let attributes = report["ata_smart_attributes"]["table"]
        .as_array()
        .map(Vec::as_slice);
    let readings = [
        (
            "health",
            "SMART passed",
            "bool",
            report["smart_status"]["passed"].as_bool().map(f64::from),
        ),
        (
            "temperature",
            "Temperature",
            "°C",
            report["temperature"]["current"]
                .as_f64()
                .or_else(|| nvme["temperature"].as_f64()),
        ),
        (
            "endurance",
            "Endurance used",
            "%",
            nvme["percentage_used"]
                .as_f64()
                .or_else(|| endurance_used(report)),
        ),
        (
            "spare",
            "Available spare",
            "%",
            nvme["available_spare"].as_f64(),
        ),
        (
            "media_errors",
            "Media errors",
            "count",
            nvme["media_errors"].as_f64(),
        ),
        (
            "lifetime_read",
            "Lifetime reads",
            "B",
            nvme["data_units_read"]
                .as_f64()
                .map(|units| units * 512_000.),
        ),
        (
            "lifetime_written",
            "Lifetime writes",
            "B",
            nvme["data_units_written"]
                .as_f64()
                .map(|units| units * 512_000.),
        ),
        (
            "power_on_hours",
            "Power-on hours",
            "h",
            nvme["power_on_hours"]
                .as_f64()
                .or_else(|| report["power_on_time"]["hours"].as_f64()),
        ),
        (
            "power_cycles",
            "Power cycles",
            "count",
            nvme["power_cycles"]
                .as_f64()
                .or_else(|| report["power_cycle_count"].as_f64()),
        ),
        (
            "unsafe_shutdowns",
            "Unsafe shutdowns",
            "count",
            nvme["unsafe_shutdowns"].as_f64(),
        ),
        // A bit field, not a count: bit meanings are named in the health check.
        (
            "critical_warning",
            "Critical warning flags",
            "",
            nvme["critical_warning"].as_f64(),
        ),
        (
            "error_log_entries",
            "Error log entries",
            "count",
            nvme["num_err_log_entries"].as_f64(),
        ),
        (
            "reallocated_sectors",
            "Reallocated sectors",
            "count",
            attribute(attributes, REALLOCATED),
        ),
        (
            "pending_sectors",
            "Pending sectors",
            "count",
            attribute(attributes, PENDING),
        ),
        (
            "uncorrectable_sectors",
            "Uncorrectable sectors",
            "count",
            attribute(attributes, UNCORRECTABLE),
        ),
        (
            "crc_errors",
            "CRC errors",
            "count",
            attribute(attributes, CRC_ERRORS),
        ),
        (
            "self_test",
            "Last self-test",
            "bool",
            last_self_test(report).map(f64::from),
        ),
    ];
    let rows = readings
        .into_iter()
        .filter_map(|(key, label, unit, value)| {
            let value = value
                .filter(|value| value.is_finite() && (key == "temperature" || *value >= 0.))?;
            Some(Metric::new(
                format!("storage.smart.{id}.{key}"),
                format!("{model} · {label}"),
                "storage",
                unit,
                value,
                SCOPE,
            ))
        })
        .collect::<Vec<_>>();
    (!rows.is_empty()).then_some(rows)
}

/// The share of the rated endurance used. NVMe reports it in its health log, which the caller reads
/// first. An SATA SSD reports smartctl's `endurance_used`, which smartctl fills from the Device
/// Statistics or from an attribute its drive database names as wear, or else the Device Statistics
/// entry itself. Attribute ids are not interpreted here: their meaning differs by vendor. A worn out
/// drive can report more than 100.
fn endurance_used(report: &Value) -> Option<f64> {
    report["endurance_used"]["current_percent"]
        .as_f64()
        .or_else(|| {
            report["ata_device_statistics"]["pages"]
                .as_array()?
                .iter()
                .flat_map(|page| page["table"].as_array().into_iter().flatten())
                .find(|entry| entry["name"].as_str() == Some(ENDURANCE_STATISTIC))
                .and_then(|entry| entry["value"].as_f64())
        })
}

/// The raw value of one SATA attribute.
///
/// Vendors pack extra data (temperatures, minimum and maximum values) into the upper bytes of
/// `raw.value`, so reading that value as a count can be wildly wrong. `raw.string` starts with the
/// count on these drives, so its leading number is read first. Only a number followed by the end,
/// a space or `(` counts, which rejects forms such as `1234h+5m`. Without a usable string, the raw
/// value is read only when it fits in 32 bits, so packed upper bytes are never taken as a count.
fn attribute(table: Option<&[Value]>, id: u64) -> Option<f64> {
    let raw = &table?
        .iter()
        .find(|entry| entry["id"].as_u64() == Some(id))?["raw"];
    leading_count(raw["string"].as_str()).or_else(|| {
        raw["value"]
            .as_u64()
            .filter(|value| *value <= u64::from(u32::MAX))
            .map(|value| value as f64)
    })
}

fn leading_count(text: Option<&str>) -> Option<f64> {
    let text = text?.trim_start();
    let digits = text.chars().take_while(char::is_ascii_digit).count();
    let terminated = text[digits..]
        .chars()
        .next()
        .is_none_or(|next| next == '(' || next.is_whitespace());
    if digits == 0 || !terminated {
        return None;
    }
    text[..digits].parse::<u64>().ok().map(|count| count as f64)
}

/// Whether the newest finished self-test passed, read from the ATA or NVMe self-test log. `None`
/// when no test has finished. A test that is running, or was aborted or interrupted, says nothing
/// about the drive and is skipped.
fn last_self_test(report: &Value) -> Option<bool> {
    if let Some(table) = report["ata_smart_self_test_log"]["standard"]["table"].as_array() {
        // ATA lists the newest test first.
        return table
            .iter()
            .find_map(|entry| ata_outcome(entry["status"]["value"].as_u64()?));
    }
    // The newest NVMe test has the most power-on hours, and the first entry wins a tie.
    let mut newest: Option<(u64, bool)> = None;
    for entry in report["nvme_self_test_log"]["table"].as_array()? {
        let Some(passed) = entry["self_test_result"]["value"]
            .as_u64()
            .and_then(nvme_outcome)
        else {
            continue;
        };
        let hours = entry["power_on_hours"].as_u64().unwrap_or(0);
        if newest.is_none_or(|(kept, _)| hours > kept) {
            newest = Some((hours, passed));
        }
    }
    newest.map(|(_, passed)| passed)
}

/// The outcome in an ATA self-test status byte. The high four bits hold the result, the low four the
/// share of the test that remains.
fn ata_outcome(status: u64) -> Option<bool> {
    match status >> 4 {
        0x0 => Some(true),
        0x3..=0x8 => Some(false),
        _ => None,
    }
}

/// The outcome in an NVMe self-test result: 0 passed, 5 to 7 failed. The others are aborted tests and
/// unused entries.
fn nvme_outcome(result: u64) -> Option<bool> {
    match result {
        0 => Some(true),
        5..=7 => Some(false),
        _ => None,
    }
}

#[cfg(test)]
mod tests;
