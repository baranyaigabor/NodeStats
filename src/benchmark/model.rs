//! The wire types, settings and limits of the benchmark.

use super::{
    network::{
        settings::{MAX_PHASE_BYTES, MIN_PHASE_BYTES},
        wire::NetworkReport,
    },
    safety::StopReason,
    stability::StabilityReport,
    storage::wire::{Preset, StorageReport},
    stress::StressReport,
    verify::Verification,
};
use serde::{Deserialize, Serialize};
use std::{fmt, time::Duration};

/// The longest the network speed test runs, over every server it attempts: at most 60 seconds.
pub(crate) const NETWORK_BUDGET: Duration = Duration::from_secs(60);
/// The version line of the network speed test on the public list. Results of the earlier version lines stay readable
/// and are never compared with these.
pub(crate) const NETWORK_TEST_VERSION: &str = "net-2";

/// The version of the standard test definitions. Results are only comparable within one version,
/// so any change to the work a case does, its sizes or its metrics must raise it.
pub(crate) const TEST_VERSION: &str = "1";
/// The version line of the sustained load test. It is never compared with the standard line.
pub(crate) const STRESS_TEST_VERSION: &str = "stress-1";
/// The version line of the stability check. It is never compared with the other lines.
pub(crate) const STABILITY_TEST_VERSION: &str = "stability-1";
/// The version line of the storage test, the disk test on a chosen volume. Its figures never compare with the
/// standard test, with `volume-1` of earlier agents or with another volume: the comparison also checks the volume key.
pub(crate) const VOLUME_TEST_VERSION: &str = "volume-2";
/// Random writes of the volume test, each one block of [`RANDOM_WRITE_BYTES`] flushed to the drive before the next.
pub(crate) const VOLUME_RANDOM_WRITES: u32 = 512;
pub(crate) const RANDOM_WRITE_BYTES: u64 = BLOCK_ALIGNMENT;
/// The file size of the volume test when the request names none: the largest disk size the agent accepts.
pub(crate) const VOLUME_DEFAULT_DISK_BYTES: u64 = DEFAULT_MAX_DISK_BYTES;
/// Version of the report payload.
pub(crate) const REPORT_VERSION: u8 = 1;
/// The alignment direct I/O needs for buffers, offsets and sizes.
pub(crate) const BLOCK_ALIGNMENT: u64 = 4096;
/// The size of one random read of the disk case.
pub(crate) const RANDOM_READ_BYTES: u64 = BLOCK_ALIGNMENT;

const MIB: u64 = 1 << 20;
const METRIC_DECIMALS: u32 = 3;
const METRIC_SCALE: f64 = 10_u32.pow(METRIC_DECIMALS) as f64;
const STANDARD_CPU_ITERATIONS: u64 = 150_000_000;
const STANDARD_MEMORY_BYTES: u64 = 128 * MIB;
const STANDARD_DISK_BYTES: u64 = 128 * MIB;
const STANDARD_BLOCK_BYTES: u64 = MIB;
const STANDARD_RANDOM_READS: u32 = 2048;
const MAX_CPU_ITERATIONS: u64 = 4_000_000_000;
const MIN_MEMORY_BYTES: u64 = MIB;
const MAX_BLOCK_BYTES: u64 = 16 * MIB;
const MAX_RANDOM_READS: u32 = 100_000;
const DEFAULT_MAX_DURATION: Duration = Duration::from_secs(120);
const DEFAULT_MAX_THREADS: u32 = 8;
const DEFAULT_MAX_MEMORY_BYTES: u64 = 512 * MIB;
const DEFAULT_MAX_DISK_BYTES: u64 = 1024 * MIB;
const DEFAULT_RESERVED_FREE_BYTES: u64 = 1024 * MIB;
const MEMORY_SHARE_DIVISOR: u64 = 4;
const MAX_STRESS_THREADS: u32 = 64;
const DEFAULT_MAX_STRESS_DURATION: Duration = Duration::from_secs(30 * 60);
const DEFAULT_MIN_LOAD_SECONDS: u32 = 10;
const DEFAULT_COOL_DOWN: Duration = Duration::from_secs(5 * 60);
const DEFAULT_MIN_REST: Duration = Duration::from_secs(10 * 60);
const DEFAULT_RESERVED_MEMORY_BYTES: u64 = 512 * MIB;
const DEFAULT_TEMPERATURE_LIMIT_CELSIUS: f32 = 95.0;
const STABILITY_DEFAULT_SECONDS: u32 = 300;
const SLACK: Duration = Duration::from_secs(30);
const STRESS_DEFAULT_SECONDS: u32 = 300;
const DEFAULT_SUSTAINED_BYTES: u64 = 32 * 1024 * MIB;
const MIN_SUSTAINED_BYTES: u64 = 1024 * MIB;
const MAX_SUSTAINED_BYTES: u64 = 128 * 1024 * MIB;
const SUSTAINED_BUDGET: Duration = Duration::from_secs(600);

