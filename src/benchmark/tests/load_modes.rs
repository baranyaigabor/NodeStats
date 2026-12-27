use super::{ScriptedSource, calm_readings, limits, plenty_of_space, tiny_settings};
use crate::benchmark::{
    control::{Cancel, ChannelLink},
    model::{
        CaseKind, CaseStatus, Limits, Report, RunMode, RunStatus, Settings, SettingsError, Workload,
    },
    run_live::{PhaseId, PhaseState, RunLive},
    runner::{Run, RunError, Runner},
    safety::{Readings, SensorGroup, StopReason, TemperatureReading},
    scratch::SpaceProbe,
    sensors::SensorSource,
    store::Store,
};
use std::{
    fs,
    path::Path,
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

const MIB: u64 = 1 << 20;

fn rested() -> Limits {
    Limits {
        min_rest: Duration::ZERO,
        ..limits()
    }
}

fn stress_settings(workloads: Vec<Workload>, seconds: u32) -> Settings {
    Settings {
        mode: RunMode::Stress,
        threads: 2,
        duration_seconds: seconds,
        workloads,
        ..tiny_settings()
    }
    .normalized()
}

fn stability_settings(seconds: u32) -> Settings {
    Settings {
        mode: RunMode::Stability,
        threads: 2,
        memory_bytes: 4 * MIB,
        duration_seconds: seconds,
        workloads: vec![Workload::Cpu, Workload::Memory, Workload::Disk],
        verify_results: true,
        ..tiny_settings()
    }
    .normalized()
}

fn hot(celsius: f32) -> Readings {
    Readings {
        temperatures: vec![TemperatureReading {
            group: SensorGroup::Cpu,
            celsius,
            critical: None,
        }],
        ..calm_readings()
    }
}

fn dispatch(
    state: &Path,
    limits: Limits,
    sensors: &dyn SensorSource,
    run_id: &str,
    settings: Settings,
) -> Result<Run, RunError> {
    let store = Store::new(state);
    Runner::new(&store, &plenty_of_space(), limits)
        .with_sensors(sensors)
        .run(run_id, settings, &Cancel::default())
}

fn scratch_entries(state: &Path) -> usize {
    fs::read_dir(state.join("benchmark/scratch")).map_or(0, Iterator::count)
}

fn completed(report: &Report) {
    assert_eq!(report.status, RunStatus::Completed, "{report:#?}");
}

#[test]
fn a_stress_run_reports_per_second_series_and_figures() {
    let state = tempfile::tempdir().unwrap();
    let sensors = ScriptedSource::constant(calm_readings());
    let run = dispatch(
        state.path(),
        rested(),
        &sensors,
        "stress",
        stress_settings(vec![Workload::Combined], 3),
    )
    .unwrap();
    completed(&run.report);
    assert_eq!(run.report.test_version, "stress-1");
    let stress = run.report.stress.as_ref().unwrap();
    assert_eq!(stress.stop_reason, None);
    assert_eq!(stress.load_seconds, 3);
    assert_eq!(stress.cool_down_seconds, 0);
    assert_eq!(stress.series.points, 3);
    assert_eq!(stress.series.load_points, 3);
    let cases: Vec<_> = stress.figures.workloads.iter().map(|w| w.case).collect();
    assert_eq!(cases, [CaseKind::Cpu, CaseKind::Memory]);
    assert!(stress.figures.workloads.iter().all(|w| w.burst > 0.0));
    assert!(stress.verdict.contains("burst"));
    assert!(run.report.stability.is_none());
    let statuses: Vec<_> = run.report.cases.iter().map(|case| case.status).collect();
    assert_eq!(statuses, [CaseStatus::Ok, CaseStatus::Ok]);
    assert_eq!(scratch_entries(state.path()), 0);
    assert_eq!(Store::new(state.path()).load("stress"), Some(run.report));
}

#[test]
fn a_stress_run_with_a_temperature_sensor_cools_down_and_reports_recovery() {
    let state = tempfile::tempdir().unwrap();
    let sensors = ScriptedSource::new(|look| hot(if look < 5 { 60.0 } else { 50.0 }));
    let settings = Settings {
        threads: 1,
        ..stress_settings(vec![Workload::Cpu], 2)
    };
    let run = dispatch(state.path(), rested(), &sensors, "cool", settings).unwrap();
    completed(&run.report);
    let stress = run.report.stress.as_ref().unwrap();
    assert_eq!(stress.load_seconds, 2);
    assert!(stress.cool_down_seconds >= 1);
    let recovery = stress.figures.recovery.expect("recovery is measured");
    assert!(recovery.recovered);
    assert_eq!(stress.figures.temperatures.len(), 1);
    assert_eq!(stress.series.temperature_celsius.len(), 1);
    assert_eq!(
        stress.series.points,
        stress.load_seconds + stress.cool_down_seconds
    );
}

#[test]
fn a_run_stops_by_itself_when_a_sensor_passes_the_limit() {
    let state = tempfile::tempdir().unwrap();
    let sensors = ScriptedSource::new(|look| hot(if look < 4 { 60.0 } else { 96.0 }));
    let run = dispatch(
        state.path(),
        rested(),
        &sensors,
        "hot",
        stress_settings(vec![Workload::Cpu], 30),
    )
    .unwrap();
    assert_eq!(run.report.status, RunStatus::Cancelled);
    let stress = run.report.stress.as_ref().unwrap();
    assert_eq!(stress.stop_reason, Some(StopReason::Temperature));
    assert!(stress.load_seconds < 10);
    assert!(
        stress.verdict.starts_with("Stopped after"),
        "{}",
        stress.verdict
    );
    assert_eq!(run.report.cases[0].status, CaseStatus::Cancelled);
    assert_eq!(run.report.stop_reason(), Some(StopReason::Temperature));
}

#[test]
fn a_load_run_is_refused_on_battery_unless_it_is_allowed() {
    let state = tempfile::tempdir().unwrap();
    let sensors = ScriptedSource::constant(Readings {
        on_battery: Some(true),
        ..calm_readings()
    });
    let settings = stress_settings(vec![Workload::Cpu], 1);
    let refused = dispatch(
        state.path(),
        rested(),
        &sensors,
        "battery",
        settings.clone(),
    );
    assert!(matches!(
        refused,
        Err(RunError::Refused(StopReason::OnBattery))
    ));
    assert_eq!(Store::new(state.path()).load("battery"), None);
    assert_eq!(scratch_entries(state.path()), 0);
    let allowed = Settings {
        allow_on_battery: true,
        ..settings
    };
    let run = dispatch(state.path(), rested(), &sensors, "battery-ok", allowed).unwrap();
    completed(&run.report);
}

#[test]
fn a_load_run_is_refused_when_memory_is_short() {
    let state = tempfile::tempdir().unwrap();
    let sensors = ScriptedSource::constant(Readings {
        available_memory: Some(MIB),
        ..calm_readings()
    });
    let limits = Limits {
        reserved_memory_bytes: 64 * MIB,
        ..rested()
    };
    let refused = dispatch(
        state.path(),
        limits,
        &sensors,
        "memory",
        stress_settings(vec![Workload::Memory], 1),
    );
    assert!(matches!(
        refused,
        Err(RunError::Refused(StopReason::LowMemory))
    ));
}

#[test]
fn a_disk_load_run_is_refused_when_the_volume_is_nearly_full() {
    struct Full;
    impl SpaceProbe for Full {
        fn available(&self, _directory: &Path) -> Option<u64> {
            Some(1024)
        }
    }
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let sensors = ScriptedSource::constant(calm_readings());
    let refused = Runner::new(&store, &Full, rested())
        .with_sensors(&sensors)
        .run(
            "disk",
            stress_settings(vec![Workload::Disk], 1),
            &Cancel::default(),
        );
    assert!(matches!(
        refused,
        Err(RunError::Refused(StopReason::LowDisk))
    ));
}

#[test]
fn a_load_run_started_over_a_lost_channel_does_not_start() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let sensors = ScriptedSource::constant(calm_readings());
    let link = ChannelLink::default();
    let settings = stress_settings(vec![Workload::Cpu], 1);
    let lost = Runner::new(&store, &plenty_of_space(), rested())
        .with_sensors(&sensors)
        .with_channel(link.clone())
        .run("lost", settings.clone(), &Cancel::default());
    assert!(matches!(
        lost,
        Err(RunError::Refused(StopReason::ChannelLost))
    ));
    link.set_up(true);
    let connected = Runner::new(&store, &plenty_of_space(), rested())
        .with_sensors(&sensors)
        .with_channel(link)
        .run("connected", settings, &Cancel::default())
        .unwrap();
    completed(&connected.report);
}

