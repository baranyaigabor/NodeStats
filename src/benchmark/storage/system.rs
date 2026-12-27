//! Reads the drive behind a volume, its temperature and what the machine draws.
//!
//! A volume is matched to its drive by the device the operating system mounted, never by a name or a model. The
//! connection comes from the external drive inventory and a few platform properties, the drive's own facts from the
//! bundled `smartctl`, which only reads. Every read is bounded in time.

use super::drive::{self, Described, PlatformFacts, SmartRead};
use super::wire::{Bus, Reason};
use crate::{
    platform::{ProbeFailure, probe_detailed},
    smart,
    system_inventory::external::{self, Protocol},
    volume_drives::{Drive, Mapping},
};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const DETAIL_TIMEOUT: Duration = Duration::from_secs(8);
const TEMPERATURE_TIMEOUT: Duration = Duration::from_secs(4);

/// What the storage test asks the machine about the drive it tests.
pub(crate) trait DriveProbe: Send {
    /// The facts of the drive behind the volume mounted at `mount_point`.
    fn describe(&mut self, mount_point: &Path) -> Described;
    /// The temperature of that drive now, when it can be read.
    fn temperature(&mut self) -> Option<f64>;
    /// What the whole machine draws now, when it has a sensor for it.
    fn machine_watts(&mut self) -> Option<f64>;
}

/// Opens a probe for one run.
pub(crate) trait DriveSource: Sync {
    fn open(&self) -> Box<dyn DriveProbe>;
}

/// The drives of this machine.
pub(crate) struct SystemDrives;

impl DriveSource for SystemDrives {
    fn open(&self) -> Box<dyn DriveProbe> {
        Box::new(SystemProbe { smart: None })
    }
}

/// How `smartctl` reached the drive, kept for the temperature reads.
struct SmartAccess {
    program: PathBuf,
    device: String,
    kind: Option<String>,
}

struct SystemProbe {
    smart: Option<SmartAccess>,
}

impl DriveProbe for SystemProbe {
    fn describe(&mut self, mount_point: &Path) -> Described {
        let name = match drive_behind(mount_point) {
            Ok(name) => name,
            Err(reason) => return drive::unknown(reason),
        };
        let facts = match platform_facts(&name) {
            Ok(facts) => facts,
            Err(reason) => return drive::unknown(reason),
        };
        let read = match (facts.bus, cfg!(target_os = "macos")) {
            (Some(Bus::Sd), _) => SmartRead::Unavailable(Reason::SdCard),
            (Some(Bus::Usb), true) => SmartRead::Unavailable(Reason::MacosUsb),
            _ => self.read_smart(&name, facts.bus),
        };
        drive::assemble(&facts, &read)
    }

    fn temperature(&mut self) -> Option<f64> {
        let access = self.smart.as_ref()?;
        let report = run_smartctl(access, "--attributes", TEMPERATURE_TIMEOUT).ok()?;
        drive::temperature(&report)
    }

    fn machine_watts(&mut self) -> Option<f64> {
        machine_watts().filter(|watts| watts.is_finite() && *watts > 0.0 && *watts < 10_000.0)
    }
}

impl SystemProbe {
    fn read_smart(&mut self, drive: &Drive, bus: Option<Bus>) -> SmartRead {
        let Some(program) = smart::executable() else {
            return SmartRead::Unavailable(Reason::NoSmartTool);
        };
        let Some(device) = device_path(drive) else {
            return SmartRead::Unavailable(Reason::UnsupportedPlatform);
        };
        let mut access = SmartAccess {
            program,
            device,
            kind: None,
        };
        let mut read = read_details(&access);
        // Linux passes some USB bridges only with the type smartctl's drive database names for them.
        if cfg!(target_os = "linux")
            && matches!(read, Err(Reason::NotReported))
            && let Some(kind) = bridge_type(&access)
        {
            access.kind = Some(kind);
            read = read_details(&access);
        }
        match read {
            Ok(report) => {
                self.smart = Some(access);
                SmartRead::Report(Box::new(report))
            }
            Err(Reason::NotReported) if matches!(bus, Some(Bus::Usb | Bus::Thunderbolt)) => {
                SmartRead::Unavailable(Reason::EnclosureHidesSmart)
            }
            Err(reason) => SmartRead::Unavailable(reason),
        }
    }
}

