//! The course a meter records, driven with a clock of the test.

use super::*;
use crate::benchmark::{
    control::{Cancel, Control},
    model::{CaseKind, Limits, Settings, Workload},
    tests::{limits, report, tiny_settings},
};

const MIB_BYTES: u64 = 1 << 20;

fn header() -> Header {
    Header {
        run_id: "run-1".to_owned(),
        mode: RunMode::Standard,
        test_version: "1".to_owned(),
        started_at: "2026-12-26T10:00:00Z".to_owned(),
    }
}

fn after(start: Instant, milliseconds: u64) -> Instant {
    start + Duration::from_millis(milliseconds)
}

fn ids(plan: &Plan) -> Vec<PhaseId> {
    plan.iter().map(|(id, _)| *id).collect()
}

#[test]
fn every_mode_plans_its_phases_in_the_order_they_run() {
    use PhaseId::*;
    let host = Limits::for_host(8, 8 << 30);
    assert_eq!(
        ids(&plan_of(&Settings::standard(&host))),
        [
            CpuSingle,
            CpuMulti,
            MemoryWrite,
            MemoryRead,
            MemoryCopy,
            DiskWrite,
            DiskRead,
            DiskRandomRead
        ]
    );
    assert_eq!(
        ids(&plan_of(&Settings::volume(&host, "0a1b2c3d"))),
        [DiskWrite, DiskRead, DiskRandomRead, DiskRandomWrite]
    );
    assert_eq!(ids(&plan_of(&Settings::stress(&host))), [Load, CoolDown]);
    assert_eq!(ids(&plan_of(&Settings::stability(&host))), [Load]);
    assert!(plan_of(&Settings::network(&host, None)).is_empty());
    let single = Settings {
        threads: 1,
        random_reads: 0,
        ..Settings::standard(&host)
    };
    assert!(!ids(&plan_of(&single)).contains(&CpuMulti));
    assert!(!ids(&plan_of(&single)).contains(&DiskRandomRead));
}

#[test]
fn a_meter_turns_counts_into_speeds_in_the_unit_of_the_phase() {
    let meter = Meter::new(plan_of(&tiny_settings()), Some(5_000));
    let start = Instant::now();
    meter.begin_at(PhaseId::DiskWrite, start);
    meter.add(CaseKind::Disk, 100 * MIB_BYTES);
    meter.wrote(100 * MIB_BYTES);
    meter.tick_at(after(start, 200));
    let record = meter.record(&header());
    assert_eq!(record.phase, Some(PhaseId::DiskWrite));
    assert_eq!(record.expected_ms, Some(5_000));
    assert_eq!(record.bytes_written, 100 * MIB_BYTES);
    assert_eq!(
        record.current,
        [Current {
            case: CaseKind::Disk,
            value: 500.0,
            unit: "MiB/s".to_owned()
        }]
    );
    assert_eq!(record.samples.len(), 1);
    assert_eq!(record.samples[0].at_ms, 200);
    assert_eq!(record.samples[0].value, 500.0);
    assert!(
        !record.samples[0].warmup,
        "the standard test has no warm-up"
    );

    meter.begin_at(PhaseId::DiskRandomRead, after(start, 200));
    meter.add(CaseKind::Disk, 1_000);
    meter.tick_at(after(start, 700));
    let record = meter.record(&header());
    assert_eq!(record.current[0].value, 2_000.0);
    assert_eq!(record.current[0].unit, "IOPS");
    let states: Vec<PhaseState> = record.phases.iter().map(|phase| phase.state).collect();
    assert_eq!(states[states.len() - 3], PhaseState::Done);
    assert_eq!(states[states.len() - 1], PhaseState::Running);
}

#[test]
fn a_phase_shorter_than_a_tick_still_leaves_a_sample_and_no_current_value() {
    let meter = Meter::new(plan_of(&tiny_settings()), None);
    let start = Instant::now();
    meter.begin_at(PhaseId::MemoryWrite, start);
    meter.add(CaseKind::Memory, 40 * MIB_BYTES);
    meter.end_at(PhaseState::Done, after(start, 40));
    let record = meter.record(&header());
    assert_eq!(record.samples.len(), 1);
    assert_eq!(record.samples[0].value, 1_000.0);
    assert!(record.current.is_empty());
    assert_eq!(record.phase, None);
}

#[test]
fn closing_a_test_that_ended_early_leaves_no_phase_open() {
    let meter = Meter::new(plan_of(&tiny_settings()), None);
    meter.begin(PhaseId::MemoryWrite);
    meter.close(CaseKind::Memory, PhaseState::Failed);
    let record = meter.record(&header());
    let memory: Vec<PhaseState> = record
        .phases
        .iter()
        .filter(|phase| format!("{:?}", phase.id).starts_with("Memory"))
        .map(|phase| phase.state)
        .collect();
    assert_eq!(
        memory,
        [PhaseState::Failed, PhaseState::Skipped, PhaseState::Skipped]
    );
    assert_eq!(record.phases[0].state, PhaseState::Pending);
}

/// The settings of a storage test, whose sequential phases have a warm-up.
fn storage_plan() -> Plan {
    plan_of(&Settings::volume(&limits(), "0a1b2c3d"))
}