#[test]
fn losing_the_channel_during_a_run_stops_it() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let sensors = ScriptedSource::constant(calm_readings());
    let link = ChannelLink::default();
    link.set_up(true);
    let dropper = link.clone();
    let report = thread::scope(|scope| {
        scope.spawn(move || {
            thread::sleep(Duration::from_millis(1500));
            dropper.set_up(false);
        });
        Runner::new(&store, &plenty_of_space(), rested())
            .with_sensors(&sensors)
            .with_channel(link)
            .run(
                "dropped",
                stress_settings(vec![Workload::Cpu], 30),
                &Cancel::default(),
            )
            .unwrap()
            .report
    });
    assert_eq!(report.status, RunStatus::Cancelled);
    assert_eq!(report.stop_reason(), Some(StopReason::ChannelLost));
}

#[test]
fn a_load_run_needs_a_rest_after_the_previous_one() {
    let state = tempfile::tempdir().unwrap();
    let sensors = ScriptedSource::constant(calm_readings());
    let settings = stress_settings(vec![Workload::Cpu], 1);
    dispatch(state.path(), limits(), &sensors, "first", settings.clone()).unwrap();
    let second = dispatch(state.path(), limits(), &sensors, "second", settings.clone());
    match second {
        Err(RunError::Resting { remaining_seconds }) => {
            assert!(
                (590..=600).contains(&remaining_seconds),
                "{remaining_seconds}"
            );
        }
        other => panic!("expected a rest, got {other:?}"),
    }
    let stability = dispatch(
        state.path(),
        limits(),
        &sensors,
        "third",
        stability_settings(1),
    );
    assert!(matches!(stability, Err(RunError::Resting { .. })));
    let standard = dispatch(state.path(), limits(), &sensors, "std", tiny_settings());
    completed(&standard.unwrap().report);
    let rested = dispatch(state.path(), rested(), &sensors, "fourth", settings);
    completed(&rested.unwrap().report);
}