/// A kind of test.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CaseKind {
    Cpu,
    Memory,
    Disk,
}

impl CaseKind {
    /// Every test, in the order a run executes them.
    pub(crate) const ALL: [Self; 3] = [Self::Cpu, Self::Memory, Self::Disk];

    /// The lower-case name used on the command line.
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Cpu => "cpu",
            Self::Memory => "memory",
            Self::Disk => "disk",
        }
    }
}

/// What a run measures. The standard mode is the fixed test results are compared with, the stress
/// mode holds a sustained load and the stability mode verifies that the results stay correct.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RunMode {
    #[default]
    Standard,
    Stress,
    Stability,
    /// The network speed test: ping, jitter, download and upload of a host. It has no cases.
    Network,
}

impl RunMode {
    /// The lower-case name used on the command line.
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::Stress => "stress",
            Self::Stability => "stability",
            Self::Network => "network",
        }
    }

    /// Whether this is the standard mode. The standard mode leaves the new settings out of a
    /// report, so its reports keep the shape every earlier result had.
    pub(crate) const fn is_standard(&self) -> bool {
        matches!(self, Self::Standard)
    }

    /// Whether this is a sustained load mode, which needs the machine to rest between two runs. The standard and
    /// the network mode need no rest.
    pub(crate) const fn is_load(self) -> bool {
        matches!(self, Self::Stress | Self::Stability)
    }

    /// The version line of the results of this mode.
    pub(crate) const fn test_version(self) -> &'static str {
        match self {
            Self::Standard => TEST_VERSION,
            Self::Stress => STRESS_TEST_VERSION,
            Self::Stability => STABILITY_TEST_VERSION,
            Self::Network => NETWORK_TEST_VERSION,
        }
    }
}

/// A load a stress or stability run applies. Every selected workload runs at the same time.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Workload {
    Cpu,
    Memory,
    Disk,
    /// The processor and the memory together, the realistic worst case for heat.
    Combined,
}

impl Workload {
    /// The lower-case name used on the command line.
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Cpu => "cpu",
            Self::Memory => "memory",
            Self::Disk => "disk",
            Self::Combined => "combined",
        }
    }

    /// The tests this workload exercises.
    pub(crate) const fn cases(self) -> &'static [CaseKind] {
        match self {
            Self::Cpu => &[CaseKind::Cpu],
            Self::Memory => &[CaseKind::Memory],
            Self::Disk => &[CaseKind::Disk],
            Self::Combined => &[CaseKind::Cpu, CaseKind::Memory],
        }
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

