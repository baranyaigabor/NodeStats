//! The facts of a drive, put together from what the platform states and what `smartctl` reads.
//!
//! Nothing is guessed. A fact neither source states is `null` with a reason, lifetime reads and writes of an SATA
//! drive are taken only where their unit is certain, and the serial number is never read into the report.

use super::wire::{Bus, Connection, Drive, DriveKind, Missing, Reason, SmartVerdict};
use serde_json::Value;

const NVME_DATA_UNIT_BYTES: u64 = 512_000;
const NVME_PERCENT: f64 = 100.0;
const SATA_LIFETIME_WRITE: u64 = 241;
const SATA_LIFETIME_READ: u64 = 242;
const REALLOCATED: u64 = 5;
const PENDING: u64 = 197;
const UNCORRECTABLE: u64 = 198;
const ENDURANCE_STATISTIC: &str = "Percentage Used Endurance Indicator";
const SECTORS_WRITTEN_STATISTIC: &str = "Logical Sectors Written";
const SECTORS_READ_STATISTIC: &str = "Logical Sectors Read";
/// The units an attribute name can state. Any other name of the lifetime attributes leaves the unit open.
const ATTRIBUTE_UNITS: [(&str, u64); 3] =
    [("_32MiB", 32 << 20), ("_GiB", 1 << 30), ("_MiB", 1 << 20)];
const MAX_NAME_CHARS: usize = 64;

/// What the operating system states about the drive, without reading SMART.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct PlatformFacts {
    pub model: Option<String>,
    pub capacity_bytes: Option<u64>,
    pub firmware: Option<String>,
    pub bus: Option<Bus>,
    pub link_bits_per_second: Option<u64>,
    pub pcie_lanes: Option<u32>,
    pub pcie_gigatransfers_per_second: Option<f64>,
    pub sata_speed: Option<String>,
    pub enclosure: Option<String>,
    pub solid_state: Option<bool>,
    pub usb_requested_milliamps: Option<u64>,
}

/// What `smartctl` gave for the drive.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum SmartRead {
    Report(Box<Value>),
    Unavailable(Reason),
}

/// The facts of a drive and the figures of the test that come from the same read.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Described {
    pub drive: Drive,
    pub temperature: Result<f64, Reason>,
    pub nvme_max_watts: Result<f64, Reason>,
    pub usb_requested_milliamps: Result<u64, Reason>,
}

/// A drive of which nothing is known, because no single physical drive stands behind the volume.
pub(crate) fn unknown(reason: Reason) -> Described {
    let mut described = assemble(&PlatformFacts::default(), &SmartRead::Unavailable(reason));
    described
        .drive
        .missing
        .values_mut()
        .for_each(|value| *value = reason);
    described.usb_requested_milliamps = Err(reason);
    described.nvme_max_watts = Err(reason);
    described
}

/// Collects the fields of a drive and remembers why each empty one is empty.
#[derive(Default)]
struct Fields {
    missing: Missing,
}

impl Fields {
    fn take<T>(&mut self, name: &str, value: Result<T, Reason>) -> Option<T> {
        match value {
            Ok(value) => Some(value),
            Err(reason) => {
                self.missing.insert(name.to_owned(), reason);
                None
            }
        }
    }
}

/// The report of `smartctl`, sorted by what kind of drive answered.
struct Smart<'a> {
    report: Option<&'a Value>,
    /// The NVMe health log, when the drive is an NVMe drive.
    nvme: Option<&'a Value>,
    is_nvme: bool,
    /// Why a figure that only SMART gives is missing.
    unread: Reason,
}

impl<'a> Smart<'a> {
    fn of(read: &'a SmartRead) -> Self {
        let (report, unread) = match read {
            SmartRead::Report(report) => (Some(report.as_ref()), Reason::NotReported),
            SmartRead::Unavailable(reason) => (None, *reason),
        };
        let nvme = report
            .map(|report| &report["nvme_smart_health_information_log"])
            .filter(|log| log.is_object());
        Self {
            report,
            nvme,
            is_nvme: nvme.is_some() || protocol(report) == Some("NVMe"),
            unread,
        }
    }

