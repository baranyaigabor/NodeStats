use super::{FixedSpace, limits, plenty_of_space, tiny_settings};
use crate::benchmark::{
    control::Cancel,
    model::{CaseKind, CaseResult, CaseStatus, Report, RunStatus, Settings, SettingsError},
    runner::{Run, RunError, Runner, memory_headroom, run_status},
    scratch::SpaceProbe,
    store::Store,
};
use std::{fs, path::Path, thread, time::Duration};

fn dispatch(
    store: &Store,
    space: &dyn SpaceProbe,
    run_id: &str,
    settings: Settings,
    cancel: &Cancel,
) -> Result<Run, RunError> {
    Runner::new(store, space, limits()).run(run_id, settings, cancel)
}

fn scratch_entries(state: &Path) -> usize {
    fs::read_dir(state.join("benchmark/scratch")).map_or(0, Iterator::count)
}

fn statuses(report: &Report) -> Vec<CaseStatus> {
    report.cases.iter().map(|case| case.status).collect()
}

#[test]
fn a_run_measures_every_test_and_stores_the_result() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let run = dispatch(
        &store,
        &plenty_of_space(),
        "first",
        tiny_settings(),
        &Cancel::default(),
    )
    .unwrap();
    assert!(!run.replayed);
    assert_eq!(run.report.status, RunStatus::Completed);
    assert_eq!(run.report.test_version, "1");
    assert_eq!(run.report.run_id, "first");
    assert_eq!(statuses(&run.report), [CaseStatus::Ok; 3]);
    let order: Vec<_> = run.report.cases.iter().map(|case| case.case).collect();
    assert_eq!(order, CaseKind::ALL);
    assert_eq!(store.load("first"), Some(run.report));
    assert_eq!(scratch_entries(state.path()), 0);
}

#[test]
fn only_the_selected_tests_run() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let settings = Settings {
        cases: vec![CaseKind::Memory],
        ..tiny_settings()
    };
    let run = dispatch(
        &store,
        &plenty_of_space(),
        "one",
        settings,
        &Cancel::default(),
    )
    .unwrap();
    assert_eq!(run.report.cases.len(), 1);
    assert_eq!(run.report.cases[0].case, CaseKind::Memory);
}

#[test]
fn dispatching_a_run_id_twice_measures_only_once() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let space = plenty_of_space();
    let first = dispatch(&store, &space, "same", tiny_settings(), &Cancel::default()).unwrap();
    let other_settings = Settings {
        cases: vec![CaseKind::Cpu],
        ..tiny_settings()
    };
    let second = dispatch(&store, &space, "same", other_settings, &Cancel::default()).unwrap();
    assert!(!first.replayed);
    assert!(second.replayed);
    assert_eq!(first.report, second.report);
}

#[test]
fn a_new_run_is_refused_while_another_holds_the_lock() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let held = store.lock().unwrap().unwrap();
    let outcome = dispatch(
        &store,
        &plenty_of_space(),
        "busy",
        tiny_settings(),
        &Cancel::default(),
    );
    assert!(matches!(outcome, Err(RunError::Busy)));
    assert_eq!(store.load("busy"), None);
    drop(held);
    assert!(
        dispatch(
            &store,
            &plenty_of_space(),
            "busy",
            tiny_settings(),
            &Cancel::default()
        )
        .is_ok()
    );
}

#[test]
fn a_stored_result_is_returned_even_while_a_run_is_in_progress() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let space = plenty_of_space();
    dispatch(&store, &space, "done", tiny_settings(), &Cancel::default()).unwrap();
    let held = store.lock().unwrap().unwrap();
    let again = dispatch(&store, &space, "done", tiny_settings(), &Cancel::default()).unwrap();
    assert!(again.replayed);
    drop(held);
}

#[test]
fn unsafe_run_ids_and_settings_are_refused_before_anything_runs() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let space = plenty_of_space();
    let cancel = Cancel::default();
    assert!(matches!(
        dispatch(&store, &space, "../escape", tiny_settings(), &cancel),
        Err(RunError::InvalidRunId(_))
    ));
    let invalid = |settings: Settings| {
        dispatch(&store, &space, "bad", settings, &cancel).expect_err("settings are refused")
    };
    assert!(matches!(
        invalid(Settings {
            threads: 0,
            ..tiny_settings()
        }),
        RunError::Settings(SettingsError::Threads(4))
    ));
    assert!(matches!(
        invalid(Settings {
            threads: 5,
            ..tiny_settings()
        }),
        RunError::Settings(SettingsError::Threads(4))
    ));
    assert!(matches!(
        invalid(Settings {
            cases: Vec::new(),
            ..tiny_settings()
        }),
        RunError::Settings(SettingsError::NoCases)
    ));
    assert!(matches!(
        invalid(Settings {
            memory_bytes: 1 << 30,
            ..tiny_settings()
        }),
        RunError::Settings(SettingsError::Memory(_))
    ));
    assert!(matches!(
        invalid(Settings {
            disk_bytes: 1 << 30,
            ..tiny_settings()
        }),
        RunError::Settings(SettingsError::Disk(_))
    ));
    assert!(matches!(
        invalid(Settings {
            block_bytes: 1000,
            ..tiny_settings()
        }),
        RunError::Settings(SettingsError::Block)
    ));
    assert_eq!(store.load("bad"), None);
    assert_eq!(scratch_entries(state.path()), 0);
}

