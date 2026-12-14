//! Windows graphics adapters from the DirectX adapter registry and the GPU performance counters.
//!
//! One bounded PowerShell query prints the adapters, the per adapter memory counters, the busy
//! engines and the per process memory as JSON. The counters name every instance after the adapter
//! LUID, so each figure belongs to exactly one adapter, and dedicated memory (on the card) is kept
//! apart from shared memory (system memory the adapter uses). The parser works on that JSON, so it
//! is tested on fixtures.

use super::model::{GpuAdapter, GpuProcess, GpuVendor, Memory, Reading};
use crate::hardware::{SourceState, SourceStatus};
use serde::Deserialize;
use std::collections::BTreeMap;

#[cfg(windows)]
use crate::hardware::powershell;
#[cfg(windows)]
use std::time::Duration;

/// The name of this source in the `sources` lists of the section.
pub(crate) const SOURCE: &str = "windows";

/// The longest the query may run.
#[cfg(windows)]
const QUERY_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_PROCESSES: usize = 64;
const MAX_ADAPTERS: usize = 8;
const MAX_ENGINE_ROWS: usize = 4096;
const MAX_PERCENT: f64 = 100.0;
const LUID_MARKER: &str = "luid_0x";
const PID_PREFIX: &str = "pid_";
const ENGINE_TYPE_MARKER: &str = "_engtype_";
const ENGINE_INDEX_MARKER: &str = "_eng_";
const ENGINE_ENCODE: &str = "videoencode";
const ENGINE_DECODE: &str = "videodecode";
const NO_ADAPTER: &str = "no graphics adapter is listed";