/// What a run does. The standard settings are the ones results are meant to be compared with.
///
/// The load settings (`duration_seconds`, `workloads`, `verify_results`, `allow_on_battery`) only
/// exist in the stress and stability modes and are left out of a standard report.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Settings {
    #[serde(default, skip_serializing_if = "RunMode::is_standard")]
    pub mode: RunMode,
    pub cases: Vec<CaseKind>,
    pub cpu_iterations: u64,
    pub threads: u32,
    pub memory_bytes: u64,
    pub disk_bytes: u64,
    pub block_bytes: u64,
    pub random_reads: u32,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub duration_seconds: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workloads: Vec<Workload>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub verify_results: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub allow_on_battery: bool,
    /// The key of the mounted volume the disk test writes to. Only the standard mode with the disk test alone
    /// may name one, and the agent resolves it itself. Absent on every other run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume: Option<String>,
    /// The most bytes one phase of a network speed test moves. A request may lower the machine's limit, never raise it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_phase_bytes: Option<u64>,
    /// How much the storage test writes. Only a run with a volume has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<Preset>,
    /// The most a sustained storage test writes, when the request names it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sustained_bytes: Option<u64>,
}

impl Settings {
    /// The fixed standard test for a host that allows `limits`.
    pub(crate) fn standard(limits: &Limits) -> Self {
        Self {
            mode: RunMode::Standard,
            cases: CaseKind::ALL.to_vec(),
            cpu_iterations: STANDARD_CPU_ITERATIONS,
            threads: limits.max_threads,
            memory_bytes: STANDARD_MEMORY_BYTES.min(limits.max_memory_bytes),
            disk_bytes: STANDARD_DISK_BYTES.min(limits.max_disk_bytes),
            block_bytes: STANDARD_BLOCK_BYTES,
            random_reads: STANDARD_RANDOM_READS,
            duration_seconds: 0,
            workloads: Vec::new(),
            verify_results: false,
            allow_on_battery: false,
            volume: None,
            max_phase_bytes: None,
            preset: None,
            sustained_bytes: None,
        }
    }

    /// The network speed test, with the phase limit the run asked for, if it asked for one. It has no cases and no
    /// workloads, and the other settings keep the values of the standard test that the report never shows for it.
    pub(crate) fn network(limits: &Limits, max_phase_bytes: Option<u64>) -> Self {
        Self {
            mode: RunMode::Network,
            cases: Vec::new(),
            max_phase_bytes,
            ..Self::standard(limits)
        }
    }

    /// The disk test on the volume `key`: the largest file the agent accepts, nothing else.
    pub(crate) fn volume(limits: &Limits, key: &str) -> Self {
        Self {
            cases: vec![CaseKind::Disk],
            disk_bytes: VOLUME_DEFAULT_DISK_BYTES.min(limits.max_disk_bytes),
            volume: Some(key.to_owned()),
            preset: Some(Preset::Quick),
            ..Self::standard(limits)
        }
    }

