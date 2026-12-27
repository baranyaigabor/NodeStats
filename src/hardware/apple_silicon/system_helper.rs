//! Root-only readings of an Apple Silicon Mac from the NodeStats system helper.
//!
//! macOS withholds the CPU and DRAM energy counters of IOReport from every process on recent
//! releases, also from root, and reports CPU cluster clocks and thermal pressure only to root.
//! Apple's `powermetrics` (which needs root) reports all of them except DRAM. The desktop app can
//! install a LaunchDaemon, the system helper, that runs only `/usr/bin/powermetrics` with fixed
//! arguments and writes its plist output to [`HELPER_FILE`], readable by everyone. No NodeStats
//! code runs as root: the agent only reads that file.
//!
//! The file is used when it exists and was written within [`FRESH_FOR`]. A file that is older, too
//! large or not a powermetrics plist counts as "installed but not reporting" and the agent keeps
//! its unprivileged behaviour. The contract is documented in `docs/spec/sections/hardware.md`.

use super::energy::{
    self, ChipEnergy, DRAM_NOT_REPORTED, DomainReading, EnergySource, MAX_PLAUSIBLE_WATTS,
};
use crate::{
    hardware::{SourceState, SourceStatus},
    metrics::{Metric, id},
};
use serde::Serialize;

/// The file the helper rewrites every few seconds.
#[cfg(target_os = "macos")]
pub(crate) const HELPER_FILE: &str = "/Library/Application Support/NodeStats Helper/power.plist";

/// How old the file may be and still count as a current reading.
#[cfg(target_os = "macos")]
pub(crate) const FRESH_FOR: std::time::Duration = std::time::Duration::from_secs(15);

/// The largest file the agent reads. A powermetrics sample of four samplers is a few KiB.
#[cfg(target_os = "macos")]
pub(crate) const MAX_FILE_BYTES: u64 = 256 * 1024;

/// The window a powermetrics sample averages over when the file does not say (`-i 1000`).
const DEFAULT_WINDOW_MS: u64 = 1000;

/// The most CPU clusters a sample keeps. Current chips have two to four.
#[cfg(target_os = "macos")]
const MAX_CLUSTERS: usize = 8;

/// The longest cluster name a sample keeps, in characters.
const MAX_CLUSTER_NAME_CHARS: usize = 32;

/// The highest clock that counts as plausible, in MHz.
const MAX_PLAUSIBLE_MHZ: f64 = 20_000.0;

const MHZ_DIGITS: i32 = 0;
const WATT_DIGITS: i32 = 3;
const SCOPE: &str = "host chip";

/// Why the CPU domain has no value while the helper is installed but its file is not current.
pub(crate) const CPU_HELPER_NOT_REPORTING: &str = "the NodeStats system helper is installed but not reporting; CPU power is unavailable until it reports again";

/// Why the command line sampler is not started or a metric is missing while the helper is installed.
#[cfg(target_os = "macos")]
pub(crate) const METRICS_HELPER_NOT_REPORTING: &str =
    "The NodeStats system helper is installed but not reporting.";

const HELPER_MISSING: &str = "the NodeStats system helper is not installed";
const HELPER_NOT_REPORTING: &str = "the NodeStats system helper is installed but not reporting";
const NO_CPU_FIGURE: &str = "the NodeStats system helper reported no CPU power";

/// The thermal pressure levels `powermetrics` names.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ThermalPressure {
    Nominal,
    Moderate,
    Heavy,
    Trapping,
    Sleeping,
}

impl ThermalPressure {
    /// Reads the `thermal_pressure` text. An unknown level is `None`, never a guess.
    pub(crate) fn parse(text: &str) -> Option<Self> {
        match text.trim().to_ascii_lowercase().as_str() {
            "nominal" => Some(Self::Nominal),
            "moderate" | "fair" => Some(Self::Moderate),
            "heavy" | "serious" => Some(Self::Heavy),
            "trapping" | "critical" => Some(Self::Trapping),
            "sleeping" => Some(Self::Sleeping),
            _ => None,
        }
    }
}

