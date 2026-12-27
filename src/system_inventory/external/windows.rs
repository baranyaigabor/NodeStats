//! External drives on Windows from `Win32_DiskDrive`, read through PowerShell.
//!
//! A drive is external when its interface is USB or its media is an external hard disk. The query states no link speed,
//! and no SSD flag, so those stay absent. The volumes come from the list of mounted volumes.

#[cfg(windows)]
use super::{Mount, Scan};
use super::{Protocol, Record};
use crate::volume_drives::Drive;
use serde_json::Value;

#[cfg(windows)]
const BUDGET_SECS: u64 = 20;
#[cfg(windows)]
const MAX_OUTPUT_BYTES: usize = 1024 * 1024;
#[cfg(windows)]
const SCRIPT: &str = "Get-CimInstance Win32_DiskDrive | Select-Object Index,Model,SerialNumber,Size,InterfaceType,MediaType,FirmwareRevision,BytesPerSector | ConvertTo-Json -Compress";

fn text(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(|text| text.trim().trim_end_matches('.').to_owned())
        .filter(|text| !text.is_empty())
}

fn number(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str()?.trim().parse().ok())
}

fn protocol_of(interface: Option<&str>, media: Option<&str>) -> Option<Protocol> {
    if interface == Some("USB") {
        Some(Protocol::Usb)
    } else if media.is_some_and(|media| media.contains("External")) {
        Some(Protocol::Other)
    } else {
        None
    }
}

/// Parses the JSON of the query: one object for one drive, an array for several. Internal drives are left out.
pub(crate) fn parse(output: &str) -> Option<Vec<Record>> {
    let document: Value = serde_json::from_str(output.trim()).ok()?;
    let items = match document {
        Value::Array(items) => items,
        object @ Value::Object(_) => vec![object],
        _ => return None,
    };
    Some(
        items
            .iter()
            .filter_map(|item| {
                let interface = item["InterfaceType"].as_str();
                let media = item["MediaType"].as_str();
                let protocol = protocol_of(interface, media)?;
                Some(Record {
                    device: number(&item["Index"])
                        .and_then(|index| u32::try_from(index).ok())
                        .map(Drive::Number),
                    protocol: Some(protocol),
                    model: text(&item["Model"]),
                    drive_serial: text(&item["SerialNumber"]),
                    size_bytes: number(&item["Size"]),
                    firmware: text(&item["FirmwareRevision"]),
                    logical_sector_bytes: number(&item["BytesPerSector"]),
                    ..Record::default()
                })
            })
            .collect(),
    )
}

#[cfg(windows)]
fn powershell() -> std::path::PathBuf {
    std::env::var_os("SystemRoot")
        .map(|root| {
            std::path::PathBuf::from(root)
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe")
        })
        .unwrap_or_else(|| "powershell.exe".into())
}

/// The mounted volumes. Which drive each one lies on is asked separately, by its disk extents.
#[cfg(windows)]
fn mounts() -> Vec<Mount> {
    sysinfo::Disks::new_with_refreshed_list()
        .list()
        .iter()
        .filter(|disk| disk.total_space() > 0)
        .map(|disk| Mount {
            point: disk.mount_point().to_string_lossy().into_owned(),
            file_system: Some(disk.file_system().to_string_lossy().to_lowercase()),
            read_only: Some(disk.is_read_only()),
            encrypted: None,
        })
        .collect()
}

/// Scans the external drives of this machine. Absent when PowerShell did not answer with a usable list.
#[cfg(windows)]
pub(crate) fn scan() -> Option<Scan> {
    let tool = powershell();
    let outcome = crate::section_command::run(
        tool.as_os_str(),
        ["-NoProfile", "-NonInteractive", "-Command", SCRIPT].map(std::ffi::OsStr::new),
        crate::section_command::Limits::new(
            std::time::Duration::from_secs(BUDGET_SECS),
            MAX_OUTPUT_BYTES,
        ),
    );
    let records = outcome
        .ok()
        .filter(|outcome| outcome.succeeded() && !outcome.truncated)
        .and_then(|outcome| parse(&String::from_utf8_lossy(&outcome.stdout)))?;
    Some(Scan {
        mounts: mounts(),
        records,
    })
}