/// Every fact of the drive. [`Reason::NotReported`] means the drive answered without health data.
fn read_details(access: &SmartAccess) -> Result<Value, Reason> {
    let report = run_smartctl(access, "--xall", DETAIL_TIMEOUT)?;
    if report["smart_status"].is_object() {
        Ok(report)
    } else {
        Err(Reason::NotReported)
    }
}

/// The report of one `smartctl` call, or why there is none.
fn run_smartctl(access: &SmartAccess, what: &str, timeout: Duration) -> Result<Value, Reason> {
    let program = access.program.to_str().ok_or(Reason::NoSmartTool)?;
    let database = access.program.with_file_name("drivedb.h");
    let database = database.to_str().ok_or(Reason::NoSmartTool)?;
    let mut arguments = vec![what, "--json", "--drivedb", database];
    if let Some(kind) = &access.kind {
        arguments.extend(["--device", kind.as_str()]);
    }
    arguments.extend(["--", access.device.as_str()]);
    let probed =
        probe_detailed(program, &arguments, timeout, false, |_| true).map_err(|failure| {
            match failure {
                ProbeFailure::Denied => Reason::AccessDenied,
                ProbeFailure::Missing => Reason::NoSmartTool,
                ProbeFailure::Failed | ProbeFailure::Rejected(_) => Reason::ReadFailed,
            }
        })?;
    let report: Value = serde_json::from_slice(&probed.output).map_err(|_| Reason::ReadFailed)?;
    if smart::usable_exit_status(probed.status) {
        Ok(report)
    } else if smart::permission_denied(&report) {
        Err(Reason::AccessDenied)
    } else {
        Err(Reason::NotReported)
    }
}

fn bridge_type(access: &SmartAccess) -> Option<String> {
    let usb = external::usb_identity(&access.device)?;
    let database = std::fs::read_to_string(access.program.with_file_name("drivedb.h")).ok()?;
    smart::bridge_type(&database, usb.vendor, usb.product)
}

/// The single drive behind a mount point.
fn drive_behind(mount_point: &Path) -> Result<Drive, Reason> {
    let mount = mount_point.to_string_lossy().into_owned();
    let mut mapping = Mapping::default();
    let drive = mapping
        .links(std::slice::from_ref(&mount), Instant::now())
        .first()
        .map(|link| link.drive.clone())
        .ok_or(Reason::UnmappedVolume)?;
    match drive {
        Drive::Several => Err(Reason::SeveralDrives),
        #[cfg(target_os = "linux")]
        Drive::Named(name) if linux::spans_btrfs_drives(Path::new("/"), &name) => {
            Err(Reason::SeveralDrives)
        }
        drive => Ok(drive),
    }
}

/// The name `smartctl` opens the drive by.
fn device_path(drive: &Drive) -> Option<String> {
    match drive {
        Drive::Named(name) => Some(format!("/dev/{name}")),
        Drive::Number(number) => Some(format!("/dev/pd{number}")),
        Drive::Several => None,
    }
}

/// What the external drive inventory and the platform state about the drive.
fn platform_facts(drive: &Drive) -> Result<PlatformFacts, Reason> {
    let mut facts = PlatformFacts::default();
    let record = external::scan().and_then(|scan| {
        scan.records
            .into_iter()
            .find(|record| record.device.as_ref() == Some(drive))
    });
    if let Some(record) = record {
        facts.bus = record.protocol.map(|protocol| match protocol {
            Protocol::Usb => Bus::Usb,
            Protocol::Thunderbolt => Bus::Thunderbolt,
            Protocol::Sd => Bus::Sd,
            Protocol::Other => Bus::Other,
        });
        facts.enclosure = enclosure_name(record.enclosure_vendor, record.enclosure_product);
        facts.model = record.model;
        facts.firmware = record.firmware;
        facts.capacity_bytes = record.size_bytes;
        facts.solid_state = record.solid_state;
        facts.link_bits_per_second = record.link_speed_bps;
    }
    #[cfg(target_os = "macos")]
    if let Drive::Named(name) = drive {
        macos::add(&mut facts, name)?;
    }
    #[cfg(target_os = "linux")]
    if let Drive::Named(name) = drive {
        linux::add(Path::new("/"), &mut facts, name);
    }
    Ok(facts)
}