/// The query. It prints one JSON object.
#[cfg(windows)]
const QUERY: &str = r#"
[Console]::OutputEncoding=[Text.Encoding]::UTF8
$ErrorActionPreference='SilentlyContinue'
$adapters=@()
foreach($k in Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\DirectX'){
$p=Get-ItemProperty $k.PSPath
if($p.Description -and $null -ne $p.AdapterLuid){$adapters+=@{description=$p.Description;vendorId=$p.VendorId;deviceId=$p.DeviceId;dedicatedBytes=$p.DedicatedVideoMemory;sharedBytes=$p.SharedSystemMemory;luid=$p.AdapterLuid}}
}
$available=[bool](Get-CimClass -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine)
$memory=@(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory|ForEach-Object{@{name=$_.Name;dedicatedUsage=$_.DedicatedUsage;sharedUsage=$_.SharedUsage}})
$engines=@(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -Filter 'UtilizationPercentage > 0'|ForEach-Object{@{name=$_.Name;utilization=$_.UtilizationPercentage}})
$processes=@(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory|Where-Object{$_.DedicatedUsage -gt 0 -or $_.SharedUsage -gt 0}|Sort-Object DedicatedUsage -Descending|Select-Object -First 64|ForEach-Object{@{name=$_.Name;dedicatedUsage=$_.DedicatedUsage;sharedUsage=$_.SharedUsage}})
ConvertTo-Json -InputObject @{countersAvailable=$available;adapters=@($adapters);memory=$memory;engines=$engines;processes=$processes} -Compress -Depth 4
"#;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    #[serde(default)]
    counters_available: bool,
    #[serde(default)]
    adapters: Vec<AdapterRow>,
    #[serde(default)]
    memory: Vec<MemoryRow>,
    #[serde(default)]
    engines: Vec<EngineRow>,
    #[serde(default)]
    processes: Vec<MemoryRow>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdapterRow {
    description: String,
    vendor_id: Option<u32>,
    device_id: Option<u32>,
    dedicated_bytes: Option<u64>,
    shared_bytes: Option<u64>,
    luid: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryRow {
    name: String,
    dedicated_usage: Option<u64>,
    shared_usage: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct EngineRow {
    name: String,
    utilization: Option<f64>,
}

/// Queries the adapters and counters of this machine.
#[cfg(windows)]
pub(crate) fn read() -> Reading {
    match powershell::run_json(QUERY, QUERY_TIMEOUT) {
        Some(bytes) => parse(&bytes),
        None => Reading::nothing(SourceState::unknown(
            "the graphics query did not finish in time",
        )),
    }
}

/// Turns the JSON of the query into adapters and processes.
pub(crate) fn parse(json: &[u8]) -> Reading {
    let Ok(snapshot) = serde_json::from_slice::<Snapshot>(json) else {
        return Reading::nothing(SourceState::unknown(
            "the graphics query returned unexpected output",
        ));
    };
    let memory = memory_by_luid(&snapshot.memory);
    let engines = engine_load_by_luid(&snapshot.engines);
    let adapters: Vec<GpuAdapter> = snapshot
        .adapters
        .iter()
        .filter(|row| !snapshot.counters_available || memory.contains_key(&luid_key(row.luid)))
        .take(MAX_ADAPTERS)
        .map(|row| adapter(row, &memory, &engines, snapshot.counters_available))
        .collect();
    if adapters.is_empty() {
        return Reading::nothing(SourceState::unsupported(NO_ADAPTER));
    }
    Reading {
        processes: processes(&snapshot.processes),
        adapters,
        state: SourceState::ok(),
    }
}

fn adapter(
    row: &AdapterRow,
    memory: &BTreeMap<String, (Option<u64>, Option<u64>)>,
    engines: &BTreeMap<String, EngineLoad>,
    counters_available: bool,
) -> GpuAdapter {
    let key = luid_key(row.luid);
    let vendor_device = row
        .vendor_id
        .zip(row.device_id)
        .and_then(|(vendor, device)| {
            Some((u16::try_from(vendor).ok()?, u16::try_from(device).ok()?))
        });
    let vendor = vendor_device.map_or(GpuVendor::Other, |(vendor, _)| {
        GpuVendor::from_pci_vendor(vendor)
    });
    let mut adapter = GpuAdapter::new(format!("luid:{key}"), vendor, SOURCE);
    adapter.name = Some(row.description.clone());
    adapter.vendor_device = vendor_device;
    let (dedicated_used, shared_used) = memory.get(&key).copied().unwrap_or_default();
    let memory = Memory {
        dedicated_total_bytes: row.dedicated_bytes,
        dedicated_used_bytes: dedicated_used,
        shared_total_bytes: row.shared_bytes,
        shared_used_bytes: shared_used,
    };
    adapter.memory = (!memory.is_empty()).then_some(memory);
    if counters_available {
        let load = engines.get(&key).copied().unwrap_or_default();
        adapter.utilization_percent = Some(load.busiest);
        adapter.encoder_percent = Some(load.encoder);
        adapter.decoder_percent = Some(load.decoder);
    }
    adapter
}

fn memory_by_luid(rows: &[MemoryRow]) -> BTreeMap<String, (Option<u64>, Option<u64>)> {
    rows.iter()
        .filter_map(|row| Some((luid_of(&row.name)?, (row.dedicated_usage, row.shared_usage))))
        .collect()
}

/// The busiest engine load of an adapter, per kind of work, in percent.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct EngineLoad {
    busiest: f64,
    encoder: f64,
    decoder: f64,
}

fn engine_load_by_luid(rows: &[EngineRow]) -> BTreeMap<String, EngineLoad> {
    let mut sums: BTreeMap<(String, String, String), f64> = BTreeMap::new();
    for row in rows.iter().take(MAX_ENGINE_ROWS) {
        let (Some(luid), Some((index, kind)), Some(utilization)) = (
            luid_of(&row.name),
            engine_of(&row.name),
            row.utilization
                .filter(|value| value.is_finite() && *value >= 0.0),
        ) else {
            continue;
        };
        *sums.entry((luid, index, kind)).or_default() += utilization;
    }
    let mut loads: BTreeMap<String, EngineLoad> = BTreeMap::new();
    for ((luid, _, kind), sum) in sums {
        let sum = sum.min(MAX_PERCENT);
        let load = loads.entry(luid).or_default();
        load.busiest = load.busiest.max(sum);
        match kind.as_str() {
            ENGINE_ENCODE => load.encoder = load.encoder.max(sum),
            ENGINE_DECODE => load.decoder = load.decoder.max(sum),
            _ => {}
        }
    }
    loads
}

fn processes(rows: &[MemoryRow]) -> Vec<GpuProcess> {
    rows.iter()
        .take(MAX_PROCESSES)
        .filter_map(|row| {
            let (pid, luid) = (pid_of(&row.name)?, luid_of(&row.name)?);
            let mut process = GpuProcess::new(pid, format!("luid:{luid}"), SOURCE);
            process.dedicated_bytes = row.dedicated_usage;
            process.shared_bytes = row.shared_usage;
            process.memory_status = SourceStatus::Ok;
            Some(process)
        })
        .collect()
}

fn luid_key(luid: i64) -> String {
    let bits = luid as u64;
    format!(
        "{LUID_MARKER}{:08x}_0x{:08x}",
        bits >> 32,
        bits & 0xffff_ffff
    )
}

/// The lower-case LUID key of a counter instance name such as
/// `pid_4_luid_0x00000000_0x0000F123_phys_0_eng_0_engtype_3D`.
fn luid_of(name: &str) -> Option<String> {
    let lower = name.to_ascii_lowercase();
    let start = lower.find(LUID_MARKER)?;
    let rest = &lower[start..];
    let end = rest.find("_phys").unwrap_or(rest.len());
    let key = &rest[..end];
    let valid = key.split('_').count() == 3
        && key
            .split('_')
            .skip(1)
            .all(|part| part.starts_with("0x") && part.len() == 10);
    valid.then(|| key.to_owned())
}

fn pid_of(name: &str) -> Option<u32> {
    name.strip_prefix(PID_PREFIX)?
        .split('_')
        .next()?
        .parse()
        .ok()
}

fn engine_of(name: &str) -> Option<(String, String)> {
    let lower = name.to_ascii_lowercase();
    let index_start = lower.find(ENGINE_INDEX_MARKER)? + ENGINE_INDEX_MARKER.len();
    let kind_start = lower.find(ENGINE_TYPE_MARKER)?;
    let index = lower.get(index_start..kind_start)?.to_owned();
    let kind = lower[kind_start + ENGINE_TYPE_MARKER.len()..].to_owned();
    (!index.is_empty() && !kind.is_empty()).then_some((index, kind))
}

#[cfg(test)]
mod tests;