#[test]
fn a_cancel_before_the_start_stops_at_the_first_test_and_skips_the_rest() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let cancel = Cancel::default();
    cancel.cancel();
    let run = dispatch(
        &store,
        &plenty_of_space(),
        "early",
        tiny_settings(),
        &cancel,
    )
    .unwrap();
    assert_eq!(run.report.status, RunStatus::Cancelled);
    assert_eq!(
        statuses(&run.report),
        [
            CaseStatus::Cancelled,
            CaseStatus::Skipped,
            CaseStatus::Skipped
        ]
    );
    assert!(
        run.report.cases[1]
            .reason
            .as_deref()
            .unwrap()
            .contains("not started")
    );
    assert_eq!(store.load("early"), Some(run.report));
    assert_eq!(scratch_entries(state.path()), 0);
}

#[test]
fn cancelling_a_running_benchmark_cleans_up_and_keeps_the_cancelled_result() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let cancel = Cancel::default();
    let settings = Settings {
        cpu_iterations: 4_000_000_000,
        ..tiny_settings()
    };
    let run = thread::scope(|scope| {
        scope.spawn(|| {
            thread::sleep(Duration::from_millis(100));
            cancel.cancel();
        });
        dispatch(&store, &plenty_of_space(), "midway", settings, &cancel).unwrap()
    });
    assert_eq!(run.report.status, RunStatus::Cancelled);
    assert_eq!(run.report.cases[0].status, CaseStatus::Cancelled);
    assert_eq!(scratch_entries(state.path()), 0);
    let again = dispatch(
        &store,
        &plenty_of_space(),
        "midway",
        tiny_settings(),
        &Cancel::default(),
    )
    .unwrap();
    assert!(again.replayed);
    assert_eq!(again.report.status, RunStatus::Cancelled);
}

#[test]
fn leftovers_of_a_killed_run_are_removed_before_the_next_run() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let scratch = state.path().join("benchmark/scratch");
    let killed = scratch.join("run-killed");
    fs::create_dir_all(&killed).unwrap();
    fs::write(killed.join("disk-test.bin"), vec![0_u8; 64 * 1024]).unwrap();
    let foreign = scratch.join("keep-me");
    fs::create_dir_all(&foreign).unwrap();
    fs::write(foreign.join("note.txt"), "not ours").unwrap();
    dispatch(
        &store,
        &plenty_of_space(),
        "after-crash",
        tiny_settings(),
        &Cancel::default(),
    )
    .unwrap();
    assert!(!killed.exists());
    assert!(foreign.join("note.txt").exists());
}

#[cfg(unix)]
#[test]
fn a_symbolic_link_in_the_scratch_directory_is_removed_without_being_followed() {
    let state = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("precious.txt"), "data").unwrap();
    let store = Store::new(state.path());
    let scratch = state.path().join("benchmark/scratch");
    fs::create_dir_all(&scratch).unwrap();
    std::os::unix::fs::symlink(outside.path(), scratch.join("run-link")).unwrap();
    dispatch(
        &store,
        &plenty_of_space(),
        "link",
        tiny_settings(),
        &Cancel::default(),
    )
    .unwrap();
    assert!(!scratch.join("run-link").exists());
    assert!(outside.path().join("precious.txt").exists());
}

#[test]
fn a_volume_with_too_little_space_skips_the_disk_test_and_the_run_still_completes() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let run = dispatch(
        &store,
        &FixedSpace(Some(4096)),
        "quota",
        tiny_settings(),
        &Cancel::default(),
    )
    .unwrap();
    assert_eq!(run.report.status, RunStatus::Completed);
    assert_eq!(
        statuses(&run.report),
        [CaseStatus::Ok, CaseStatus::Ok, CaseStatus::Skipped]
    );
    assert_eq!(scratch_entries(state.path()), 0);
}

#[test]
fn the_run_status_follows_its_tests() {
    let case = |status| CaseResult::without_metrics(CaseKind::Cpu, status, "x");
    assert_eq!(
        run_status(&[case(CaseStatus::Ok), case(CaseStatus::Skipped)]),
        RunStatus::Completed
    );
    assert_eq!(
        run_status(&[case(CaseStatus::Ok), case(CaseStatus::Failed)]),
        RunStatus::Failed
    );
    assert_eq!(
        run_status(&[case(CaseStatus::Failed), case(CaseStatus::Cancelled)]),
        RunStatus::Cancelled
    );
    assert_eq!(run_status(&[]), RunStatus::Completed);
}

#[test]
fn a_report_records_the_host_the_settings_and_the_time() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let run = dispatch(
        &store,
        &plenty_of_space(),
        "meta",
        tiny_settings(),
        &Cancel::default(),
    )
    .unwrap();
    let report = run.report;
    assert_eq!(report.host.os, std::env::consts::OS);
    assert!(report.host.logical_cores >= 1);
    assert_eq!(report.settings, tiny_settings());
    assert!(report.started_at.ends_with('Z'));
    assert!(report.finished_at >= report.started_at);
}

#[test]
fn run_errors_explain_themselves() {
    assert!(RunError::Busy.to_string().contains("in progress"));
    assert!(
        RunError::Settings(SettingsError::NoCases)
            .to_string()
            .contains("no test")
    );
}

#[test]
fn a_platform_without_available_memory_falls_back_to_the_free_memory() {
    assert_eq!(memory_headroom(0, 1_800), 1_800);
    assert_eq!(memory_headroom(4_000, 1_800), 4_000);
    assert_eq!(memory_headroom(0, 0), 0);
}