    /// A number only SMART gives, at the first of the paths that holds one.
    fn number(&self, paths: &[[&str; 2]]) -> Result<u64, Reason> {
        self.report
            .and_then(|report| {
                paths
                    .iter()
                    .find_map(|[outer, inner]| report[*outer][*inner].as_u64())
            })
            .ok_or(self.unread)
    }

    /// A counter of the NVMe health log, which an SATA drive has no standard place for.
    fn nvme_counter(&self, field: &str) -> Result<u64, Reason> {
        self.nvme
            .and_then(|log| log[field].as_u64())
            .ok_or(self.unread)
    }

    /// A sector counter of an SATA drive.
    fn sectors(&self, attribute_id: u64) -> Result<u64, Reason> {
        if self.is_nvme {
            return Err(Reason::NotApplicable);
        }
        self.report
            .and_then(|report| sata_count(report, attribute_id))
            .ok_or(self.unread)
    }

    fn lifetime(
        &self,
        nvme_field: &str,
        statistic_name: &str,
        attribute_id: u64,
    ) -> Result<u64, Reason> {
        if self.is_nvme {
            return self
                .nvme_counter(nvme_field)
                .map(|units| units.saturating_mul(NVME_DATA_UNIT_BYTES));
        }
        let report = self.report.ok_or(self.unread)?;
        sata_lifetime(report, statistic_name, attribute_id)
    }
}

/// Puts the facts of a drive together. What the platform states about the connection wins over SMART, and the
/// drive's own answer wins over the platform for what is printed on the drive, because a bridge names itself there.
pub(crate) fn assemble(platform: &PlatformFacts, read: &SmartRead) -> Described {
    let smart = Smart::of(read);
    let report = smart.report;
    let unread = smart.unread;
    let kind = match report.and_then(|report| report["rotation_rate"].as_u64()) {
        Some(0) => Some(DriveKind::Ssd),
        Some(_) => Some(DriveKind::Hdd),
        None if smart.is_nvme => Some(DriveKind::Ssd),
        None => platform.solid_state.map(|solid| {
            if solid {
                DriveKind::Ssd
            } else {
                DriveKind::Hdd
            }
        }),
    };
    let health = if kind == Some(DriveKind::Hdd) {
        Err(Reason::NotApplicable)
    } else {
        report
            .and_then(endurance_used)
            .map(|used| (NVME_PERCENT - used).clamp(0.0, NVME_PERCENT))
            .ok_or(unread)
    };
    let verdict = report
        .and_then(|report| report["smart_status"]["passed"].as_bool())
        .map(|passed| {
            if passed {
                SmartVerdict::Passed
            } else {
                SmartVerdict::Failed
            }
        });
    let model = report
        .and_then(|report| name(&report["model_name"]).or_else(|| name(&report["product"])))
        .or_else(|| platform.model.clone());
    let capacity = platform
        .capacity_bytes
        .or_else(|| {
            report.and_then(|report| {
                report["user_capacity"]["bytes"]
                    .as_u64()
                    .or_else(|| report["nvme_total_capacity"].as_u64())
            })
        })
        .filter(|bytes| *bytes > 0);
    let firmware = report
        .and_then(|report| name(&report["firmware_version"]))
        .or_else(|| platform.firmware.clone());

    let mut fields = Fields::default();
    let mut drive = Drive {
        model: fields.take("model", model.ok_or(unread)),
        capacity_bytes: fields.take("capacityBytes", capacity.ok_or(unread)),
        firmware: fields.take("firmware", firmware.ok_or(unread)),
        connection: connection(platform, &smart),
        kind: fields.take("kind", kind.ok_or(unread)),
        health_percent: fields.take("healthPercent", health),
        smart: fields.take("smart", verdict.ok_or(unread)),
        lifetime_read_bytes: fields.take(
            "lifetimeReadBytes",
            smart.lifetime(
                "data_units_read",
                SECTORS_READ_STATISTIC,
                SATA_LIFETIME_READ,
            ),
        ),
        lifetime_written_bytes: fields.take(
            "lifetimeWrittenBytes",
            smart.lifetime(
                "data_units_written",
                SECTORS_WRITTEN_STATISTIC,
                SATA_LIFETIME_WRITE,
            ),
        ),
        power_on_hours: fields.take(
            "powerOnHours",
            smart.number(&[
                ["power_on_time", "hours"],
                ["nvme_smart_health_information_log", "power_on_hours"],
            ]),
        ),
        power_cycles: fields.take(
            "powerCycles",
            report
                .and_then(|report| report["power_cycle_count"].as_u64())
                .ok_or(unread)
                .or_else(|_| smart.nvme_counter("power_cycles")),
        ),
        unsafe_shutdowns: fields.take("unsafeShutdowns", smart.nvme_counter("unsafe_shutdowns")),
        media_errors: fields.take("mediaErrors", smart.nvme_counter("media_errors")),
        reallocated_sectors: fields.take("reallocatedSectors", smart.sectors(REALLOCATED)),
        pending_sectors: fields.take("pendingSectors", smart.sectors(PENDING)),
        uncorrectable_sectors: fields.take("uncorrectableSectors", smart.sectors(UNCORRECTABLE)),
        // No report of smartctl carries a rating of the maker.
        rated_endurance_bytes: fields.take("ratedEnduranceBytes", Err(unread)),
        missing: Missing::new(),
    };
    drive.missing = fields.missing;
    let nvme_max_watts = if smart.is_nvme {
        report.and_then(max_power_watts).ok_or(unread)
    } else if report.is_some() {
        Err(Reason::NotApplicable)
    } else {
        Err(unread)
    };
    Described {
        drive,
        temperature: report.and_then(temperature).ok_or(unread),
        nvme_max_watts,
        usb_requested_milliamps: match (platform.bus, platform.usb_requested_milliamps) {
            (_, Some(milliamps)) => Ok(milliamps),
            (Some(Bus::Usb), None) if cfg!(windows) => Err(Reason::UnsupportedPlatform),
            (Some(Bus::Usb), None) => Err(Reason::NotReported),
            _ => Err(Reason::NotApplicable),
        },
    }
}

