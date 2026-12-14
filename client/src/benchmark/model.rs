//! The wire types, settings and limits of the benchmark.

use serde::{Deserialize, Serialize};
use std::{fmt, time::Duration};

/// The version of the test definitions. Results are only comparable within one version, so any
/// change to the work a case does, its sizes or its metrics must raise it.
pub(crate) const TEST_VERSION: &str = "1";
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

/// What a run does. The standard settings are the ones results are meant to be compared with.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Settings {
    pub cases: Vec<CaseKind>,
    pub cpu_iterations: u64,
    pub threads: u32,
    pub memory_bytes: u64,
    pub disk_bytes: u64,
    pub block_bytes: u64,
    pub random_reads: u32,
}

impl Settings {
    /// The fixed standard test for a host that allows `limits`.
    pub(crate) fn standard(limits: &Limits) -> Self {
        Self {
            cases: CaseKind::ALL.to_vec(),
            cpu_iterations: STANDARD_CPU_ITERATIONS,
            threads: limits.max_threads,
            memory_bytes: STANDARD_MEMORY_BYTES.min(limits.max_memory_bytes),
            disk_bytes: STANDARD_DISK_BYTES.min(limits.max_disk_bytes),
            block_bytes: STANDARD_BLOCK_BYTES,
            random_reads: STANDARD_RANDOM_READS,
        }
    }

    /// Refuses settings that are malformed or exceed the limits. Nothing is silently clamped.
    pub(crate) fn validate(&self, limits: &Limits) -> Result<(), SettingsError> {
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
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Limits {
    /// The whole run is stopped when it takes longer.
    pub max_duration: Duration,
    pub max_threads: u32,
    pub max_memory_bytes: u64,
    pub max_disk_bytes: u64,
    /// The free space that must remain on the volume after the disk test file is written.
    pub reserved_free_bytes: u64,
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
        }
    }
}

/// Why settings are refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SettingsError {
    NoCases,
    DuplicateCase,
    Threads(u32),
    CpuIterations(u64),
    Memory(u64),
    Block,
    Disk(u64),
    RandomReads(u32),
}

impl fmt::Display for SettingsError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoCases => formatter.write_str("no test is selected"),
            Self::DuplicateCase => formatter.write_str("a test is selected twice"),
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
    pub cases: Vec<CaseResult>,
}
