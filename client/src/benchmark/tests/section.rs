use super::{ok_case, report};
use crate::{
    benchmark::{
        model::CaseKind,
        section::{BenchmarkSection, SECTION},
        store::Store,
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
fn the_section_is_slow_and_sent_on_change() {
    let section = BenchmarkSection::new(None);
    assert_eq!(section.name(), SECTION);
    assert_eq!(section.tier(), Tier::Slow);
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
