//! The wire model of the `gpuDetails` section.
//!
//! Optional fields are left out when no source reports them, so a missing value never looks like
//! a measured zero. Memory is split into dedicated memory on the adapter (VRAM) and shared system
//! memory the adapter can use (GTT or shared GPU memory).
//!
//! The model is shared by the readers of every platform, so macOS builds do not construct some of
//! its items.

#![cfg_attr(target_os = "macos", allow(dead_code))]

use crate::hardware::{SourceState, SourceStatus};
use serde::{Serialize, Serializer};

/// The adapter id of a process whose adapter could not be determined.
pub(crate) const UNKNOWN_ADAPTER: &str = "unknown";

const VENDOR_NVIDIA: u16 = 0x10de;
const VENDOR_AMD: u16 = 0x1002;
const VENDOR_AMD_LEGACY: u16 = 0x1022;
const VENDOR_INTEL: u16 = 0x8086;
const VENDOR_MICROSOFT: u16 = 0x1414;
const VENDOR_APPLE: u16 = 0x106b;

/// Who makes the adapter.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum GpuVendor {
    Nvidia,
    Amd,
    Intel,
    Apple,
    Microsoft,
    Other,
}

impl GpuVendor {
    /// Maps a PCI vendor identifier.
    pub(crate) fn from_pci_vendor(id: u16) -> Self {
        match id {
            VENDOR_NVIDIA => Self::Nvidia,
            VENDOR_AMD | VENDOR_AMD_LEGACY => Self::Amd,
            VENDOR_INTEL => Self::Intel,
            VENDOR_MICROSOFT => Self::Microsoft,
            VENDOR_APPLE => Self::Apple,
            _ => Self::Other,
        }
    }
}

/// What a process does with the adapter.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ProcessKind {
    Compute,
    Graphics,
    Unknown,
}

/// Memory of one adapter in bytes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Memory {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) dedicated_total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) dedicated_used_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) shared_total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) shared_used_bytes: Option<u64>,
}

impl Memory {
    /// Whether no field is known.
    pub(crate) fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    fn fill_from(&mut self, other: &Self) {
        self.dedicated_total_bytes = self.dedicated_total_bytes.or(other.dedicated_total_bytes);
        self.dedicated_used_bytes = self.dedicated_used_bytes.or(other.dedicated_used_bytes);
        self.shared_total_bytes = self.shared_total_bytes.or(other.shared_total_bytes);
        self.shared_used_bytes = self.shared_used_bytes.or(other.shared_used_bytes);
    }
}

/// Clock speeds in megahertz.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Clocks {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) graphics_mhz: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) memory_mhz: Option<u32>,
}

impl Clocks {
    /// Whether no field is known.
    pub(crate) fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    fn fill_from(&mut self, other: &Self) {
        self.graphics_mhz = self.graphics_mhz.or(other.graphics_mhz);
        self.memory_mhz = self.memory_mhz.or(other.memory_mhz);
    }
}

/// The PCIe link of the adapter. The generation is the PCIe generation (1 to 6).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Pcie {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) generation: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) width: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) max_generation: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) max_width: Option<u8>,
}

impl Pcie {
    /// Whether no field is known.
    pub(crate) fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    fn fill_from(&mut self, other: &Self) {
        self.generation = self.generation.or(other.generation);
        self.width = self.width.or(other.width);
        self.max_generation = self.max_generation.or(other.max_generation);
        self.max_width = self.max_width.or(other.max_width);
    }
}

/// One graphics adapter, merged from every source that sees it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GpuAdapter {
    pub(crate) id: String,
    pub(crate) vendor: GpuVendor,
    pub(crate) status: SourceStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
    pub(crate) sources: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) pci_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) driver: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) driver_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) core_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) memory: Option<Memory>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) utilization_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) memory_controller_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) encoder_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) decoder_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) temperature_c: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) power_w: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) power_limit_w: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) fan_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) fan_rpm: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) clocks: Option<Clocks>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) pcie: Option<Pcie>,
    #[serde(
        rename = "pciId",
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_pci_id"
    )]
    pub(crate) vendor_device: Option<(u16, u16)>,
}

impl GpuAdapter {
    /// An adapter of `vendor` seen by `source`, with no readings yet.
    pub(crate) fn new(id: impl Into<String>, vendor: GpuVendor, source: &'static str) -> Self {
        Self {
            id: id.into(),
            vendor,
            status: SourceStatus::Ok,
            reason: None,
            sources: vec![source],
            name: None,
            pci_address: None,
            driver: None,
            driver_version: None,
            core_count: None,
            memory: None,
            utilization_percent: None,
            memory_controller_percent: None,
            encoder_percent: None,
            decoder_percent: None,
            temperature_c: None,
            power_w: None,
            power_limit_w: None,
            fan_percent: None,
            fan_rpm: None,
            clocks: None,
            pcie: None,
            vendor_device: None,
        }
    }