/// The temperature of the drive in a report of `smartctl`. A drive without a sensor reports zero.
pub(crate) fn temperature(report: &Value) -> Option<f64> {
    report["temperature"]["current"]
        .as_f64()
        .or_else(|| report["nvme_smart_health_information_log"]["temperature"].as_f64())
        .filter(|celsius| (-50.0..=150.0).contains(celsius) && *celsius != 0.0)
}

fn protocol(report: Option<&Value>) -> Option<&str> {
    report?["device"]["protocol"].as_str()
}

fn name(value: &Value) -> Option<String> {
    let text: String = value
        .as_str()?
        .trim()
        .chars()
        .filter(|character| !character.is_control())
        .take(MAX_NAME_CHARS)
        .collect();
    (!text.is_empty()).then_some(text)
}

fn connection(platform: &PlatformFacts, smart: &Smart<'_>) -> Connection {
    let by_protocol = match protocol(smart.report) {
        _ if smart.is_nvme => Some(Bus::Nvme),
        Some("ATA") => Some(Bus::Sata),
        _ => None,
    };
    let bus = platform.bus.or(by_protocol);
    let link = platform.link_bits_per_second;
    Connection {
        bus,
        link_bits_per_second: link,
        usb_generation: link
            .filter(|_| bus == Some(Bus::Usb))
            .and_then(usb_generation)
            .map(str::to_owned),
        pcie_lanes: platform.pcie_lanes.filter(|lanes| (1..=32).contains(lanes)),
        pcie_gigatransfers_per_second: platform.pcie_gigatransfers_per_second,
        sata_speed: platform.sata_speed.clone().or_else(|| {
            smart
                .report
                .filter(|_| bus == Some(Bus::Sata))
                .and_then(|report| name(&report["interface_speed"]["current"]["string"]))
        }),
        enclosure: platform.enclosure.clone(),
    }
}