#[test]
fn a_stability_run_verifies_every_workload_and_passes_on_healthy_hardware() {
    let state = tempfile::tempdir().unwrap();
    let sensors = ScriptedSource::constant(calm_readings());
    let run = dispatch(
        state.path(),
        rested(),
        &sensors,
        "stable",
        stability_settings(2),
    )
    .unwrap();
    completed(&run.report);
    assert_eq!(run.report.test_version, "stability-1");
    let stability = run.report.stability.as_ref().unwrap();
    assert!(stability.verification.passed);
    assert_eq!(stability.verification.total_mismatches, 0);
    assert_eq!(stability.cpu_workers, 1);
    assert_eq!(stability.patterns.len(), 4);
    assert!(stability.patterns.iter().all(|pattern| pattern.passes > 0));
    assert!(
        stability.verdict.starts_with("Stable"),
        "{}",
        stability.verdict
    );
    let kinds: Vec<_> = run.report.cases.iter().map(|case| case.case).collect();
    assert_eq!(kinds, CaseKind::ALL);
    assert!(run.report.stress.is_none());
    assert_eq!(scratch_entries(state.path()), 0);
}

#[test]
fn a_cancelled_run_keeps_its_report() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let sensors = ScriptedSource::constant(calm_readings());
    let cancel = Cancel::default();
    let stopper = cancel.clone();
    let report = thread::scope(|scope| {
        scope.spawn(move || {
            thread::sleep(Duration::from_millis(1200));
            stopper.cancel();
        });
        Runner::new(&store, &plenty_of_space(), rested())
            .with_sensors(&sensors)
            .run("cancel", stress_settings(vec![Workload::Cpu], 30), &cancel)
            .unwrap()
            .report
    });
    assert_eq!(report.status, RunStatus::Cancelled);
    assert_eq!(report.stop_reason(), Some(StopReason::Cancelled));
    assert!(
        report
            .stress
            .unwrap()
            .verdict
            .starts_with("Stopped on request")
    );
}