    /// The version line of the results these settings produce.
    pub(crate) fn test_version(&self) -> &'static str {
        if self.volume.is_some() {
            VOLUME_TEST_VERSION
        } else {
            self.mode.test_version()
        }
    }

    /// The default sustained load test: the processor and the memory together on every logical
    /// core but one, for five minutes.
    pub(crate) fn stress(limits: &Limits) -> Self {
        Self {
            mode: RunMode::Stress,
            threads: limits.default_stress_threads(),
            duration_seconds: STRESS_DEFAULT_SECONDS,
            workloads: vec![Workload::Combined],
            ..Self::standard(limits)
        }
        .normalized()
    }

    /// The default stability check: the processor, the memory and the disk verified for five minutes.
    pub(crate) fn stability(limits: &Limits) -> Self {
        Self {
            mode: RunMode::Stability,
            threads: limits.default_stress_threads(),
            memory_bytes: limits.max_memory_bytes,
            duration_seconds: STABILITY_DEFAULT_SECONDS,
            workloads: vec![Workload::Cpu, Workload::Memory, Workload::Disk],
            verify_results: true,
            ..Self::standard(limits)
        }
        .normalized()
    }

    /// The settings with `cases` derived from the workloads, so the report states what the load
    /// really exercised. The standard mode is returned unchanged.
    pub(crate) fn normalized(mut self) -> Self {
        if !self.mode.is_standard() {
            let mut cases: Vec<CaseKind> = self
                .workloads
                .iter()
                .flat_map(|workload| workload.cases().iter().copied())
                .collect();
            cases.sort();
            cases.dedup();
            self.cases = cases;
        }
        self
    }

    /// Whether `case` is exercised by a stress or stability run.
    pub(crate) fn exercises(&self, case: CaseKind) -> bool {
        self.cases.contains(&case)
    }

    /// Refuses settings that are malformed or exceed the limits. Nothing is silently clamped.
    pub(crate) fn validate(&self, limits: &Limits) -> Result<(), SettingsError> {
        if self.mode == RunMode::Network {
            return self.validate_network();
        }
        if self.max_phase_bytes.is_some() {
            return Err(SettingsError::NetworkMode);
        }
        if let Some(key) = &self.volume {
            self.validate_volume(key)?;
        }
        self.validate_storage(limits)?;
        if self.mode.is_standard() {
            self.validate_standard(limits)
        } else {
            self.validate_load(limits)
        }
    }

    /// A network run takes an optional phase limit, and nothing else.
    fn validate_network(&self) -> Result<(), SettingsError> {
        if let Some(bytes) = self.max_phase_bytes
            && !(MIN_PHASE_BYTES..=MAX_PHASE_BYTES).contains(&bytes)
        {
            return Err(SettingsError::NetworkBytes);
        }
        let stray = !self.cases.is_empty()
            || !self.workloads.is_empty()
            || self.volume.is_some()
            || self.duration_seconds != 0
            || self.verify_results
            || self.allow_on_battery;
        if stray {
            return Err(SettingsError::NetworkOnly);
        }
        Ok(())
    }

    /// A volume test is the disk test alone, in the standard mode, on a key the agent can resolve.
    fn validate_volume(&self, key: &str) -> Result<(), SettingsError> {
        if !self.mode.is_standard() {
            return Err(SettingsError::VolumeMode);
        }
        if !is_volume_key(key) {
            return Err(SettingsError::VolumeKey);
        }
        if self.cases != [CaseKind::Disk] {
            return Err(SettingsError::VolumeCases);
        }
        Ok(())
    }

    /// The presets of the storage test need a volume, and a write limit needs the sustained preset.
    fn validate_storage(&self, limits: &Limits) -> Result<(), SettingsError> {
        if self.volume.is_none() && (self.preset.is_some() || self.sustained_bytes.is_some()) {
            return Err(SettingsError::StorageVolume);
        }
        let Some(bytes) = self.sustained_bytes else {
            return Ok(());
        };
        if self.preset != Some(Preset::Sustained) {
            return Err(SettingsError::SustainedPreset);
        }
        if !(limits.min_sustained_bytes..=limits.max_sustained_bytes).contains(&bytes) {
            return Err(SettingsError::SustainedBytes(
                limits.min_sustained_bytes,
                limits.max_sustained_bytes,
            ));
        }
        Ok(())
    }

    fn validate_standard(&self, limits: &Limits) -> Result<(), SettingsError> {
        if self.cases.is_empty() {
            return Err(SettingsError::NoCases);
        }
        let mut unique = self.cases.clone();
        unique.sort();
        unique.dedup();
        if unique.len() != self.cases.len() {
            return Err(SettingsError::DuplicateCase);
        }
        if self.threads == 0 || self.threads > limits.max_threads {
            return Err(SettingsError::Threads(limits.max_threads));
        }
        if self.cpu_iterations == 0 || self.cpu_iterations > MAX_CPU_ITERATIONS {
            return Err(SettingsError::CpuIterations(MAX_CPU_ITERATIONS));
        }
        if self.memory_bytes < MIN_MEMORY_BYTES || self.memory_bytes > limits.max_memory_bytes {
            return Err(SettingsError::Memory(limits.max_memory_bytes));
        }
        self.validate_disk(limits)
    }

    fn validate_load(&self, limits: &Limits) -> Result<(), SettingsError> {
        let longest = limits.max_stress_duration.as_secs();
        let duration = u64::from(self.duration_seconds);
        if duration < u64::from(limits.min_load_seconds) || duration > longest {
            return Err(SettingsError::Duration {
                min: limits.min_load_seconds,
                max: longest,
            });
        }
        if self.workloads.is_empty() {
            return Err(SettingsError::NoWorkloads);
        }
        let mut unique = self.workloads.clone();
        unique.sort();
        unique.dedup();
        if unique.len() != self.workloads.len() {
            return Err(SettingsError::DuplicateWorkload);
        }
        if self.threads == 0 || self.threads > limits.max_stress_threads {
            return Err(SettingsError::Threads(limits.max_stress_threads));
        }
        if self.exercises(CaseKind::Memory)
            && (self.memory_bytes < MIN_MEMORY_BYTES || self.memory_bytes > limits.max_memory_bytes)
        {
            return Err(SettingsError::Memory(limits.max_memory_bytes));
        }
        if self.exercises(CaseKind::Disk) {
            self.validate_disk(limits)?;
        }
        Ok(())
    }

    fn validate_disk(&self, limits: &Limits) -> Result<(), SettingsError> {
        let block_ok = self.block_bytes >= BLOCK_ALIGNMENT
            && self.block_bytes <= MAX_BLOCK_BYTES
            && self.block_bytes.is_multiple_of(BLOCK_ALIGNMENT);
        if !block_ok {
            return Err(SettingsError::Block);
        }
        if self.disk_bytes < self.block_bytes
            || !self.disk_bytes.is_multiple_of(self.block_bytes)
            || self.disk_bytes > limits.max_disk_bytes
        {
            return Err(SettingsError::Disk(limits.max_disk_bytes));
        }
        if self.random_reads > MAX_RANDOM_READS {
            return Err(SettingsError::RandomReads(MAX_RANDOM_READS));
        }
        Ok(())
    }
}

