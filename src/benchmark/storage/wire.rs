//! The JSON shapes of the storage test. They match `shared/src/sections/benchmark-storage.ts`: camelCase names and the
//! same enum values. A figure that is unknown is `null` and its name has a reason in `missing`.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Most points of the write and of the read series of a report.
pub(crate) const SERIES_MAX_POINTS: usize = 120;

/// How much a storage test writes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Preset {
    #[default]
    Quick,
    Sustained,
}

/// Why a figure is unknown.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Reason {
    NoSmartTool,
    EnclosureHidesSmart,
    MacosUsb,
    SdCard,
    AccessDenied,
    ReadFailed,
    SeveralDrives,
    UnmappedVolume,
    UnitUncertain,
    NotApplicable,
    UnsupportedPlatform,
    TestTooShort,
    DirectIoUnavailable,
    NoSensor,
    BelowNoise,
    #[serde(other)]
    NotReported,
}

/// The reason of every field that is `null`, keyed by the name of the field.
pub(crate) type Missing = BTreeMap<String, Reason>;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SeriesPoint {
    pub bytes: u64,
    pub at_ms: u64,
    pub mib_per_second: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SustainedFrom {
    AfterCacheDrop,
    LastThird,
}

/// What ended a sequential phase.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum StoppedBy {
    Size,
    Time,
    Space,
    /// The run was stopped or failed during the phase.
    Interrupted,
}

/// The sequential write or read.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Sequential {
    pub bytes: u64,
    pub duration_ms: u64,
    pub peak_mib_per_second: Option<f64>,
    pub sustained_mib_per_second: Option<f64>,
    pub lowest_mib_per_second: Option<f64>,
    pub sustained_from: Option<SustainedFrom>,
    pub cache_drop_bytes: Option<u64>,
    pub stopped_by: StoppedBy,
    pub series: Vec<SeriesPoint>,
    pub missing: Missing,
}

/// Random operations of one block each.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Random {
    pub operations: u64,
    pub duration_ms: u64,
    pub iops: f64,
    pub p50_ms: f64,
    pub p99_ms: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Bus {
    Usb,
    Thunderbolt,
    Nvme,
    Sata,
    Sd,
    Other,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Connection {
    pub bus: Option<Bus>,
    pub link_bits_per_second: Option<u64>,
    pub usb_generation: Option<String>,
    pub pcie_lanes: Option<u32>,
    pub pcie_gigatransfers_per_second: Option<f64>,
    pub sata_speed: Option<String>,
    pub enclosure: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum DriveKind {
    Ssd,
    Hdd,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SmartVerdict {
    Passed,
    Failed,
}

/// What is known about the physical drive of the volume. It never carries the serial number.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Drive {
    pub model: Option<String>,
    pub capacity_bytes: Option<u64>,
    pub firmware: Option<String>,
    pub connection: Connection,
    pub kind: Option<DriveKind>,
    pub health_percent: Option<f64>,
    pub smart: Option<SmartVerdict>,
    pub lifetime_read_bytes: Option<u64>,
    pub lifetime_written_bytes: Option<u64>,
    pub power_on_hours: Option<u64>,
    pub power_cycles: Option<u64>,
    pub unsafe_shutdowns: Option<u64>,
    pub media_errors: Option<u64>,
    pub reallocated_sectors: Option<u64>,
    pub pending_sectors: Option<u64>,
    pub uncorrectable_sectors: Option<u64>,
    pub rated_endurance_bytes: Option<u64>,
    pub missing: Missing,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Temperature {
    pub before_celsius: Option<f64>,
    pub highest_celsius: Option<f64>,
    pub after_celsius: Option<f64>,
    pub missing: Missing,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Power {
    pub nvme_max_watts: Option<f64>,
    pub usb_requested_milliamps: Option<u64>,
    pub machine_idle_watts: Option<f64>,
    pub machine_test_watts: Option<f64>,
    pub machine_extra_watts: Option<f64>,
    pub missing: Missing,
}

/// The `storage` part of a benchmark report. A run that was stopped keeps the phases it finished.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StorageReport {
    pub preset: Preset,
    pub planned_write_bytes: u64,
    pub written_bytes: u64,
    pub read_bytes: u64,
    pub write: Option<Sequential>,
    pub read: Option<Sequential>,
    pub random_read: Option<Random>,
    pub random_write: Option<Random>,
    pub temperature: Temperature,
    pub drive: Drive,
    pub power: Power,
}