/// The clock of one CPU cluster.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ClusterClock {
    /// The name `powermetrics` gives, for example `P0-Cluster`.
    pub(crate) name: String,
    pub(crate) mhz: f64,
}

/// One powermetrics sample. A figure the file did not contain is `None` or empty.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct PowerSample {
    pub(crate) cpu_watts: Option<f64>,
    pub(crate) gpu_watts: Option<f64>,
    pub(crate) ane_watts: Option<f64>,
    pub(crate) window_ms: Option<u64>,
    pub(crate) clusters: Vec<ClusterClock>,
    /// The clock of all cores, weighted by the time each core was active.
    pub(crate) average_mhz: Option<f64>,
    pub(crate) thermal_pressure: Option<ThermalPressure>,
    /// The clock of each graphics performance state, `P1` first, from `gpu.dvfm_states`. Empty when
    /// the table is absent or has an implausible entry, because a shifted list would name the wrong state.
    pub(crate) gpu_clocks: Vec<u32>,
}

/// What the helper file says right now.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Helper {
    /// There is no helper file: the helper is not installed.
    Missing,
    /// The file exists but is old, too large or unreadable. The text says which.
    NotReporting(&'static str),
    /// A current sample.
    Fresh(PowerSample),
}

impl Helper {
    /// The state of the `powermetrics` source.
    pub(crate) fn state(&self) -> SourceState {
        match self {
            Self::Missing => SourceState::unsupported(HELPER_MISSING),
            Self::NotReporting(detail) => {
                SourceState::unknown(format!("{HELPER_NOT_REPORTING}: {detail}"))
            }
            Self::Fresh(_) => SourceState::ok(),
        }
    }

    /// The thermal pressure, only from a current sample.
    pub(crate) fn thermal_pressure(&self) -> Option<ThermalPressure> {
        match self {
            Self::Fresh(sample) => sample.thermal_pressure,
            _ => None,
        }
    }
}

/// Combines the IOReport reading with the helper.
///
/// A current helper sample supplies CPU and ANE power, and GPU power where IOReport has none. DRAM
/// stays as IOReport read it, which is `unsupported` where its counter does not advance. Without a
/// current sample the IOReport reading is kept, and the reason of a withheld CPU says whether the
/// helper is missing or not reporting.
pub(crate) fn merge(ioreport: Option<ChipEnergy>, helper: &Helper) -> Option<ChipEnergy> {
    match helper {
        Helper::Fresh(sample) if sample.has_power() => Some(with_sample(ioreport, sample)),
        Helper::Fresh(_) => ioreport,
        Helper::NotReporting(_) => ioreport.map(|mut energy| {
            if energy.cpu.status == SourceStatus::Denied {
                energy.cpu.reason = Some(CPU_HELPER_NOT_REPORTING.to_owned());
            }
            energy
        }),
        Helper::Missing => ioreport,
    }
}

impl PowerSample {
    fn has_power(&self) -> bool {
        self.cpu_watts.is_some() || self.gpu_watts.is_some() || self.ane_watts.is_some()
    }
}

fn with_sample(ioreport: Option<ChipEnergy>, sample: &PowerSample) -> ChipEnergy {
    let mut energy = ioreport.unwrap_or_else(|| ChipEnergy {
        window_ms: sample.window_ms.unwrap_or(DEFAULT_WINDOW_MS),
        cpu: DomainReading::without_value(SourceState::unknown(NO_CPU_FIGURE)),
        gpu: DomainReading::without_value(SourceState::unknown(
            "the NodeStats system helper reported no GPU power",
        )),
        ane: DomainReading::without_value(SourceState::unknown(
            "the NodeStats system helper reported no Neural Engine power",
        )),
        dram: DomainReading::without_value(SourceState::unsupported(DRAM_NOT_REPORTED)),
        combined_watts: None,
    });
    match reading(sample.cpu_watts) {
        Some(cpu) => energy.cpu = cpu,
        None if !energy.cpu.is_ok() => {
            energy.cpu = DomainReading::without_value(SourceState::unknown(NO_CPU_FIGURE));
        }
        None => {}
    }
    if let Some(ane) = reading(sample.ane_watts) {
        energy.ane = ane;
    }
    if !energy.gpu.is_ok()
        && let Some(gpu) = reading(sample.gpu_watts)
    {
        energy.gpu = gpu;
    }
    if energy.dram.status == SourceStatus::Denied {
        energy.dram = DomainReading::without_value(SourceState::unsupported(DRAM_NOT_REPORTED));
    }
    energy.combined_watts = energy::combined(&energy.cpu, &energy.gpu, &energy.ane);
    energy
}