/// The resource budget of one run.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Limits {
    /// The whole standard run is stopped when it takes longer.
    pub max_duration: Duration,
    pub max_threads: u32,
    pub max_memory_bytes: u64,
    pub max_disk_bytes: u64,
    /// The free space that must remain on the volume after the disk test file is written.
    pub reserved_free_bytes: u64,
    /// The most worker threads of a stress or stability run.
    pub max_stress_threads: u32,
    /// The longest load phase of a stress or stability run.
    pub max_stress_duration: Duration,
    /// The shortest load phase of a stress or stability run.
    pub min_load_seconds: u32,
    /// The longest cool-down phase after a stress run.
    pub cool_down: Duration,
    /// The time that must pass between the end of one stress run and the start of the next.
    pub min_rest: Duration,
    /// The available memory below which a load run stops.
    pub reserved_memory_bytes: u64,
    /// The temperature of a processor or system sensor above which a load run stops.
    pub temperature_limit_celsius: f32,
    /// What a sustained storage test writes at most when the request names no limit.
    pub default_sustained_bytes: u64,
    /// The smallest and the largest write limit a request may name.
    pub min_sustained_bytes: u64,
    pub max_sustained_bytes: u64,
}

impl Limits {
    /// The limits of a host with `logical_cores` and `available_memory` bytes of free memory.
    pub(crate) fn for_host(logical_cores: u32, available_memory: u64) -> Self {
        Self {
            max_duration: DEFAULT_MAX_DURATION,
            max_threads: logical_cores.clamp(1, DEFAULT_MAX_THREADS),
            max_memory_bytes: DEFAULT_MAX_MEMORY_BYTES
                .min(available_memory / MEMORY_SHARE_DIVISOR)
                .max(MIN_MEMORY_BYTES),
            max_disk_bytes: DEFAULT_MAX_DISK_BYTES,
            reserved_free_bytes: DEFAULT_RESERVED_FREE_BYTES,
            max_stress_threads: logical_cores.clamp(1, MAX_STRESS_THREADS),
            max_stress_duration: DEFAULT_MAX_STRESS_DURATION,
            min_load_seconds: DEFAULT_MIN_LOAD_SECONDS,
            cool_down: DEFAULT_COOL_DOWN,
            min_rest: DEFAULT_MIN_REST,
            reserved_memory_bytes: DEFAULT_RESERVED_MEMORY_BYTES,
            temperature_limit_celsius: DEFAULT_TEMPERATURE_LIMIT_CELSIUS,
            default_sustained_bytes: DEFAULT_SUSTAINED_BYTES,
            min_sustained_bytes: MIN_SUSTAINED_BYTES,
            max_sustained_bytes: MAX_SUSTAINED_BYTES,
        }
    }

