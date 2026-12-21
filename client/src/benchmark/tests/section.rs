use super::{ok_case, report};
use crate::{
    benchmark::{
        live::{LivePhase, LiveReport},
        model::{CaseKind, RunMode},
        section::{BenchmarkSection, SECTION},
        store::Store,
        stress::Series,
    },
    scheduler::{Context, Tier},
    sections::{Delivery, SectionProvider},
};
use std::{fs, time::Duration};

fn context() -> Context {
    Context {
        interval: Duration::from_secs(60),
    }
}

#[test]
fn the_section_is_medium_and_sent_on_change() {
    let section = BenchmarkSection::new(None);
    assert_eq!(section.name(), SECTION);
    assert_eq!(section.tier(), Tier::Medium);
    assert!(matches!(section.delivery(), Delivery::OnChange { .. }));
}

#[test]
fn without_a_state_directory_there_is_nothing_to_deliver() {
    assert_eq!(BenchmarkSection::new(None).collect(&context()), None);
}

#[test]
fn before_any_run_the_last_result_is_null() {
    let state = tempfile::tempdir().unwrap();
    let mut section = BenchmarkSection::new(Some(state.path()));
    let payload = section.collect(&context()).unwrap();
    assert_eq!(payload["version"], 1);
    assert!(payload["lastResult"].is_null());
}

#[test]
fn the_last_finished_result_is_delivered() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let cases = vec![ok_case(CaseKind::Cpu, &[("singleThread", 5.0)], None)];
    store
        .save(&report("older", "2026-12-14T10:00:01Z", cases.clone()))
        .unwrap();
    store
        .save(&report("newer", "2026-12-14T10:00:09Z", cases))
        .unwrap();
    let mut section = BenchmarkSection::new(Some(state.path()));
    let payload = section.collect(&context()).unwrap();
    assert_eq!(payload["lastResult"]["runId"], "newer");
    assert_eq!(payload["lastResult"]["testVersion"], "1");
    assert_eq!(payload["lastResult"]["status"], "completed");
    assert_eq!(
        payload["lastResult"]["cases"][0]["metrics"][0]["name"],
        "singleThread"
    );
}

#[test]
fn the_first_collection_removes_the_leftovers_of_a_killed_run() {
    let state = tempfile::tempdir().unwrap();
    let leftover = state.path().join("benchmark/scratch/run-killed");
    fs::create_dir_all(&leftover).unwrap();
    fs::write(leftover.join("disk-test.bin"), [1_u8; 2048]).unwrap();
    let mut section = BenchmarkSection::new(Some(state.path()));
    section.collect(&context()).unwrap();
    assert!(!leftover.exists());
}

#[test]
fn a_run_in_progress_keeps_its_scratch_directory_during_the_collection() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let live = state.path().join("benchmark/scratch/run-live");
    fs::create_dir_all(&live).unwrap();
    let lock = store.lock().unwrap().unwrap();
    let mut section = BenchmarkSection::new(Some(state.path()));
    section.collect(&context()).unwrap();
    assert!(live.exists());
    drop(lock);
}

fn live_report(elapsed: u32) -> LiveReport {
    LiveReport {
        run_id: "live-run".to_owned(),
        mode: RunMode::Stress,
        phase: LivePhase::Load,
        started_at: "2026-12-21T10:00:00Z".to_owned(),
        updated_at: "2026-12-21T10:00:20Z".to_owned(),
        elapsed_seconds: elapsed,
        planned_load_seconds: 300,
        window_start_seconds: 0,
        workloads: Vec::new(),
        series: Series {
            interval_seconds: 1,
            points: 0,
            load_points: 0,
            throughput: Vec::new(),
            temperature_celsius: Vec::new(),
            thermal_level: Vec::new(),
            fan_rpm: Vec::new(),
            other_cpu_percent: Vec::new(),
        },
    }
}

fn publish(state: &std::path::Path, elapsed: u32) {
    let store = Store::new(state);
    let file = store.live_file();
    file.publish(&live_report(elapsed));
    std::mem::forget(file);
}

#[test]
fn without_a_running_test_the_payload_has_no_live_field() {
    let state = tempfile::tempdir().unwrap();
    let mut section = BenchmarkSection::new(Some(state.path()));
    let payload = section.collect(&context()).unwrap();
    assert!(payload.get("live").is_none());
}

#[test]
fn a_running_stress_test_adds_its_live_record_to_the_payload() {
    let state = tempfile::tempdir().unwrap();
    let mut section = BenchmarkSection::new(Some(state.path()));
    section.collect(&context()).unwrap();
    publish(state.path(), 12);
    let payload = section.collect(&context()).unwrap();
    assert_eq!(payload["live"]["runId"], "live-run");
    assert_eq!(payload["live"]["mode"], "stress");
    assert_eq!(payload["live"]["phase"], "load");
    assert_eq!(payload["live"]["elapsedSeconds"], 12);
    assert_eq!(payload["live"]["plannedLoadSeconds"], 300);
    assert_eq!(payload["live"]["series"]["intervalSeconds"], 1);
    publish(state.path(), 14);
    let next = section.collect(&context()).unwrap();
    assert_eq!(next["live"]["elapsedSeconds"], 14);
}

#[test]
fn a_record_nobody_refreshes_is_not_a_running_test() {
    let state = tempfile::tempdir().unwrap();
    let lock = Store::new(state.path()).lock().unwrap().unwrap();
    publish(state.path(), 5);
    let path = state.path().join("benchmark/live.json");
    let old = std::time::SystemTime::now() - Duration::from_secs(120);
    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(old)
        .unwrap();
    let mut section = BenchmarkSection::new(Some(state.path()));
    let payload = section.collect(&context()).unwrap();
    assert!(payload.get("live").is_none());
    drop(lock);
}

#[test]
fn the_result_of_a_run_that_just_ended_replaces_the_cached_one() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let cases = vec![ok_case(CaseKind::Cpu, &[("singleThread", 5.0)], None)];
    store
        .save(&report("first", "2026-12-14T10:00:01Z", cases.clone()))
        .unwrap();
    let mut section = BenchmarkSection::new(Some(state.path()));
    assert_eq!(
        section.collect(&context()).unwrap()["lastResult"]["runId"],
        "first"
    );
    store
        .save(&report("second", "2026-12-14T10:00:09Z", cases))
        .unwrap();
    assert_eq!(
        section.collect(&context()).unwrap()["lastResult"]["runId"],
        "first",
        "an idle machine does not read the results again"
    );
    publish(state.path(), 3);
    section.collect(&context()).unwrap();
    fs::remove_file(state.path().join("benchmark/live.json")).unwrap();
    assert_eq!(
        section.collect(&context()).unwrap()["lastResult"]["runId"],
        "second"
    );
}
