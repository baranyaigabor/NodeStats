//! The CPU model of Linux machines whose kernel gives no brand string.
//!
//! x86 processors name themselves. ARM cores only carry an implementer and a part number, a
//! virtual machine may hide even those, and a single board computer names its board instead. The
//! sources are tried from the most specific to the least: the model name of `lscpu`, the part
//! numbers of ARM Ltd cores in `/proc/cpuinfo`, the firmware name `lscpu` reports as the BIOS model
//! and finally the device tree model of the board. The first source with a usable text wins, and
//! the section stays incomplete only when every source fails.

use crate::section_wire::bounded_text;
use serde_json::Value;

#[cfg(target_os = "linux")]
mod read;
#[cfg(target_os = "linux")]
pub(super) use read::read;

#[cfg(test)]
mod tests;

const MAX_MODEL_CHARS: usize = 128;
const MAX_CORE_NAMES: usize = 3;
const ARM_LTD_IMPLEMENTER: u32 = 0x41;
const NAME_SEPARATOR: &str = " + ";

const ARM_LTD_PARTS: &[(u32, &str)] = &[
    (0xc07, "Cortex-A7"),
    (0xc0d, "Cortex-A17"),
    (0xc0e, "Cortex-A17"),
    (0xc0f, "Cortex-A15"),
    (0xd01, "Cortex-A32"),
    (0xd03, "Cortex-A53"),
    (0xd04, "Cortex-A35"),
    (0xd05, "Cortex-A55"),
    (0xd07, "Cortex-A57"),
    (0xd08, "Cortex-A72"),
    (0xd09, "Cortex-A73"),
    (0xd0a, "Cortex-A75"),
    (0xd0b, "Cortex-A76"),
    (0xd0c, "Neoverse-N1"),
    (0xd0d, "Cortex-A77"),
    (0xd0e, "Cortex-A76AE"),
    (0xd40, "Neoverse-V1"),
    (0xd41, "Cortex-A78"),
    (0xd44, "Cortex-X1"),
    (0xd46, "Cortex-A510"),
    (0xd47, "Cortex-A710"),
    (0xd48, "Cortex-X2"),
    (0xd49, "Neoverse-N2"),
    (0xd4a, "Neoverse-E1"),
    (0xd4b, "Cortex-A78C"),
    (0xd4d, "Cortex-A715"),
    (0xd4e, "Cortex-X3"),
    (0xd4f, "Neoverse-V2"),
    (0xd80, "Cortex-A520"),
    (0xd81, "Cortex-A720"),
    (0xd82, "Cortex-X4"),
];

/// The raw texts the model can be derived from. A source that could not be read is `None`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Sources {
    pub lscpu_json: Option<String>,
    pub cpuinfo: Option<String>,
    pub device_tree_model: Option<String>,
}

/// The model of the first source that yields one.
pub(super) fn resolve(sources: &Sources) -> Option<String> {
    let lscpu = sources.lscpu_json.as_deref();
    lscpu
        .and_then(|json| lscpu_field(json, "Model name:").and_then(|names| join_names(&names)))
        .or_else(|| sources.cpuinfo.as_deref().and_then(arm_core_names))
        .or_else(|| {
            lscpu
                .and_then(|json| lscpu_field(json, "BIOS Model name:"))
                .and_then(|values| values.first().map(|value| firmware_name(value)))
                .filter(|name| !name.is_empty())
        })
        .or_else(|| sources.device_tree_model.as_deref().map(device_tree_name))
        .filter(|name| !name.is_empty())
}

/// Every usable value of one field of `lscpu --json`, in order and without duplicates.
///
/// A placeholder such as `-` counts as no value, which is how `lscpu` reports a model a virtual
/// machine does not expose.
fn lscpu_field(json: &str, field: &str) -> Option<Vec<String>> {
    let document: Value = serde_json::from_str(json).ok()?;
    let mut values: Vec<String> = Vec::new();
    for entry in document.get("lscpu")?.as_array()? {
        if entry.get("field").and_then(Value::as_str) != Some(field) {
            continue;
        }
        let data = entry.get("data").and_then(Value::as_str).map(tidy);
        match data {
            Some(data) if is_name(&data) && !values.contains(&data) => values.push(data),
            _ => {}
        }
    }
    (!values.is_empty()).then_some(values)
}

fn is_name(text: &str) -> bool {
    !text.is_empty() && text.chars().any(char::is_alphanumeric)
}

fn tidy(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn join_names(names: &[String]) -> Option<String> {
    let shown: Vec<&str> = names
        .iter()
        .take(MAX_CORE_NAMES)
        .map(String::as_str)
        .collect();
    let joined = bounded_text(&shown.join(NAME_SEPARATOR), MAX_MODEL_CHARS);
    (!joined.is_empty()).then_some(joined)
}

/// A firmware model such as `Apple silicon  CPU @ 0.0GHz` without the whitespace and without a
/// clock speed of zero, which only says that the firmware does not know it.
fn firmware_name(text: &str) -> String {
    let tidy = tidy(text);
    let name = match tidy.rsplit_once(" @ ") {
        Some((name, speed)) if is_zero_speed(speed) => name,
        _ => tidy.as_str(),
    };
    let name = match name {
        "CPU" => "",
        other => other.strip_suffix(" CPU").unwrap_or(other),
    };
    bounded_text(name.trim(), MAX_MODEL_CHARS)
}

fn is_zero_speed(text: &str) -> bool {
    let number = text.trim_end_matches(|c: char| c.is_ascii_alphabetic());
    number.parse::<f64>().is_ok_and(|value| value == 0.0)
}

/// The names of the ARM Ltd cores listed in `/proc/cpuinfo`, in order of first appearance.
fn arm_core_names(cpuinfo: &str) -> Option<String> {
    let mut names: Vec<String> = Vec::new();
    let mut implementer: Option<u32> = None;
    for line in cpuinfo.lines() {
        let Some((key, value)) = line.split_once(':') else {
            implementer = None;
            continue;
        };
        match key.trim() {
            "CPU implementer" => implementer = parse_hex(value),
            "CPU part" if implementer == Some(ARM_LTD_IMPLEMENTER) => {
                let name = parse_hex(value).and_then(arm_part_name);
                if let Some(name) = name.filter(|name| !names.iter().any(|known| known == name)) {
                    names.push(name.to_owned());
                }
            }
            _ => {}
        }
    }
    join_names(&names)
}

fn parse_hex(text: &str) -> Option<u32> {
    let digits = text.trim().trim_start_matches("0x");
    u32::from_str_radix(digits, 16).ok()
}

fn arm_part_name(part: u32) -> Option<&'static str> {
    ARM_LTD_PARTS
        .iter()
        .find(|(known, _)| *known == part)
        .map(|(_, name)| *name)
}

/// The board name of a device tree, which the kernel terminates with a NUL byte.
fn device_tree_name(text: &str) -> String {
    bounded_text(&tidy(&text.replace('\0', " ")), MAX_MODEL_CHARS)
}
