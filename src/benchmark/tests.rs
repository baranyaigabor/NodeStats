mod cases;
mod compare;
mod golden;
mod job;
mod load_modes;
mod model;
mod runner;
mod scratch;
mod section;
mod store;
mod verification;

use super::{
    model::{
        CaseKind, CaseResult, CaseStatus, Host, IoMode, Limits, Metric, REPORT_VERSION, Report,
        RunMode, RunStatus, Settings, TEST_VERSION,
    },
    safety::Readings,
    scratch::SpaceProbe,
    sensors::{SensorSource, Sensors},
};
use std::{path::Path, sync::Arc, time::Duration};

const MIB: u64 = 1 << 20;

pub(super) struct FixedSpace(pub Option<u64>);

impl SpaceProbe for FixedSpace {
    fn available(&self, _directory: &Path) -> Option<u64> {
        self.0
    }
}

pub(super) fn plenty_of_space() -> FixedSpace {
    FixedSpace(Some(1 << 40))
}

pub(super) fn limits() -> Limits {
    Limits {
        max_duration: Duration::from_secs(120),
        max_threads: 4,
        max_memory_bytes: 16 * MIB,
        max_disk_bytes: 8 * MIB,
        reserved_free_bytes: 0,
        max_stress_threads: 4,
        max_stress_duration: Duration::from_secs(60),
        min_load_seconds: 1,
        cool_down: Duration::from_secs(2),
        min_rest: Duration::from_secs(600),
        reserved_memory_bytes: 0,
        temperature_limit_celsius: 95.0,
        default_sustained_bytes: 8 * MIB,
        min_sustained_bytes: MIB,
        max_sustained_bytes: 64 * MIB,
    }
}

pub(super) fn tiny_settings() -> Settings {
    Settings {
        volume: None,
        mode: RunMode::Standard,
        duration_seconds: 0,
        workloads: Vec::new(),
        verify_results: false,
        allow_on_battery: false,
        cases: CaseKind::ALL.to_vec(),
        cpu_iterations: 2_000_000,
        threads: 2,
        memory_bytes: 2 * MIB,
        disk_bytes: 256 * 1024,
        block_bytes: 64 * 1024,
        random_reads: 16,
        max_phase_bytes: None,
        preset: None,
        sustained_bytes: None,
    }
}

pub(super) fn metric_value(result: &CaseResult, name: &str) -> f64 {
    result
        .metrics
        .iter()
        .find(|metric| metric.name == name)
        .unwrap_or_else(|| panic!("metric {name}"))
        .value
}

pub(super) fn direct_mode(direct_io: bool) -> IoMode {
    IoMode {
        direct_io,
        method: if direct_io { "o_direct" } else { "buffered" }.to_owned(),
        fallback_reason: None,
    }
}

pub(super) fn ok_case(
    case: CaseKind,
    metrics: &[(&str, f64)],
    io_mode: Option<IoMode>,
) -> CaseResult {
    CaseResult {
        case,
        status: CaseStatus::Ok,
        reason: None,
        duration_ms: 10,
        metrics: metrics
            .iter()
            .map(|(name, value)| Metric::new(name, *value, "MiB/s"))
            .collect(),
        io_mode,
        checksum: None,
    }
}

pub(super) fn report(run_id: &str, finished_at: &str, cases: Vec<CaseResult>) -> Report {
    Report {
        volume: None,
        network: None,
        version: REPORT_VERSION,
        run_id: run_id.to_owned(),
        test_version: TEST_VERSION.to_owned(),
        status: RunStatus::Completed,
        started_at: finished_at.to_owned(),
        finished_at: finished_at.to_owned(),
        host: Host {
            os: "testos".to_owned(),
            arch: "testarch".to_owned(),
            logical_cores: 4,
        },
        settings: tiny_settings(),
        cases,
        stress: None,
        stability: None,
        storage: None,
    }
}

type Script = Arc<dyn Fn(usize) -> Readings + Send + Sync>;

pub(super) struct ScriptedSource {
    script: Script,
}

impl ScriptedSource {
    pub fn new(script: impl Fn(usize) -> Readings + Send + Sync + 'static) -> Self {
        Self {
            script: Arc::new(script),
        }
    }

    pub fn constant(readings: Readings) -> Self {
        Self::new(move |_| readings.clone())
    }
}

impl SensorSource for ScriptedSource {
    fn open(&self) -> Box<dyn Sensors> {
        Box::new(ScriptedSensors {
            script: Arc::clone(&self.script),
            looks: 0,
        })
    }
}

struct ScriptedSensors {
    script: Script,
    looks: usize,
}

impl Sensors for ScriptedSensors {
    fn read(&mut self) -> Readings {
        let readings = (self.script)(self.looks);
        self.looks += 1;
        readings
    }
}

pub(super) fn calm_readings() -> Readings {
    Readings {
        available_memory: Some(8 << 30),
        on_battery: Some(false),
        ..Readings::default()
    }
}