#[test]
fn load_settings_outside_the_limits_are_refused() {
    let limits = limits();
    let check = |change: fn(&mut Settings)| {
        let mut settings = stress_settings(vec![Workload::Cpu], 5);
        change(&mut settings);
        settings.validate(&limits).unwrap_err()
    };
    assert_eq!(
        check(|s| s.duration_seconds = 0),
        SettingsError::Duration { min: 1, max: 60 }
    );
    assert_eq!(
        check(|s| s.duration_seconds = 61),
        SettingsError::Duration { min: 1, max: 60 }
    );
    assert_eq!(check(|s| s.workloads.clear()), SettingsError::NoWorkloads);
    assert_eq!(
        check(|s| s.workloads = vec![Workload::Cpu, Workload::Cpu]),
        SettingsError::DuplicateWorkload
    );
    assert_eq!(check(|s| s.threads = 0), SettingsError::Threads(4));
    assert_eq!(check(|s| s.threads = 5), SettingsError::Threads(4));
    assert_eq!(
        stress_settings(vec![Workload::Cpu], 5).validate(&limits),
        Ok(())
    );
}

#[test]
fn the_default_load_settings_are_valid_and_derive_their_tests_from_the_workloads() {
    let host = Limits::for_host(8, 16 << 30);
    let stress = Settings::stress(&host);
    assert_eq!(stress.validate(&host), Ok(()));
    assert_eq!(stress.threads, 7);
    assert_eq!(stress.cases, [CaseKind::Cpu, CaseKind::Memory]);
    let stability = Settings::stability(&host);
    assert_eq!(stability.validate(&host), Ok(()));
    assert!(stability.verify_results);
    assert_eq!(stability.cases, CaseKind::ALL);
    let single = Limits::for_host(1, 16 << 30);
    assert_eq!(Settings::stress(&single).threads, 1);
}

#[test]
fn the_budget_of_a_run_covers_its_load_phase_and_cool_down() {
    let host = Limits::for_host(4, 8 << 30);
    let stress = Settings::stress(&host);
    let load = Duration::from_secs(u64::from(stress.duration_seconds));
    assert!(host.budget_for(&stress) > load + host.cool_down);
    assert_eq!(
        host.budget_for(&Settings::standard(&host)),
        host.max_duration
    );
    let stability = Settings::stability(&host);
    assert!(
        host.budget_for(&stability) > Duration::from_secs(u64::from(stability.duration_seconds))
    );
}

#[test]
fn a_standard_report_keeps_the_shape_it_always_had() {
    let state = tempfile::tempdir().unwrap();
    let sensors = ScriptedSource::constant(calm_readings());
    let run = dispatch(state.path(), rested(), &sensors, "std", tiny_settings()).unwrap();
    let value = serde_json::to_value(&run.report).unwrap();
    for key in ["stress", "stability"] {
        assert!(value.get(key).is_none(), "{key}");
    }
    for key in [
        "mode",
        "durationSeconds",
        "workloads",
        "verifyResults",
        "allowOnBattery",
    ] {
        assert!(value["settings"].get(key).is_none(), "{key}");
    }
    assert_eq!(value["testVersion"], "1");
}

#[test]
fn a_frame_report_keeps_its_series_small() {
    let state = tempfile::tempdir().unwrap();
    let sensors = ScriptedSource::constant(calm_readings());
    let run = dispatch(
        state.path(),
        rested(),
        &sensors,
        "frame",
        stress_settings(vec![Workload::Cpu], 2),
    )
    .unwrap();
    let framed = run.report.for_frame();
    assert_eq!(framed.stress.as_ref().unwrap().series.points, 2);
    assert_eq!(framed.run_id, run.report.run_id);
}

