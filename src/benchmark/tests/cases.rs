use super::{FixedSpace, limits, metric_value, plenty_of_space, tiny_settings};
use crate::benchmark::{
    control::{Cancel, Control},
    cpu,
    direct_io::{self, Access, AlignedBuffer},
    disk::{self, Environment},
    memory,
    model::RunMode,
    model::{BLOCK_ALIGNMENT, CaseKind, CaseStatus, Limits, Settings},
    outcome::Abort,
    run_live::{Header, Meter, PhaseState, plan_of},
    scratch::Scratch,
};
use std::{
    io::{self, Write},
    thread,
    time::{Duration, Instant},
};

const GENEROUS_BUDGET: Duration = Duration::from_secs(120);

fn disk_environment<'a>(
    scratch: &'a Scratch,
    space: &'a FixedSpace,
    limits: &'a Limits,
) -> Environment<'a> {
    Environment {
        scratch,
        space,
        limits,
        volume: None,
    }
}

struct FailingWriter {
    capacity: usize,
    written: usize,
}

impl Write for FailingWriter {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        if self.written + buffer.len() > self.capacity {
            return Err(io::Error::from(io::ErrorKind::StorageFull));
        }
        self.written += buffer.len();
        Ok(buffer.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[test]
fn the_processor_test_does_the_same_work_every_time() {
    let cancel = Cancel::default();
    let control = Control::new(&cancel, GENEROUS_BUDGET);
    let first = cpu::run(&tiny_settings(), &control);
    let second = cpu::run(&tiny_settings(), &control);
    assert_eq!(first.status, CaseStatus::Ok);
    assert_eq!(first.checksum, second.checksum);
    assert!(first.checksum.is_some());
    assert!(metric_value(&first, "singleThread") > 0.0);
    assert!(metric_value(&first, "multiThread") > 0.0);
    assert_eq!(first.metrics[0].unit, "Mops/s");
}

#[test]
fn a_single_thread_run_has_no_multi_thread_metric() {
    let cancel = Cancel::default();
    let control = Control::new(&cancel, GENEROUS_BUDGET);
    let settings = Settings {
        threads: 1,
        ..tiny_settings()
    };
    let result = cpu::run(&settings, &control);
    assert_eq!(result.metrics.len(), 1);
    assert_eq!(result.metrics[0].name, "singleThread");
}

#[test]
fn a_cancelled_processor_test_reports_the_cancel() {
    let cancel = Cancel::default();
    cancel.cancel();
    let control = Control::new(&cancel, GENEROUS_BUDGET);
    let result = cpu::run(&tiny_settings(), &control);
    assert_eq!(result.status, CaseStatus::Cancelled);
    assert_eq!(result.reason.as_deref(), Some("cancelled by request"));
    assert!(result.metrics.is_empty());
}

#[test]
fn a_cancel_during_a_long_processor_test_stops_it_quickly() {
    let cancel = Cancel::default();
    let control = Control::new(&cancel, GENEROUS_BUDGET);
    let settings = Settings {
        cpu_iterations: 4_000_000_000,
        ..tiny_settings()
    };
    let started = Instant::now();
    let result = thread::scope(|scope| {
        scope.spawn(|| {
            thread::sleep(Duration::from_millis(50));
            cancel.cancel();
        });
        cpu::run(&settings, &control)
    });
    assert_eq!(result.status, CaseStatus::Cancelled);
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn an_exhausted_time_budget_stops_the_test_with_its_own_reason() {
    let cancel = Cancel::default();
    let control = Control::new(&cancel, Duration::ZERO);
    let result = memory::run(&tiny_settings(), &control);
    assert_eq!(result.status, CaseStatus::Cancelled);
    assert_eq!(result.reason.as_deref(), Some("time budget exhausted"));
}

#[test]
fn the_memory_test_is_deterministic_and_reports_three_bandwidths() {
    let cancel = Cancel::default();
    let control = Control::new(&cancel, GENEROUS_BUDGET);
    let result = memory::run(&tiny_settings(), &control);
    assert_eq!(result.status, CaseStatus::Ok);
    for name in ["write", "read", "copy"] {
        assert!(metric_value(&result, name) > 0.0, "{name}");
    }
    assert_eq!(result.checksum.as_deref(), Some("4040404040400000"));
    assert_eq!(result.metrics[0].unit, "MiB/s");
}

#[test]
fn the_disk_test_measures_and_records_how_the_device_was_reached() {
    let directory = tempfile::tempdir().unwrap();
    let scratch = Scratch::create(directory.path(), "disk").unwrap();
    let limits = limits();
    let space = plenty_of_space();
    let cancel = Cancel::default();
    let control = Control::new(&cancel, GENEROUS_BUDGET);
    let result = disk::run(
        &tiny_settings(),
        &disk_environment(&scratch, &space, &limits),
        &control,
    );
    assert_eq!(result.status, CaseStatus::Ok, "{:?}", result.reason);
    for name in ["sequentialWrite", "sequentialRead", "randomRead"] {
        assert!(metric_value(&result, name) > 0.0, "{name}");
    }
    let mode = result.io_mode.expect("the I/O mode is always recorded");
    assert!(!mode.method.is_empty());
    assert_eq!(mode.direct_io, mode.fallback_reason.is_none());
    drop(scratch);
    assert!(!directory.path().join("run-disk").exists());
}

#[test]
fn a_volume_below_the_reserve_skips_the_disk_test_without_writing() {
    let directory = tempfile::tempdir().unwrap();
    let scratch = Scratch::create(directory.path(), "quota").unwrap();
    let limits = limits();
    let space = FixedSpace(Some(10 * 1024));
    let cancel = Cancel::default();
    let control = Control::new(&cancel, GENEROUS_BUDGET);
    let result = disk::run(
        &tiny_settings(),
        &disk_environment(&scratch, &space, &limits),
        &control,
    );
    assert_eq!(result.status, CaseStatus::Skipped);
    assert!(result.reason.unwrap().contains("not enough free space"));
    assert_eq!(std::fs::read_dir(scratch.path()).unwrap().count(), 0);
}

#[test]
fn the_reserve_counts_against_the_free_space() {
    let directory = tempfile::tempdir().unwrap();
    let scratch = Scratch::create(directory.path(), "reserve").unwrap();
    let mut limits = limits();
    limits.reserved_free_bytes = 1024 * 1024;
    let space = FixedSpace(Some(tiny_settings().disk_bytes + 1024));
    let cancel = Cancel::default();
    let control = Control::new(&cancel, GENEROUS_BUDGET);
    let result = disk::run(
        &tiny_settings(),
        &disk_environment(&scratch, &space, &limits),
        &control,
    );
    assert_eq!(result.status, CaseStatus::Skipped);
}

#[test]
fn an_unknown_volume_skips_the_disk_test() {
    let directory = tempfile::tempdir().unwrap();
    let scratch = Scratch::create(directory.path(), "unknown").unwrap();
    let limits = limits();
    let space = FixedSpace(None);
    let cancel = Cancel::default();
    let control = Control::new(&cancel, GENEROUS_BUDGET);
    let result = disk::run(
        &tiny_settings(),
        &disk_environment(&scratch, &space, &limits),
        &control,
    );
    assert_eq!(result.status, CaseStatus::Skipped);
    assert!(result.reason.unwrap().contains("unknown"));
}

#[test]
fn a_disk_that_fills_up_during_the_write_is_reported_as_full() {
    let cancel = Cancel::default();
    let control = Control::new(&cancel, GENEROUS_BUDGET);
    let mut writer = FailingWriter {
        capacity: 3 * 4096,
        written: 0,
    };
    let outcome = disk::write_blocks(&mut writer, &[0_u8; 4096], 10, &control);
    assert_eq!(outcome, Err(Abort::Failed("the disk is full".to_owned())));
    assert_eq!(writer.written, 3 * 4096);
}

#[test]
fn another_write_error_keeps_its_cause() {
    struct Broken;
    impl Write for Broken {
        fn write(&mut self, _buffer: &[u8]) -> io::Result<usize> {
            Err(io::Error::from(io::ErrorKind::PermissionDenied))
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let cancel = Cancel::default();
    let control = Control::new(&cancel, GENEROUS_BUDGET);
    let Err(Abort::Failed(reason)) = disk::write_blocks(&mut Broken, &[0_u8; 16], 1, &control)
    else {
        panic!("the write must fail");
    };
    assert!(reason.starts_with("writing the test file failed"));
}

#[test]
fn a_cancel_stops_the_disk_write_between_blocks() {
    let cancel = Cancel::default();
    cancel.cancel();
    let control = Control::new(&cancel, GENEROUS_BUDGET);
    let mut writer = FailingWriter {
        capacity: usize::MAX,
        written: 0,
    };
    let outcome = disk::write_blocks(&mut writer, &[0_u8; 4096], 10, &control);
    assert!(matches!(outcome, Err(Abort::Stopped(_))));
    assert_eq!(writer.written, 0);
}

#[test]
fn aligned_buffers_start_on_the_alignment() {
    for length in [1, 4096, 65_536] {
        let mut buffer = AlignedBuffer::new(length);
        assert_eq!(buffer.as_slice().len(), length);
        assert_eq!(buffer.as_mut_slice().len(), length);
        assert_eq!(buffer.as_slice().as_ptr() as u64 % BLOCK_ALIGNMENT, 0);
    }
}

#[test]
fn a_test_file_opens_direct_or_records_why_it_did_not() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("probe.bin");
    let written = direct_io::open(&path, Access::Write).unwrap();
    assert_eq!(
        written.mode.direct_io,
        written.mode.fallback_reason.is_none()
    );
    drop(written);
    let read = direct_io::open(&path, Access::Read).unwrap();
    assert!(!read.mode.method.is_empty());
}

#[test]
fn opening_a_missing_file_for_reading_is_an_error() {
    let directory = tempfile::tempdir().unwrap();
    let missing = directory.path().join("missing.bin");
    assert!(direct_io::open(&missing, Access::Read).is_err());
}

#[test]
fn every_case_kind_has_a_unique_command_line_name() {
    let mut names: Vec<_> = CaseKind::ALL.iter().map(|case| case.name()).collect();
    names.sort_unstable();
    names.dedup();
    assert_eq!(names.len(), CaseKind::ALL.len());
}

#[test]
fn the_standard_tests_record_every_phase_and_the_bytes_of_the_drive() {
    let directory = tempfile::tempdir().unwrap();
    let scratch = Scratch::create(directory.path(), "phases").unwrap();
    let limits = limits();
    let space = plenty_of_space();
    let cancel = Cancel::default();
    let settings = tiny_settings();
    let meter = Meter::new(plan_of(&settings), None);
    let control = Control::new(&cancel, GENEROUS_BUDGET).with_meter(&meter);
    cpu::run(&settings, &control);
    memory::run(&settings, &control);
    disk::run(
        &settings,
        &disk_environment(&scratch, &space, &limits),
        &control,
    );
    let record = meter.record(&Header {
        run_id: "phases".to_owned(),
        mode: RunMode::Standard,
        test_version: "1".to_owned(),
        started_at: "2026-12-26T10:00:00Z".to_owned(),
    });
    assert_eq!(record.phase, None);
    for phase in &record.phases {
        assert_eq!(phase.state, PhaseState::Done, "{:?}", phase.id);
        let samples = record.samples.iter().filter(|s| s.phase == phase.id);
        assert!(samples.clone().count() > 0, "{:?}", phase.id);
        assert!(samples.clone().all(|s| s.value > 0.0), "{:?}", phase.id);
    }
    assert_eq!(record.bytes_written, settings.disk_bytes);
    assert_eq!(
        record.bytes_read,
        settings.disk_bytes + u64::from(settings.random_reads) * 4096
    );
}