fn plausible_watts(watts: Option<f64>) -> Option<f64> {
    watts.filter(|watts| watts.is_finite() && (0.0..=MAX_PLAUSIBLE_WATTS).contains(watts))
}

fn reading(watts: Option<f64>) -> Option<DomainReading> {
    plausible_watts(watts).map(|watts| DomainReading::measured(watts, EnergySource::Powermetrics))
}

fn plausible_mhz(mhz: f64) -> Option<f64> {
    (mhz.is_finite() && mhz > 0.0 && mhz <= MAX_PLAUSIBLE_MHZ).then_some(mhz)
}

/// The metric key segment of a cluster name: lower case ASCII letters and digits, other runs as `_`.
pub(crate) fn cluster_key(name: &str) -> String {
    let mut key = String::new();
    for character in name.chars().take(MAX_CLUSTER_NAME_CHARS) {
        if character.is_ascii_alphanumeric() {
            key.push(character.to_ascii_lowercase());
        } else if !key.is_empty() && !key.ends_with('_') {
            key.push('_');
        }
    }
    key.trim_end_matches('_').to_owned()
}

/// The metrics of a current sample: chip power (`power.soc.*`, the keys of the command line
/// sampler), the clock of every CPU cluster and the activity weighted average clock.
pub(crate) fn metrics(sample: &PowerSample) -> Vec<Metric> {
    let mut metrics = Vec::new();
    let power = [
        ("CPU Power", sample.cpu_watts),
        ("GPU Power", sample.gpu_watts),
        ("ANE Power", sample.ane_watts),
    ];
    for (label, watts) in power {
        if let Some(watts) = plausible_watts(watts) {
            metrics.push(power_metric(label, watts));
        }
    }
    let parts: Option<Vec<f64>> = power
        .iter()
        .map(|(_, watts)| plausible_watts(*watts))
        .collect();
    if let Some(parts) = parts {
        metrics.push(power_metric(
            "Combined Power (CPU + GPU + ANE)",
            parts.iter().sum(),
        ));
    }
    for cluster in &sample.clusters {
        let key = cluster_key(&cluster.name);
        if key.is_empty() || key == "average" || key.bytes().all(|byte| byte.is_ascii_digit()) {
            continue;
        }
        metrics.push(Metric::new(
            format!("cpu.frequency.{key}"),
            format!("{} clock", cluster.name),
            "cpu",
            "MHz",
            crate::hardware::round(cluster.mhz, MHZ_DIGITS),
            SCOPE,
        ));
    }
    if let Some(mhz) = sample.average_mhz {
        metrics.push(Metric::new(
            "cpu.frequency.average",
            "Average CPU clock",
            "cpu",
            "MHz",
            crate::hardware::round(mhz, MHZ_DIGITS),
            SCOPE,
        ));
    }
    metrics
}

fn power_metric(label: &str, watts: f64) -> Metric {
    Metric::new(
        format!("power.soc.{}", id(label)),
        label,
        "power",
        "W",
        crate::hardware::round(watts, WATT_DIGITS),
        SCOPE,
    )
}

/// One core of a cluster as `powermetrics` reports it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Core {
    pub(crate) mhz: Option<f64>,
    /// The share of the window the core was active, 0 to 1. `None` when the file gives no ratio.
    pub(crate) active: Option<f64>,
}

/// The clock of a cluster: its own figure, or the activity weighted clock of its cores.
pub(crate) fn cluster_mhz(own: Option<f64>, cores: &[Core]) -> Option<f64> {
    own.and_then(plausible_mhz).or_else(|| weighted_mhz(cores))
}