    /// Every logical core but one, so the machine stays usable during a load run.
    pub(crate) fn default_stress_threads(&self) -> u32 {
        self.max_stress_threads.saturating_sub(1).max(1)
    }

    /// The most a run of `settings` may last: the whole load phase plus the cool-down, or the
    /// standard budget.
    pub(crate) fn budget_for(&self, settings: &Settings) -> Duration {
        match settings.mode {
            RunMode::Standard if settings.preset == Some(Preset::Sustained) => SUSTAINED_BUDGET,
            RunMode::Standard => self.max_duration,
            RunMode::Stress => {
                Duration::from_secs(u64::from(settings.duration_seconds)) + self.cool_down + SLACK
            }
            RunMode::Stability => Duration::from_secs(u64::from(settings.duration_seconds)) + SLACK,
            RunMode::Network => NETWORK_BUDGET,
        }
    }
}

/// Why settings are refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SettingsError {
    NoCases,
    DuplicateCase,
    NoWorkloads,
    DuplicateWorkload,
    Duration { min: u32, max: u64 },
    Threads(u32),
    CpuIterations(u64),
    Memory(u64),
    Block,
    Disk(u64),
    RandomReads(u32),
    VolumeMode,
    VolumeKey,
    VolumeCases,
    NetworkBytes,
    NetworkOnly,
    NetworkMode,
    StorageVolume,
    SustainedPreset,
    SustainedBytes(u64, u64),
}

/// Whether `key` has the shape of a volume key: eight lower-case hex digits.
pub(crate) fn is_volume_key(key: &str) -> bool {
    key.len() == 8
        && key
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

impl fmt::Display for SettingsError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::VolumeMode => formatter.write_str("a volume test runs only in the standard mode"),
            Self::VolumeKey => formatter.write_str("the volume key is not valid"),
            Self::VolumeCases => formatter.write_str("a volume test runs only the disk test"),
            Self::NetworkBytes => write!(
                formatter,
                "the phase limit must be between {MIN_PHASE_BYTES} and {MAX_PHASE_BYTES} bytes"
            ),
            Self::NetworkOnly => formatter
                .write_str("the network speed test has no other setting than its phase limit"),
            Self::NetworkMode => formatter.write_str("the network settings need the network mode"),
            Self::StorageVolume => formatter.write_str("the preset needs a chosen volume"),
            Self::SustainedPreset => {
                formatter.write_str("the write limit needs the sustained preset")
            }
            Self::SustainedBytes(min, max) => write!(
                formatter,
                "the write limit must be between {min} and {max} bytes"
            ),
            Self::NoCases => formatter.write_str("no test is selected"),
            Self::DuplicateCase => formatter.write_str("a test is selected twice"),
            Self::NoWorkloads => formatter.write_str("no workload is selected"),
            Self::DuplicateWorkload => formatter.write_str("a workload is selected twice"),
            Self::Duration { min, max } => {
                write!(
                    formatter,
                    "the duration must be between {min} and {max} seconds"
                )
            }
            Self::Threads(limit) => write!(formatter, "threads must be between 1 and {limit}"),
            Self::CpuIterations(limit) => {
                write!(formatter, "cpu iterations must be between 1 and {limit}")
            }
            Self::Memory(limit) => write!(
                formatter,
                "memory bytes must be between {MIN_MEMORY_BYTES} and {limit}"
            ),
            Self::Block => write!(
                formatter,
                "the block size must be a multiple of {BLOCK_ALIGNMENT} up to {MAX_BLOCK_BYTES}"
            ),
            Self::Disk(limit) => write!(
                formatter,
                "disk bytes must be a multiple of the block size up to {limit}"
            ),
            Self::RandomReads(limit) => write!(formatter, "random reads must be at most {limit}"),
        }
    }
}