fn warmups(meter: &Meter) -> Vec<bool> {
    meter
        .record(&header())
        .samples
        .iter()
        .map(|sample| sample.warmup)
        .collect()
}

#[test]
fn the_start_of_a_long_sequential_phase_is_warm_up_and_a_short_phase_has_none() {
    for (ticks, expected) in [(20, 2), (5, 0)] {
        let meter = Meter::new(storage_plan(), None);
        let start = Instant::now();
        meter.begin_at(PhaseId::DiskWrite, start);
        for tick in 1..=ticks {
            meter.add(CaseKind::Disk, MIB_BYTES);
            meter.tick_at(after(start, tick * 200));
        }
        meter.end_at(PhaseState::Done, after(start, ticks * 200));
        let marked = warmups(&meter).into_iter().filter(|warm| *warm).count();
        assert_eq!(marked, expected, "{ticks} ticks");
    }
}

#[test]
fn a_long_run_thins_out_its_whole_course_and_keeps_its_start() {
    let settings = Settings {
        workloads: vec![Workload::Cpu, Workload::Memory, Workload::Disk],
        ..Settings::stability(&limits())
    }
    .normalized();
    let meter = Meter::new(plan_of(&settings), None);
    let start = Instant::now();
    meter.begin_at(PhaseId::Load, start);
    for tick in 1..=9_000_u64 {
        meter.add(CaseKind::Cpu, 1_000_000);
        meter.add(CaseKind::Memory, MIB_BYTES);
        meter.tick_at(after(start, tick * 200));
    }
    let record = meter.record(&header());
    assert!(
        record.samples.len() <= MAX_SAMPLES,
        "{}",
        record.samples.len()
    );
    assert!(record.samples.len() > MAX_SAMPLES / 3);
    assert!(record.samples[0].at_ms < 100_000);
    assert!(record.samples.last().expect("samples").at_ms > 1_700_000);
    // Three tests at once: no unit for the phase, one value each, the speeds unchanged by the thinning.
    assert_eq!(record.phases[0].unit, None);
    assert_eq!(record.current.len(), 3);
    let cpu: Vec<f64> = record
        .samples
        .iter()
        .filter(|sample| sample.case == CaseKind::Cpu)
        .map(|sample| sample.value)
        .collect();
    assert!(
        cpu.iter().all(|value| (value - 5.0).abs() < 0.01),
        "{cpu:?}"
    );
}

#[test]
fn the_record_has_the_names_of_the_shared_contract() {
    let meter = Meter::new(plan_of(&tiny_settings()), None);
    let value = serde_json::to_value(meter.record(&header())).unwrap();
    let mut keys: Vec<&str> = value
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "bytesRead",
            "bytesWritten",
            "current",
            "elapsedMs",
            "expectedMs",
            "mode",
            "phase",
            "phases",
            "plannedWriteBytes",
            "runId",
            "samples",
            "startedAt",
            "testVersion",
            "updatedAt"
        ]
    );
    assert!(value["phase"].is_null() && value["expectedMs"].is_null());
    assert_eq!(value["phases"][0]["id"], "cpuSingle");
    assert_eq!(value["phases"][0]["state"], "pending");
}

#[test]
fn an_earlier_run_of_the_same_kind_says_how_long_a_run_takes() {
    let settings = tiny_settings();
    assert_eq!(expected_ms(&settings, &[]), None);
    let mut earlier = report("run-a", "2026-12-26T10:00:00Z", Vec::new());
    earlier.settings = settings.clone();
    earlier.cases = vec![crate::benchmark::model::CaseResult::without_metrics(
        CaseKind::Cpu,
        crate::benchmark::model::CaseStatus::Ok,
        "",
    )];
    earlier.cases[0].duration_ms = 1_500;
    assert_eq!(expected_ms(&settings, &[earlier.clone()]), Some(1_500));
    let other = Settings {
        volume: Some("0a1b2c3d".to_owned()),
        ..settings.clone()
    };
    assert_eq!(expected_ms(&other, &[earlier]), None);
    let stress = Settings::stress(&limits());
    assert_eq!(
        expected_ms(&stress, &[]),
        Some(u64::from(stress.duration_seconds) * 1000)
    );
}

#[test]
fn the_record_is_kept_current_while_the_work_runs_and_removed_afterwards() {
    let directory = tempfile::tempdir().unwrap();
    let meter = Meter::new(plan_of(&tiny_settings()), None);
    let file = LiveFile::new(directory.path());
    let path = directory.path().join(LIVE_FILE);
    let cancel = Cancel::default();
    let control = Control::new(&cancel, Duration::from_secs(60)).with_meter(&meter);
    let seen = publishing(&meter, &file, &header(), || {
        control.begin(PhaseId::MemoryRead);
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            control.count(CaseKind::Memory, MIB_BYTES);
            if let Some(record) = read(&path)
                && !record.samples.is_empty()
            {
                return Some(record);
            }
            thread::sleep(Duration::from_millis(5));
        }
        None
    });
    let seen = seen.expect("a record with a sample while the work ran");
    assert_eq!(seen.run_id, "run-1");
    assert_eq!(seen.phase, Some(PhaseId::MemoryRead));
    drop(file);
    assert!(!path.exists(), "the run end removes the record");
}
