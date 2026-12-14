//! macOS graphics adapters from the `IOAccelerator` registry entries.
//!
//! Apple Silicon has one unified memory pool, so its usage is reported as shared memory. AMD
//! adapters of Intel Macs also report their own video memory. Utilization comes from the
//! performance statistics the driver publishes.

use super::model::{GpuAdapter, GpuVendor, Memory, Reading};
use crate::hardware::SourceState;
use plist::{Dictionary, Value};

#[cfg(target_os = "macos")]
use std::ffi::CStr;

/// The name of this source in the `sources` lists of the section.
pub(crate) const SOURCE: &str = "ioregistry";

#[cfg(target_os = "macos")]
const ACCELERATOR_CLASS: &CStr = c"IOAccelerator";
#[cfg(target_os = "macos")]
const KEYS: &[(&str, &CStr)] = &[
    ("PerformanceStatistics", c"PerformanceStatistics"),
    ("model", c"model"),
    ("gpu-core-count", c"gpu-core-count"),
    ("CFBundleIdentifier", c"CFBundleIdentifier"),
];
const MAX_ADAPTERS: usize = 8;
const MAX_TEXT_CHARS: usize = 64;
const MAX_PERCENT: f64 = 100.0;
const NO_ADAPTER: &str = "no graphics accelerator is registered";

/// Reads the graphics accelerators of this Mac.
#[cfg(target_os = "macos")]
pub(crate) fn read() -> Reading {
    let dictionaries = crate::macos::native_registry(ACCELERATOR_CLASS, KEYS)
        .unwrap_or_else(|| crate::macos::registry("IOAccelerator"));
    from_dictionaries(&dictionaries)
}

/// Maps registry entries to adapters. An empty list is a Mac without a graphics accelerator.
pub(crate) fn from_dictionaries(dictionaries: &[Dictionary]) -> Reading {
    let adapters: Vec<GpuAdapter> = dictionaries
        .iter()
        .take(MAX_ADAPTERS)
        .enumerate()
        .map(|(index, dictionary)| adapter(index, dictionary))
        .collect();
    if adapters.is_empty() {
        return Reading::nothing(SourceState::unsupported(NO_ADAPTER));
    }
    Reading {
        adapters,
        processes: Vec::new(),
        state: SourceState::ok(),
    }
}

fn adapter(index: usize, dictionary: &Dictionary) -> GpuAdapter {
    let model = text(dictionary, "model");
    let vendor = model.as_deref().map_or(GpuVendor::Other, vendor_of);
    let mut adapter = GpuAdapter::new(format!("macos:{index}"), vendor, SOURCE);
    adapter.name = model;
    adapter.driver = text(dictionary, "CFBundleIdentifier");
    adapter.core_count = number(dictionary, "gpu-core-count").map(|cores| cores as u32);
    if let Some(statistics) = dictionary
        .get("PerformanceStatistics")
        .and_then(Value::as_dictionary)
    {
        apply_statistics(&mut adapter, statistics);
    }
    adapter
}

fn apply_statistics(adapter: &mut GpuAdapter, statistics: &Dictionary) {
    adapter.utilization_percent = number(statistics, "Device Utilization %")
        .filter(|percent| (0.0..=MAX_PERCENT).contains(percent));
    let video_used = number(statistics, "vramUsedBytes").map(|bytes| bytes as u64);
    let video_free = number(statistics, "vramFreeBytes").map(|bytes| bytes as u64);
    let memory = Memory {
        dedicated_used_bytes: video_used,
        dedicated_total_bytes: video_used
            .zip(video_free)
            .map(|(used, free)| used.saturating_add(free)),
        shared_used_bytes: number(statistics, "In use system memory").map(|bytes| bytes as u64),
        shared_total_bytes: None,
    };
    adapter.memory = (!memory.is_empty()).then_some(memory);
}

fn vendor_of(model: &str) -> GpuVendor {
    let lower = model.to_ascii_lowercase();
    if lower.starts_with("apple") {
        GpuVendor::Apple
    } else if lower.starts_with("amd") || lower.contains("radeon") {
        GpuVendor::Amd
    } else if lower.starts_with("intel") {
        GpuVendor::Intel
    } else if lower.contains("nvidia") || lower.contains("geforce") {
        GpuVendor::Nvidia
    } else {
        GpuVendor::Other
    }
}

fn text(dictionary: &Dictionary, key: &str) -> Option<String> {
    let text = dictionary.get(key)?.as_string()?.trim();
    (!text.is_empty()).then(|| text.chars().take(MAX_TEXT_CHARS).collect())
}

fn number(dictionary: &Dictionary, key: &str) -> Option<f64> {
    let value = dictionary.get(key)?;
    value
        .as_real()
        .or_else(|| value.as_signed_integer().map(|integer| integer as f64))
        .or_else(|| value.as_unsigned_integer().map(|integer| integer as f64))
        .filter(|number| number.is_finite() && *number >= 0.0)
}

#[cfg(test)]
mod tests;