/// The name of the USB generation a negotiated speed stands for.
fn usb_generation(bits_per_second: u64) -> Option<&'static str> {
    match bits_per_second / 1_000_000 {
        1 | 12 => Some("USB 1.1"),
        480 => Some("USB 2.0"),
        5_000 => Some("USB 3.2 Gen 1"),
        10_000 => Some("USB 3.2 Gen 2"),
        20_000 => Some("USB 3.2 Gen 2x2"),
        40_000 | 80_000 => Some("USB4"),
        _ => None,
    }
}

/// An entry of the Device Statistics log, which the ATA standard defines.
fn statistic<'a>(report: &'a Value, entry_name: &str) -> Option<&'a Value> {
    report["ata_device_statistics"]["pages"]
        .as_array()?
        .iter()
        .flat_map(|page| page["table"].as_array().into_iter().flatten())
        .find(|entry| {
            entry["name"].as_str() == Some(entry_name)
                && entry["flags"]["valid"].as_bool() != Some(false)
        })
}

/// The share of the rated endurance used: the NVMe health log, else the Device Statistics entry of an SATA SSD,
/// else what `smartctl` itself names as the endurance used.
fn endurance_used(report: &Value) -> Option<f64> {
    report["nvme_smart_health_information_log"]["percentage_used"]
        .as_f64()
        .or_else(|| statistic(report, ENDURANCE_STATISTIC)?["value"].as_f64())
        .or_else(|| report["endurance_used"]["current_percent"].as_f64())
        .filter(|used| *used >= 0.0)
}

fn attribute(report: &Value, id: u64) -> Option<&Value> {
    report["ata_smart_attributes"]["table"]
        .as_array()?
        .iter()
        .find(|entry| entry["id"].as_u64() == Some(id))
}

/// A sector counter. The raw value of some vendors packs other data into the upper bytes, so the leading number of
/// the string is read first and a raw value only when it fits in 32 bits.
fn sata_count(report: &Value, id: u64) -> Option<u64> {
    let raw = &attribute(report, id)?["raw"];
    let leading = raw["string"].as_str().and_then(|text| {
        let digits: String = text
            .trim_start()
            .chars()
            .take_while(char::is_ascii_digit)
            .collect();
        digits.parse().ok()
    });
    leading.or_else(|| {
        raw["value"]
            .as_u64()
            .filter(|value| *value <= u64::from(u32::MAX))
    })
}

/// The lifetime bytes of an SATA drive: the Device Statistics count logical sectors, whose size the drive states.
/// An attribute is taken only when its name states the unit: the plain `Total_LBAs_Written` is the default name of
/// the database and many drives count something else under it.
fn sata_lifetime(report: &Value, entry_name: &str, attribute_id: u64) -> Result<u64, Reason> {
    let sector = report["logical_block_size"].as_u64();
    if let Some((sectors, sector)) = statistic(report, entry_name)
        .and_then(|entry| entry["value"].as_u64())
        .zip(sector)
    {
        return Ok(sectors.saturating_mul(sector));
    }
    let Some(entry) = attribute(report, attribute_id) else {
        return Err(Reason::NotReported);
    };
    let label = entry["name"].as_str().unwrap_or_default();
    ATTRIBUTE_UNITS
        .iter()
        .find(|(suffix, _)| label.ends_with(suffix))
        .and_then(|(_, unit)| Some(entry["raw"]["value"].as_u64()?.saturating_mul(*unit)))
        .ok_or(Reason::UnitUncertain)
}

/// The largest maximum power of the operational NVMe power states. A drive that states none reports zero.
fn max_power_watts(report: &Value) -> Option<f64> {
    report["nvme_power_states"]
        .as_array()?
        .iter()
        .filter(|state| state["non_operational_state"].as_bool() != Some(true))
        .filter_map(|state| {
            let power = &state["max_power"];
            let per_watt = power["units_per_watt"]
                .as_f64()
                .filter(|units| *units > 0.0)?;
            Some(power["value"].as_f64()? / per_watt)
        })
        .reduce(f64::max)
        .filter(|watts| *watts > 0.0)
}

#[cfg(test)]
mod tests;
