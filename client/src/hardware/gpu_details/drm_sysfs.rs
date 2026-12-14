//! Linux graphics adapters from the DRM class and the attributes of their PCI devices.
//!
//! The reader walks a class directory, so tests run it on fixture trees. AMD exposes memory,
//! utilization, power, fan and clocks, Intel and NVIDIA expose less, and every PCI device exposes
//! its link. An attribute the account may not read is named in the reason of the adapter, and
//! nothing is guessed for it.

use super::{
    model::{Clocks, GpuAdapter, GpuVendor, Memory, Pcie, Reading},
    pci,
};
use crate::hardware::{SourceState, SourceStatus, attributes::Attributes, round};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// The class directory the kernel exposes.
#[cfg(target_os = "linux")]
pub(crate) const DRM_ROOT: &str = "/sys/class/drm";
/// The name of this source in the `sources` lists of the section.
pub(crate) const SOURCE: &str = "sysfs";

const CARD_PREFIX: &str = "card";
const MAX_CARDS: usize = 16;
const MAX_TEXT_CHARS: usize = 64;
const MAX_PERCENT: f64 = 100.0;
const MIN_TEMPERATURE_C: f64 = -50.0;
const MAX_TEMPERATURE_C: f64 = 250.0;
const MILLI: f64 = 1e-3;
const MICRO: f64 = 1e-6;
const MEGA: f64 = 1e-6;
const DEFAULT_PWM_MAX: f64 = 255.0;
const LINK_SPEEDS: [(f64, u8); 6] = [
    (2.5, 1),
    (5.0, 2),
    (8.0, 3),
    (16.0, 4),
    (32.0, 5),
    (64.0, 6),
];
const LINK_SPEED_TOLERANCE: f64 = 0.01;
const PARTIAL_ACCESS: &str = "this account may not read";
const NO_ADAPTER: &str = "this kernel exposes no graphics adapter";

/// Reads every `cardN` adapter under `root`.
pub(crate) fn read(root: &Path) -> Reading {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            return Reading::nothing(SourceState::denied("the DRM class is not readable"));
        }
        Err(_) => return Reading::nothing(SourceState::unsupported(NO_ADAPTER)),
    };
    let mut cards: Vec<(u32, String)> = entries
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter_map(|name| card_number(&name).map(|number| (number, name)))
        .collect();
    cards.sort_unstable();
    cards.truncate(MAX_CARDS);
    let adapters: Vec<GpuAdapter> = cards
        .iter()
        .filter_map(|(number, name)| adapter(*number, &root.join(name)))
        .collect();
    let state = if adapters.is_empty() {
        SourceState::unsupported(NO_ADAPTER)
    } else if adapters
        .iter()
        .all(|adapter| adapter.status == SourceStatus::Denied)
    {
        SourceState::denied("the graphics attributes are not readable by this account")
    } else {
        SourceState::ok()
    };
    Reading {
        adapters,
        processes: Vec::new(),
        state,
    }
}

fn card_number(name: &str) -> Option<u32> {
    let digits = name.strip_prefix(CARD_PREFIX)?;
    (!digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| digits.parse().ok())
        .flatten()
}

fn adapter(number: u32, card_dir: &Path) -> Option<GpuAdapter> {
    let mut device = Attributes::new(card_dir.join("device"));
    if !device.dir().is_dir() {
        return None;
    }
    let uevent = uevent(&mut device);
    let pci_address = uevent
        .slot
        .as_deref()
        .and_then(pci::normalize)
        .or_else(|| canonical_slot(device.dir()));
    let pci_vendor = pci_identifier(&mut device, "vendor");
    let vendor_device = pci_vendor.zip(pci_identifier(&mut device, "device"));
    let vendor = pci_vendor.map_or(GpuVendor::Other, GpuVendor::from_pci_vendor);
    let id = pci_address.as_ref().map_or_else(
        || format!("drm:card{number}"),
        |address| format!("pci:{address}"),
    );
    let mut adapter = GpuAdapter::new(id, vendor, SOURCE);
    adapter.pci_address = pci_address;
    adapter.driver = uevent.driver;
    adapter.vendor_device = vendor_device;
    adapter.memory = memory(&mut device);
    adapter.utilization_percent = percent(&mut device, "gpu_busy_percent");
    adapter.memory_controller_percent = percent(&mut device, "mem_busy_percent");
    adapter.pcie = pcie(&mut device);
    let mut hwmon = first_hwmon(device.dir()).map(Attributes::new);
    if let Some(hwmon) = hwmon.as_mut() {
        apply_hwmon(&mut adapter, hwmon);
    }
    let mut card = Attributes::new(card_dir);
    adapter.clocks = merge_clocks(adapter.clocks, intel_clocks(&mut card));
    let mut refused = [device.refused(), card.refused()].concat();
    refused.extend_from_slice(hwmon.as_ref().map_or(&[], Attributes::refused));
    mark_partial_access(&mut adapter, &refused);
    Some(adapter)
}

#[derive(Default)]
struct Uevent {
    driver: Option<String>,
    slot: Option<String>,
}

fn uevent(device: &mut Attributes) -> Uevent {
    let mut parsed = Uevent::default();
    for line in device.text("uevent").unwrap_or_default().lines() {
        match line.split_once('=') {
            Some(("DRIVER", value)) => parsed.driver = bounded(value),
            Some(("PCI_SLOT_NAME", value)) => parsed.slot = bounded(value),
            _ => {}
        }
    }
    parsed
}

fn canonical_slot(device_dir: &Path) -> Option<String> {
    let target = fs::canonicalize(device_dir).ok()?;
    pci::normalize(target.file_name()?.to_str()?)
}