#[test]
fn a_stress_run_publishes_its_live_record_while_it_measures_and_removes_it_afterwards() {
    let state = tempfile::tempdir().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sensors = {
        let seen = Arc::clone(&seen);
        let path = state.path().to_path_buf();
        ScriptedSource::new(move |_| {
            if let Some(live) = Store::new(&path).live() {
                seen.lock().unwrap().push(live);
            }
            calm_readings()
        })
    };
    let run = dispatch(
        state.path(),
        rested(),
        &sensors,
        "live",
        stress_settings(vec![Workload::Cpu], 5),
    )
    .unwrap();
    completed(&run.report);
    let seen = seen.lock().unwrap();
    let last = seen.last().expect("a record while the run measured");
    assert_eq!(last.run_id, "live");
    assert_eq!(last.mode, RunMode::Stress);
    assert_eq!(last.planned_load_seconds, 5);
    assert!(last.elapsed_seconds >= 2);
    assert_eq!(last.series.points, last.elapsed_seconds);
    assert!(
        seen.windows(2)
            .all(|pair| pair[0].elapsed_seconds <= pair[1].elapsed_seconds)
    );
    assert_eq!(Store::new(state.path()).live(), None);
    assert!(!state.path().join("benchmark/live.json").exists());
}

#[test]
fn a_refused_stress_run_leaves_no_live_record() {
    let state = tempfile::tempdir().unwrap();
    let sensors = ScriptedSource::constant(Readings {
        on_battery: Some(true),
        ..calm_readings()
    });
    let refused = dispatch(
        state.path(),
        rested(),
        &sensors,
        "refused",
        stress_settings(vec![Workload::Cpu], 2),
    );
    assert!(matches!(refused, Err(RunError::Refused(_))));
    assert!(!state.path().join("benchmark/live.json").exists());
}

/// Runs `settings` and returns the newest live record with current values the run thread saw while it ran. A busy
/// machine may delay the sampling thread, so the run looks at the record with every look at the sensors.
fn record_during(settings: Settings) -> RunLive {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let seen = Arc::new(Mutex::new(None));
    let kept = Arc::clone(&seen);
    let sensors = ScriptedSource::new(move |_| {
        if let Some(record) = store.run_live().filter(|record| !record.current.is_empty()) {
            *kept.lock().unwrap() = Some(record);
        }
        calm_readings()
    });
    let run = dispatch(state.path(), rested(), &sensors, "live", settings).unwrap();
    completed(&run.report);
    assert_eq!(
        Store::new(state.path()).run_live(),
        None,
        "the run end removes the record"
    );
    seen.lock()
        .unwrap()
        .take()
        .expect("a record during the run")
}

#[test]
fn a_stress_run_publishes_the_speed_of_every_workload_while_it_runs() {
    let record = record_during(stress_settings(vec![Workload::Combined], 4));
    assert_eq!(record.run_id, "live");
    assert_eq!(record.test_version, "stress-1");
    assert_eq!(record.expected_ms, Some(4_000));
    assert_eq!(record.phase, Some(PhaseId::Load));
    let states: Vec<_> = record.phases.iter().map(|phase| phase.state).collect();
    assert_eq!(states, [PhaseState::Running, PhaseState::Pending]);
    let current: Vec<_> = record.current.iter().map(|entry| entry.case).collect();
    assert_eq!(current, [CaseKind::Cpu, CaseKind::Memory]);
    // A worker at the lowest priority may finish nothing within one tick of a busy machine, so not every value moves.
    assert!(record.samples.iter().any(|sample| sample.value > 0.0));
    assert!(record.samples.len() >= 2, "{}", record.samples.len());
}

#[test]
fn a_stability_run_publishes_what_it_wrote_to_and_read_from_the_drive() {
    let record = record_during(stability_settings(4));
    assert_eq!(record.phase, Some(PhaseId::Load));
    assert!(record.bytes_written > 0, "{record:?}");
    assert!(record.bytes_read > 0, "{record:?}");
    assert_eq!(record.planned_write_bytes, None);
}