/// The clock of `cores` weighted by the time each was active. When no core was active, or no core
/// gives a ratio, the plain mean of the clocks.
pub(crate) fn weighted_mhz(cores: &[Core]) -> Option<f64> {
    let clocked: Vec<(f64, Option<f64>)> = cores
        .iter()
        .filter_map(|core| {
            core.mhz
                .and_then(plausible_mhz)
                .map(|mhz| (mhz, core.active))
        })
        .collect();
    if clocked.is_empty() {
        return None;
    }
    let weight: f64 = clocked.iter().filter_map(|(_, active)| *active).sum();
    if weight > 0.0 {
        let weighted: f64 = clocked
            .iter()
            .map(|(mhz, active)| mhz * active.unwrap_or(0.0))
            .sum();
        return Some(weighted / weight);
    }
    Some(clocked.iter().map(|(mhz, _)| mhz).sum::<f64>() / clocked.len() as f64)
}

/// The active share of a core from its `idle_ratio`, or its `down_ratio` when the idle ratio is
/// missing. A ratio outside 0 to 1 is ignored.
pub(crate) fn active_share(idle_ratio: Option<f64>, down_ratio: Option<f64>) -> Option<f64> {
    idle_ratio
        .or(down_ratio)
        .filter(|ratio| ratio.is_finite() && (0.0..=1.0).contains(ratio))
        .map(|ratio| 1.0 - ratio)
}

/// Bounds a cluster name to printable characters.
#[cfg(target_os = "macos")]
fn bounded_name(name: &str) -> String {
    name.chars()
        .filter(|character| !character.is_control())
        .take(MAX_CLUSTER_NAME_CHARS)
        .collect::<String>()
        .trim()
        .to_owned()
}

#[cfg(target_os = "macos")]
pub(crate) use file::read_current;
#[cfg(all(test, target_os = "macos"))]
pub(crate) use file::{parse, read};

#[cfg(target_os = "macos")]
mod file {
    use super::{
        ClusterClock, Core, FRESH_FOR, HELPER_FILE, Helper, MAX_CLUSTERS, MAX_FILE_BYTES,
        PowerSample, ThermalPressure, active_share, bounded_name, cluster_mhz, weighted_mhz,
    };
    use plist::{Dictionary, Value};
    use std::{
        fs::File,
        io::{self, Read},
        path::Path,
        time::SystemTime,
    };

    const PROCESSOR: &str = "processor";
    const GPU: &str = "gpu";
    const DVFM_STATES: &str = "dvfm_states";
    const NANOS_PER_MILLI: u64 = 1_000_000;
    const MILLIWATTS_PER_WATT: f64 = 1000.0;
    const HERTZ_PER_MEGAHERTZ: f64 = 1_000_000.0;

    /// Reads the helper file of this Mac.
    pub(crate) fn read_current() -> Helper {
        read(Path::new(HELPER_FILE), SystemTime::now())
    }