fn enclosure_name(vendor: Option<String>, product: Option<String>) -> Option<String> {
    let name = [vendor, product]
        .into_iter()
        .flatten()
        .map(|part| part.trim().to_owned())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    (!name.is_empty()).then_some(name)
}

#[cfg(target_os = "macos")]
fn machine_watts() -> Option<f64> {
    crate::iokit::services(c"AppleSmartBattery")
        .first()?
        .property(c"PowerTelemetryData")?
        .as_dictionary()?
        .get("SystemLoad")?
        .as_unsigned_integer()
        .map(|milliwatts| milliwatts as f64 / 1000.0)
}

#[cfg(target_os = "linux")]
fn machine_watts() -> Option<f64> {
    linux::machine_watts(Path::new("/"))
}

#[cfg(windows)]
fn machine_watts() -> Option<f64> {
    use windows_sys::Win32::System::Power::{
        CallNtPowerInformation, SYSTEM_BATTERY_STATE, SystemBatteryState,
    };
    let mut state = SYSTEM_BATTERY_STATE::default();
    // SAFETY: the output buffer is one `SYSTEM_BATTERY_STATE` of the stated size and no input is passed.
    let status = unsafe {
        CallNtPowerInformation(
            SystemBatteryState,
            std::ptr::null(),
            0,
            std::ptr::from_mut(&mut state).cast(),
            size_of::<SYSTEM_BATTERY_STATE>() as u32,
        )
    };
    // The discharge rate of a battery is what the whole machine draws, in milliwatts and negative.
    let rate = state.Rate as i32;
    (status == 0 && state.Discharging && rate < 0).then(|| f64::from(rate.unsigned_abs()) / 1000.0)
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn machine_watts() -> Option<f64> {
    None
}

#[cfg(target_os = "macos")]
mod macos {
    use super::super::{
        drive::PlatformFacts,
        wire::{Bus, Reason},
    };
    use crate::system_inventory::external::chain_of;
    use plist::{Dictionary, Value};

    /// Adds what the I/O registry states about the whole disk `name` and the devices above it.
    pub(super) fn add(facts: &mut PlatformFacts, name: &str) -> Result<(), Reason> {
        let chain = chain_of(name).ok_or(Reason::UnmappedVolume)?;
        add_from(facts, &chain)
    }

    pub(super) fn add_from(facts: &mut PlatformFacts, chain: &[Dictionary]) -> Result<(), Reason> {
        let value = |key: &str| chain.iter().find_map(|node| node.get(key));
        let within = |dictionary: &str, key: &str| {
            chain
                .iter()
                .find_map(|node| node.get(dictionary)?.as_dictionary()?.get(key))
                .and_then(Value::as_string)
                .map(str::trim)
                .filter(|text| !text.is_empty())
        };
        let number = |key: &str| value(key).and_then(Value::as_unsigned_integer);
        let interconnect = within("Protocol Characteristics", "Physical Interconnect");
        let location = within("Protocol Characteristics", "Physical Interconnect Location");
        // A disk image is a file on another drive, not a drive.
        if location == Some("File") || interconnect == Some("Virtual Interface") {
            return Err(Reason::UnmappedVolume);
        }
        let pci = interconnect == Some("PCI-Express");
        let by_interconnect = match interconnect {
            // PCI Express outside the machine is a Thunderbolt or USB4 enclosure on a Mac.
            Some("PCI-Express") if location == Some("External") => Some(Bus::Thunderbolt),
            Some("PCI-Express" | "Apple Fabric") => Some(Bus::Nvme),
            Some("SATA" | "ATA") => Some(Bus::Sata),
            Some("USB") => Some(Bus::Usb),
            Some("Thunderbolt") => Some(Bus::Thunderbolt),
            Some("Secure Digital") => Some(Bus::Sd),
            Some(_) => Some(Bus::Other),
            None => None,
        };
        facts.bus = facts
            .bus
            .filter(|bus| *bus != Bus::Other)
            .or(by_interconnect)
            .or(facts.bus);
        facts.model = facts
            .model
            .take()
            .or_else(|| within("Device Characteristics", "Product Name").map(str::to_owned));
        facts.firmware = facts.firmware.take().or_else(|| {
            within("Device Characteristics", "Product Revision Level").map(str::to_owned)
        });
        facts.capacity_bytes = facts.capacity_bytes.or_else(|| number("Size"));
        facts.solid_state =
            facts
                .solid_state
                .or_else(|| match within("Device Characteristics", "Medium Type") {
                    Some("Solid State") => Some(true),
                    Some("Rotational") => Some(false),
                    _ => None,
                });
        if pci && let Some(status) = number("IOPCIExpressLinkStatus") {
            // The Link Status register of the PCI Express capability: speed in bits 0 to 3, width in bits 4 to 9.
            facts.pcie_gigatransfers_per_second = match status & 0xF {
                1 => Some(2.5),
                2 => Some(5.0),
                3 => Some(8.0),
                4 => Some(16.0),
                5 => Some(32.0),
                6 => Some(64.0),
                _ => None,
            };
            facts.pcie_lanes = u32::try_from((status >> 4) & 0x3F)
                .ok()
                .filter(|lanes| *lanes > 0);
        }
        if facts.bus == Some(Bus::Usb) {
            facts.usb_requested_milliamps = number("UsbPowerSinkAllocation").filter(|ma| *ma > 0);
        }
        Ok(())
    }
}

#[cfg(any(target_os = "linux", all(test, unix)))]
mod linux {
    use super::super::{drive::PlatformFacts, wire::Bus};
    use std::{
        fs,
        path::{Path, PathBuf},
    };

    const SECTOR_BYTES: u64 = 512;
    const MICRO: f64 = 1e-6;

    fn read(path: PathBuf) -> Option<String> {
        let text = fs::read_to_string(path).ok()?;
        let text = text.trim();
        (!text.is_empty()).then(|| text.to_owned())
    }

    fn number(path: PathBuf) -> Option<f64> {
        read(path)?.parse().ok()
    }

    /// Adds what sysfs under `root` states about the block device `name` and the devices above it.
    pub(super) fn add(root: &Path, facts: &mut PlatformFacts, name: &str) {
        let block = root.join("sys/class/block").join(name);
        facts.capacity_bytes = facts.capacity_bytes.or_else(|| {
            read(block.join("size"))?
                .parse::<u64>()
                .ok()?
                .checked_mul(SECTOR_BYTES)
        });
        facts.model = facts
            .model
            .take()
            .or_else(|| read(block.join("device/model")));
        facts.firmware = facts.firmware.take().or_else(|| {
            read(block.join("device/firmware_rev")).or_else(|| read(block.join("device/rev")))
        });
        facts.solid_state = facts
            .solid_state
            .or_else(|| read(block.join("queue/rotational")).map(|value| value == "0"));
        let Ok(device) = fs::canonicalize(block.join("device")) else {
            return;
        };
        let above: Vec<&Path> = device
            .ancestors()
            .take_while(|path| path.parent().is_some())
            .collect();
        if let Some(usb) = above
            .iter()
            .find(|path| path.join("idVendor").is_file() && path.join("speed").is_file())
        {
            facts.bus = Some(Bus::Usb);
            facts.link_bits_per_second = facts
                .link_bits_per_second
                .or_else(|| number(usb.join("speed")).map(|megabits| (megabits * 1e6) as u64));
            facts.usb_requested_milliamps = read(usb.join("bMaxPower"))
                .and_then(|text| text.strip_suffix("mA")?.trim().parse().ok());
            return;
        }
        if name.starts_with("nvme") {
            facts.bus = facts.bus.or(Some(Bus::Nvme));
            if let Some(pci) = above
                .iter()
                .find(|path| path.join("current_link_speed").is_file())
            {
                facts.pcie_gigatransfers_per_second = read(pci.join("current_link_speed"))
                    .and_then(|text| text.split_whitespace().next()?.parse().ok());
                facts.pcie_lanes = read(pci.join("current_link_width"))
                    .and_then(|text| text.parse().ok())
                    .filter(|lanes| *lanes > 0);
            }
        }
        let port = above.iter().find_map(|path| {
            path.file_name()?
                .to_str()?
                .strip_prefix("ata")?
                .parse::<u32>()
                .ok()
        });
        if let Some(port) = port {
            facts.bus = facts.bus.or(Some(Bus::Sata));
            facts.sata_speed = read(root.join(format!("sys/class/ata_link/link{port}/sata_spd")))
                .filter(|speed| speed.chars().next().is_some_and(|c| c.is_ascii_digit()));
        }
    }

    /// Whether `name`, or a partition of it, belongs to a btrfs file system that spans several devices. Such a mount
    /// names one of them as its source, which says nothing about where the data goes.
    pub(super) fn spans_btrfs_drives(root: &Path, name: &str) -> bool {
        let Ok(systems) = fs::read_dir(root.join("sys/fs/btrfs")) else {
            return false;
        };
        systems.flatten().any(|system| {
            let devices: Vec<String> = fs::read_dir(system.path().join("devices"))
                .map(|entries| {
                    entries
                        .flatten()
                        .map(|entry| entry.file_name().to_string_lossy().into_owned())
                        .collect()
                })
                .unwrap_or_default();
            devices.len() > 1 && devices.iter().any(|device| is_part_of(device, name))
        })
    }

    /// Whether the block device `device` is the drive `drive` or one of its partitions.
    fn is_part_of(device: &str, drive: &str) -> bool {
        device.strip_prefix(drive).is_some_and(|rest| {
            let number = if drive.ends_with(|c: char| c.is_ascii_digit()) {
                match rest.strip_prefix('p') {
                    Some(number) => number,
                    None => return rest.is_empty(),
                }
            } else {
                rest
            };
            number.bytes().all(|byte| byte.is_ascii_digit())
        })
    }

    /// What the whole machine draws: an ACPI power meter, else the discharge of its battery.
    pub(super) fn machine_watts(root: &Path) -> Option<f64> {
        let entries = |directory: &str| {
            fs::read_dir(root.join(directory))
                .into_iter()
                .flatten()
                .flatten()
                .map(|entry| entry.path())
        };
        let metered = entries("sys/class/hwmon")
            .filter(|hwmon| read(hwmon.join("name")).as_deref() == Some("power_meter"))
            .find_map(|hwmon| number(hwmon.join("power1_average")));
        if let Some(microwatts) = metered {
            return Some(microwatts * MICRO);
        }
        entries("sys/class/power_supply")
            .filter(|supply| read(supply.join("type")).as_deref() == Some("Battery"))
            .filter(|supply| read(supply.join("status")).as_deref() == Some("Discharging"))
            // A battery of a mouse or a headset is not the machine.
            .filter(|supply| read(supply.join("scope")).as_deref() != Some("Device"))
            .find_map(|supply| {
                number(supply.join("power_now"))
                    .map(|microwatts| microwatts * MICRO)
                    .or_else(|| {
                        let current = number(supply.join("current_now"))?;
                        let voltage = number(supply.join("voltage_now"))?;
                        Some((current * MICRO * voltage * MICRO).abs())
                    })
            })
    }
}

#[cfg(test)]
mod tests;