    /// Takes every field this adapter lacks from `other`, which describes the same hardware.
    ///
    /// Fields already present win, so the order of merging is the order of trust. The status is
    /// `ok` when any source delivered values and the reasons of all sources are kept.
    pub(crate) fn absorb(&mut self, other: Self) {
        self.name = self.name.take().or(other.name);
        self.pci_address = self.pci_address.take().or(other.pci_address);
        self.driver = self.driver.take().or(other.driver);
        self.driver_version = self.driver_version.take().or(other.driver_version);
        self.core_count = self.core_count.or(other.core_count);
        self.vendor_device = self.vendor_device.or(other.vendor_device);
        self.utilization_percent = self.utilization_percent.or(other.utilization_percent);
        self.memory_controller_percent = self
            .memory_controller_percent
            .or(other.memory_controller_percent);
        self.encoder_percent = self.encoder_percent.or(other.encoder_percent);
        self.decoder_percent = self.decoder_percent.or(other.decoder_percent);
        self.temperature_c = self.temperature_c.or(other.temperature_c);
        self.power_w = self.power_w.or(other.power_w);
        self.power_limit_w = self.power_limit_w.or(other.power_limit_w);
        self.fan_percent = self.fan_percent.or(other.fan_percent);
        self.fan_rpm = self.fan_rpm.or(other.fan_rpm);
        absorb_part(&mut self.memory, other.memory, Memory::fill_from);
        absorb_part(&mut self.clocks, other.clocks, Clocks::fill_from);
        absorb_part(&mut self.pcie, other.pcie, Pcie::fill_from);
        self.status = if self.status == SourceStatus::Ok || other.status == SourceStatus::Ok {
            SourceStatus::Ok
        } else {
            self.status
        };
        self.reason = join_reasons(self.reason.take(), other.reason);
        self.sources.extend(other.sources);
        self.sources.sort_unstable();
        self.sources.dedup();
    }

    /// Whether the adapter carries any value besides its identity.
    pub(crate) fn has_readings(&self) -> bool {
        self.utilization_percent.is_some()
            || self.memory_controller_percent.is_some()
            || self.encoder_percent.is_some()
            || self.decoder_percent.is_some()
            || self.temperature_c.is_some()
            || self.power_w.is_some()
            || self.power_limit_w.is_some()
            || self.fan_percent.is_some()
            || self.fan_rpm.is_some()
            || self.memory.is_some()
            || self.clocks.is_some()
            || self.pcie.is_some()
    }
}

fn serialize_pci_id<S: Serializer>(
    ids: &Option<(u16, u16)>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match ids {
        Some((vendor, device)) => serializer.serialize_str(&format!("{vendor:04x}:{device:04x}")),
        None => serializer.serialize_none(),
    }
}

fn absorb_part<T: Copy>(target: &mut Option<T>, other: Option<T>, fill: fn(&mut T, &T)) {
    match (target.as_mut(), other) {
        (Some(own), Some(theirs)) => fill(own, &theirs),
        (None, Some(theirs)) => *target = Some(theirs),
        (_, None) => {}
    }
}

fn join_reasons(first: Option<String>, second: Option<String>) -> Option<String> {
    match (first, second) {
        (Some(first), Some(second)) if first != second => Some(format!("{first}; {second}")),
        (Some(reason), _) | (None, Some(reason)) => Some(reason),
        (None, None) => None,
    }
}

/// One process that uses an adapter.
///
/// `dedicatedBytes` and `sharedBytes` are absent when the source does not report them. That is
/// never a measured zero, and `memoryStatus` says why: `unsupported` when the driver does not
/// report per process memory (NVIDIA under WDDM), `denied` when this account may not read it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GpuProcess {
    pub(crate) pid: u32,
    pub(crate) adapter_id: String,
    pub(crate) kind: ProcessKind,
    pub(crate) memory_status: SourceStatus,
    pub(crate) sources: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) dedicated_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) shared_bytes: Option<u64>,
    /// Share of the time since the previous reading in which the adapter worked for this process. macOS only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) gpu_percent: Option<f64>,
}

impl GpuProcess {
    /// A process seen by `source` on `adapter_id` with no memory figure yet.
    pub(crate) fn new(pid: u32, adapter_id: impl Into<String>, source: &'static str) -> Self {
        Self {
            pid,
            adapter_id: adapter_id.into(),
            kind: ProcessKind::Unknown,
            memory_status: SourceStatus::Unknown,
            sources: vec![source],
            name: None,
            dedicated_bytes: None,
            shared_bytes: None,
            gpu_percent: None,
        }
    }

    /// Takes every field this entry lacks from `other`, which describes the same process.
    pub(crate) fn absorb(&mut self, other: Self) {
        if self.kind == ProcessKind::Unknown {
            self.kind = other.kind;
        }
        if self.memory_status != SourceStatus::Ok && other.memory_status == SourceStatus::Ok {
            self.memory_status = SourceStatus::Ok;
        }
        self.name = self.name.take().or(other.name);
        self.dedicated_bytes = self.dedicated_bytes.or(other.dedicated_bytes);
        self.shared_bytes = self.shared_bytes.or(other.shared_bytes);
        self.gpu_percent = self.gpu_percent.or(other.gpu_percent);
        self.sources.extend(other.sources);
        self.sources.sort_unstable();
        self.sources.dedup();
    }

    /// The memory a process holds on the adapter, used to rank processes.
    pub(crate) fn weight(&self) -> u64 {
        self.dedicated_bytes
            .unwrap_or_default()
            .saturating_add(self.shared_bytes.unwrap_or_default())
    }
}

/// What one reader found.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Reading {
    pub(crate) adapters: Vec<GpuAdapter>,
    pub(crate) processes: Vec<GpuProcess>,
    pub(crate) state: SourceState,
}

impl Reading {
    /// A reader that found nothing and says why.
    pub(crate) fn nothing(state: SourceState) -> Self {
        Self {
            adapters: Vec::new(),
            processes: Vec::new(),
            state,
        }
    }
}