    /// Reads the helper file at `path` as of `now`.
    pub(crate) fn read(path: &Path, now: SystemTime) -> Helper {
        let metadata = match path.metadata() {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Helper::Missing,
            Err(_) => return Helper::NotReporting("its output file cannot be read"),
        };
        if !metadata.is_file() {
            return Helper::NotReporting("its output is not a file");
        }
        let Ok(modified) = metadata.modified() else {
            return Helper::NotReporting("its output file has no modification time");
        };
        // A time slightly in the future (a clock that moved back) still counts as current.
        let age = now.duration_since(modified).unwrap_or_default();
        if age > FRESH_FOR {
            return Helper::NotReporting("its output file is older than 15 seconds");
        }
        let Ok(file) = File::open(path) else {
            return Helper::NotReporting("its output file cannot be read");
        };
        let mut bytes = Vec::new();
        if file
            .take(MAX_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .is_err()
        {
            return Helper::NotReporting("its output file cannot be read");
        }
        if bytes.len() as u64 > MAX_FILE_BYTES {
            return Helper::NotReporting("its output file is too large");
        }
        match parse(&bytes) {
            Some(sample) => Helper::Fresh(sample),
            None => Helper::NotReporting("its output file is not a powermetrics sample"),
        }
    }

    /// Parses the plist that `powermetrics -f plist` writes. `None` when it is not a plist or holds
    /// none of the figures the agent uses.
    pub(crate) fn parse(bytes: &[u8]) -> Option<PowerSample> {
        let end = bytes
            .iter()
            .rposition(|byte| *byte != 0 && !byte.is_ascii_whitespace())
            .map_or(0, |last| last + 1);
        let value = Value::from_reader_xml(&bytes[..end]).ok()?;
        let top = value.as_dictionary()?;
        let processor = top.get(PROCESSOR).and_then(Value::as_dictionary);
        let figure = |key: &str| {
            processor
                .and_then(|dictionary| number(dictionary, key))
                .or_else(|| number(top, key))
        };
        let watts = |key: &str| figure(key).map(|milliwatts| milliwatts / MILLIWATTS_PER_WATT);
        let (clusters, cores) = processor.map(clusters).unwrap_or_default();
        let sample = PowerSample {
            gpu_clocks: gpu_clocks(top),
            cpu_watts: watts("cpu_power"),
            gpu_watts: watts("gpu_power"),
            ane_watts: watts("ane_power"),
            window_ms: top
                .get("elapsed_ns")
                .and_then(Value::as_unsigned_integer)
                .map(|nanos| nanos / NANOS_PER_MILLI)
                .filter(|millis| *millis > 0),
            average_mhz: weighted_mhz(&cores),
            clusters,
            thermal_pressure: top
                .get("thermal_pressure")
                .and_then(Value::as_string)
                .and_then(ThermalPressure::parse),
        };
        let any = sample.has_power()
            || !sample.clusters.is_empty()
            || sample.average_mhz.is_some()
            || sample.thermal_pressure.is_some()
            || !sample.gpu_clocks.is_empty();
        any.then_some(sample)
    }

    /// The graphics clocks of `gpu.dvfm_states` in the order of the states. One implausible or missing
    /// entry drops the whole table, because the states are named by their position.
    fn gpu_clocks(top: &Dictionary) -> Vec<u32> {
        top.get(GPU)
            .and_then(Value::as_dictionary)
            .and_then(|gpu| gpu.get(DVFM_STATES))
            .and_then(Value::as_array)
            .and_then(|states| {
                states
                    .iter()
                    .map(|state| {
                        state
                            .as_dictionary()
                            .and_then(|state| number(state, "freq"))
                            .and_then(crate::hardware::apple_silicon::clocks::plausible_mhz)
                    })
                    .collect::<Option<Vec<u32>>>()
            })
            .unwrap_or_default()
    }

    /// The clusters of the `processor` dictionary and every core of them.
    fn clusters(processor: &Dictionary) -> (Vec<ClusterClock>, Vec<Core>) {
        let mut clocks = Vec::new();
        let mut all_cores = Vec::new();
        let entries = processor
            .get("clusters")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        for cluster in entries
            .iter()
            .filter_map(Value::as_dictionary)
            .take(MAX_CLUSTERS)
        {
            let cores: Vec<Core> = cluster
                .get("cpus")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default()
                .iter()
                .filter_map(Value::as_dictionary)
                .map(|cpu| Core {
                    mhz: number(cpu, "freq_hz").map(|hertz| hertz / HERTZ_PER_MEGAHERTZ),
                    active: active_share(number(cpu, "idle_ratio"), number(cpu, "down_ratio")),
                })
                .collect();
            let own = number(cluster, "freq_hz").map(|hertz| hertz / HERTZ_PER_MEGAHERTZ);
            let name = cluster
                .get("name")
                .and_then(Value::as_string)
                .map(bounded_name)
                .filter(|name| !name.is_empty());
            if let (Some(name), Some(mhz)) = (name, cluster_mhz(own, &cores)) {
                clocks.push(ClusterClock { name, mhz });
            }
            all_cores.extend(cores);
        }
        (clocks, all_cores)
    }

    fn number(dictionary: &Dictionary, key: &str) -> Option<f64> {
        match dictionary.get(key)? {
            Value::Real(real) => Some(*real),
            Value::Integer(integer) => integer
                .as_signed()
                .map(|value| value as f64)
                .or_else(|| integer.as_unsigned().map(|value| value as f64)),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests;