fn pci_identifier(device: &mut Attributes, attribute: &str) -> Option<u16> {
    let text = device.text(attribute)?;
    u16::from_str_radix(text.trim_start_matches("0x"), 16).ok()
}

fn memory(device: &mut Attributes) -> Option<Memory> {
    let memory = Memory {
        dedicated_total_bytes: device.unsigned("mem_info_vram_total"),
        dedicated_used_bytes: device.unsigned("mem_info_vram_used"),
        shared_total_bytes: device.unsigned("mem_info_gtt_total"),
        shared_used_bytes: device.unsigned("mem_info_gtt_used"),
    };
    (!memory.is_empty()).then_some(memory)
}

fn percent(device: &mut Attributes, name: &str) -> Option<f64> {
    device
        .number(name)
        .filter(|value| (0.0..=MAX_PERCENT).contains(value))
}

fn pcie(device: &mut Attributes) -> Option<Pcie> {
    let pcie = Pcie {
        generation: device
            .text("current_link_speed")
            .and_then(|text| generation(&text)),
        width: link_width(device, "current_link_width"),
        max_generation: device
            .text("max_link_speed")
            .and_then(|text| generation(&text)),
        max_width: link_width(device, "max_link_width"),
    };
    (!pcie.is_empty()).then_some(pcie)
}

/// The PCIe generation of a link speed such as `16.0 GT/s PCIe`.
pub(crate) fn generation(speed: &str) -> Option<u8> {
    let gigatransfers: f64 = speed.split_whitespace().next()?.parse().ok()?;
    LINK_SPEEDS
        .iter()
        .find(|(known, _)| (known - gigatransfers).abs() < LINK_SPEED_TOLERANCE)
        .map(|(_, generation)| *generation)
}

fn link_width(device: &mut Attributes, name: &str) -> Option<u8> {
    device
        .unsigned(name)
        .and_then(|width| u8::try_from(width).ok())
        .filter(|width| *width > 0)
}

fn first_hwmon(device_dir: &Path) -> Option<PathBuf> {
    let mut entries: Vec<_> = fs::read_dir(device_dir.join("hwmon"))
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .collect();
    entries.sort();
    entries.into_iter().next()
}

fn apply_hwmon(adapter: &mut GpuAdapter, hwmon: &mut Attributes) {
    adapter.temperature_c = hwmon
        .number("temp1_input")
        .map(|millidegrees| millidegrees * MILLI)
        .filter(|degrees| (MIN_TEMPERATURE_C..=MAX_TEMPERATURE_C).contains(degrees))
        .map(|degrees| round(degrees, 1));
    adapter.power_w = hwmon
        .number("power1_average")
        .or_else(|| hwmon.number("power1_input"))
        .filter(|microwatts| *microwatts >= 0.0)
        .map(|microwatts| round(microwatts * MICRO, 1));
    adapter.power_limit_w = hwmon
        .number("power1_cap")
        .filter(|microwatts| *microwatts > 0.0)
        .map(|microwatts| round(microwatts * MICRO, 1));
    adapter.fan_rpm = hwmon
        .unsigned("fan1_input")
        .and_then(|rpm| u32::try_from(rpm).ok());
    adapter.fan_percent = fan_percent(hwmon);
    let clocks = Clocks {
        graphics_mhz: hertz_to_mhz(hwmon.number("freq1_input")),
        memory_mhz: hertz_to_mhz(hwmon.number("freq2_input")),
    };
    adapter.clocks = (!clocks.is_empty()).then_some(clocks);
}

fn fan_percent(hwmon: &mut Attributes) -> Option<f64> {
    let duty = hwmon.number("pwm1")?;
    let maximum = hwmon
        .number("pwm1_max")
        .filter(|maximum| *maximum > 0.0)
        .unwrap_or(DEFAULT_PWM_MAX);
    let percent = 100.0 * duty / maximum;
    (0.0..=MAX_PERCENT)
        .contains(&percent)
        .then(|| round(percent, 1))
}

fn hertz_to_mhz(hertz: Option<f64>) -> Option<u32> {
    hertz
        .filter(|hertz| *hertz > 0.0)
        .map(|hertz| (hertz * MEGA).round() as u32)
}

fn intel_clocks(card: &mut Attributes) -> Option<Clocks> {
    let clocks = Clocks {
        graphics_mhz: card
            .unsigned("gt_act_freq_mhz")
            .or_else(|| card.unsigned("gt_cur_freq_mhz"))
            .and_then(|mhz| u32::try_from(mhz).ok()),
        memory_mhz: None,
    };
    (!clocks.is_empty()).then_some(clocks)
}

fn merge_clocks(first: Option<Clocks>, second: Option<Clocks>) -> Option<Clocks> {
    match (first, second) {
        (Some(first), Some(second)) => Some(Clocks {
            graphics_mhz: first.graphics_mhz.or(second.graphics_mhz),
            memory_mhz: first.memory_mhz.or(second.memory_mhz),
        }),
        (first, second) => first.or(second),
    }
}

fn mark_partial_access(adapter: &mut GpuAdapter, refused: &[String]) {
    if refused.is_empty() {
        return;
    }
    adapter.reason = Some(format!("{PARTIAL_ACCESS}: {}", refused.join(", ")));
    if !adapter.has_readings() {
        adapter.status = SourceStatus::Denied;
    }
}

fn bounded(text: &str) -> Option<String> {
    let text: String = text.trim().chars().take(MAX_TEXT_CHARS).collect();
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests;
