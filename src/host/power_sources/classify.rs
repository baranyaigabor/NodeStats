//! What a power reading measures and which readings overlap.

use serde::Serialize;

/// The part of the machine a power reading covers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    /// The whole machine: platform power, the power adapter load or a power meter.
    System,
    /// A processor package, with the cores and the integrated parts it contains.
    Package,
    /// The processor cores only.
    Cpu,
    /// A graphics processor, discrete or integrated.
    Gpu,
    /// The battery. Its flow shows consumption only while it discharges.
    Battery,
    /// Memory modules.
    Memory,
    /// Anything the agent cannot place. It may contain or be part of any other reading.
    Other,
}

impl Kind {
    /// The order in which a source is designated. `None` kinds are never designated.
    pub(super) fn priority(self) -> Option<u8> {
        match self {
            Self::System => Some(0),
            Self::Package => Some(1),
            Self::Cpu => Some(2),
            Self::Gpu => Some(3),
            Self::Battery => Some(4),
            Self::Memory | Self::Other => None,
        }
    }

    /// Whether two readings of these kinds may measure the same power.
    ///
    /// The answer is deliberately conservative, because a wrongly summed overlap overstates the
    /// consumption while a wrongly kept overlap only withholds a sum.
    pub(super) fn overlaps(self, other: Self) -> bool {
        let wide = |kind: Self| matches!(kind, Self::System | Self::Battery | Self::Other);
        if wide(self) || wide(other) {
            return true;
        }
        matches!(
            (self, other),
            (Self::Package, Self::Cpu | Self::Gpu | Self::Memory)
                | (Self::Cpu | Self::Gpu | Self::Memory, Self::Package)
        )
    }
}

/// The signed battery flow of macOS: positive while charging, so it never measures consumption.
const BATTERY_FLOW: &str = "power.battery.flow";
const GPU_HWMON: [&str; 6] = ["amdgpu", "radeon", "nouveau", "nvidia", "i915", "xe"];
const PACKAGE_HWMON: [&str; 2] = ["amd_energy", "zenpower"];

/// Places a power metric from the names the collectors give it.
///
/// The key prefix tells the collector, and the label tells the measured domain where one
/// collector reads several.
pub(super) fn classify(key: &str, label: &str, scope: &str) -> Kind {
    let label = label.to_ascii_lowercase();
    if key.starts_with("power.system.") {
        Kind::System
    } else if key.starts_with("power.soc.") {
        soc(&label)
    } else if key.starts_with("power.rapl.") {
        rapl(&label).unwrap_or(Kind::Other)
    } else if scope == "host GPU" || label.contains("board power") {
        Kind::Gpu
    } else if key == BATTERY_FLOW {
        Kind::Other
    } else if key.starts_with("power.battery.")
        || key.starts_with("power.supply.")
        || scope == "battery"
        || scope == "power supply"
    {
        Kind::Battery
    } else if key.starts_with("power.meter.") {
        rapl(&label).unwrap_or(Kind::System)
    } else if key.starts_with("power.") {
        hwmon(&label)
    } else {
        Kind::Other
    }
}

fn soc(label: &str) -> Kind {
    if label.starts_with("package") {
        Kind::Package
    } else if label.starts_with("cpu") {
        Kind::Cpu
    } else if label.starts_with("gpu") {
        Kind::Gpu
    } else {
        Kind::Other
    }
}

fn rapl(label: &str) -> Option<Kind> {
    let has = |words: &[&str]| words.iter().any(|word| label.contains(word));
    if has(&["psys"]) {
        Some(Kind::System)
    } else if has(&["pp1", "uncore", "gpu"]) {
        Some(Kind::Gpu)
    } else if has(&["pp0"]) {
        Some(Kind::Cpu)
    } else if has(&["dram"]) {
        Some(Kind::Memory)
    } else if has(&["package", "pkg"]) {
        Some(Kind::Package)
    } else if has(&["core"]) {
        Some(Kind::Cpu)
    } else {
        None
    }
}

fn hwmon(label: &str) -> Kind {
    let chip = label.split_whitespace().next().unwrap_or_default();
    if GPU_HWMON.contains(&chip) {
        Kind::Gpu
    } else if PACKAGE_HWMON.contains(&chip) {
        Kind::Package
    } else {
        Kind::Other
    }
}