/// One measured value.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Metric {
    pub name: String,
    pub value: f64,
    pub unit: String,
}

impl Metric {
    /// A metric rounded to [`METRIC_DECIMALS`] decimals, so a stored value reads back identical.
    pub(crate) fn new(name: &str, value: f64, unit: &str) -> Self {
        Self {
            name: name.to_owned(),
            value: (value * METRIC_SCALE).round() / METRIC_SCALE,
            unit: unit.to_owned(),
        }
    }
}

/// How a test ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CaseStatus {
    Ok,
    /// The test did not run and says why.
    Skipped,
    Failed,
    /// The test was stopped by a cancel request or by the time budget.
    Cancelled,
}

/// How the disk test reached the device.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IoMode {
    /// Whether the page cache was bypassed. When false, reads may be served from memory.
    pub direct_io: bool,
    /// `o_direct`, `f_nocache`, `no_buffering` or `buffered`.
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
}

/// The result of one test.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaseResult {
    pub case: CaseKind,
    pub status: CaseStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub duration_ms: u64,
    #[serde(default)]
    pub metrics: Vec<Metric>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub io_mode: Option<IoMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checksum: Option<String>,
}

impl CaseResult {
    /// A result that carries no measurement.
    pub(crate) fn without_metrics(case: CaseKind, status: CaseStatus, reason: &str) -> Self {
        Self {
            case,
            status,
            reason: Some(reason.to_owned()),
            duration_ms: 0,
            metrics: Vec::new(),
            io_mode: None,
            checksum: None,
        }
    }
}

/// How a whole run ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RunStatus {
    Completed,
    Cancelled,
    Failed,
}

/// The machine a run measured.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Host {
    pub os: String,
    pub arch: String,
    pub logical_cores: u32,
}

/// The stored and delivered result of one run.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    pub version: u8,
    pub run_id: String,
    pub test_version: String,
    pub status: RunStatus,
    pub started_at: String,
    pub finished_at: String,
    pub host: Host,
    pub settings: Settings,
    /// The volume a volume test ran on. Absent on every other run, so their reports keep their shape.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume: Option<VolumeReport>,
    pub cases: Vec<CaseResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stress: Option<StressReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stability: Option<StabilityReport>,
    /// The result of a network speed test. Absent on every other run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<NetworkReport>,
    /// What the storage test found out about a chosen drive. Absent on every other run and on earlier results.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage: Option<StorageReport>,
}

/// The volume a volume test ran on: its key and the mount point the people read.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VolumeReport {
    pub key: String,
    pub label: String,
}

impl Report {
    /// The report with its series shortened until the whole report fits a command result frame.
    pub(crate) fn for_frame(&self) -> Self {
        Self {
            stress: self.stress.as_ref().map(StressReport::fitted_for_frame),
            ..self.clone()
        }
    }

    /// Why the run ended early, when it did.
    pub(crate) fn stop_reason(&self) -> Option<StopReason> {
        self.stress
            .as_ref()
            .and_then(|stress| stress.stop_reason)
            .or_else(|| {
                self.stability
                    .as_ref()
                    .and_then(|stability| stability.stop_reason)
            })
    }

    /// What the verification of the run found, when the run verified its results.
    pub(crate) fn verification(&self) -> Option<&Verification> {
        self.stress
            .as_ref()
            .and_then(|stress| stress.verification.as_ref())
            .or_else(|| {
                self.stability
                    .as_ref()
                    .map(|stability| &stability.verification)
            })
    }

    /// Whether the run found wrong results.
    pub(crate) fn failed_verification(&self) -> bool {
        self.verification()
            .is_some_and(|verification| !verification.passed)
    }
}
