mod cases;
mod compare;
mod job;
mod model;
mod runner;
mod scratch;
mod section;
mod store;

use super::{
    model::{
        CaseKind, CaseResult, CaseStatus, Host, IoMode, Limits, Metric, REPORT_VERSION, Report,
        RunStatus, Settings, TEST_VERSION,
    },
    scratch::SpaceProbe,
};
use std::{path::Path, time::Duration};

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
    }
}

pub(super) fn tiny_settings() -> Settings {
    Settings {
        cases: CaseKind::ALL.to_vec(),
        cpu_iterations: 2_000_000,
        threads: 2,
        memory_bytes: 2 * MIB,
        disk_bytes: 256 * 1024,
        block_bytes: 64 * 1024,
        random_reads: 16,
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
    }
}
