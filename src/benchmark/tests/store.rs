use super::{ok_case, report};
use crate::benchmark::{
    model::{CaseKind, Report},
    store::{InvalidRunId, MAX_RUN_ID_LEN, MAX_STORED_RESULTS, Store, validate_run_id},
};

fn stored(run_id: &str, second: usize) -> Report {
    report(
        run_id,
        &format!("2026-12-14T10:00:{second:02}Z"),
        vec![ok_case(CaseKind::Cpu, &[("singleThread", 1.0)], None)],
    )
}

#[test]
fn run_ids_are_safe_file_names() {
    for valid in ["a", "run-1", "local_17_42", &"x".repeat(MAX_RUN_ID_LEN)] {
        assert_eq!(validate_run_id(valid), Ok(()), "{valid}");
    }
    for invalid in [
        "",
        "../escape",
        "a/b",
        "a\\b",
        "dot.json",
        "space id",
        "ékezet",
        &"x".repeat(MAX_RUN_ID_LEN + 1),
    ] {
        assert_eq!(validate_run_id(invalid), Err(InvalidRunId), "{invalid}");
    }
}

#[test]
fn a_saved_result_loads_back_unchanged() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path());
    let original = stored("one", 1);
    store.save(&original).unwrap();
    assert_eq!(store.load("one"), Some(original));
    assert_eq!(store.load("two"), None);
}

#[test]
fn loading_an_unsafe_id_never_touches_the_disk() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path());
    assert_eq!(store.load("../../etc/passwd"), None);
}

#[test]
fn the_latest_result_is_the_one_finished_last() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path());
    assert_eq!(store.latest(), None);
    store.save(&stored("late", 30)).unwrap();
    store.save(&stored("early", 10)).unwrap();
    assert_eq!(store.latest().unwrap().run_id, "late");
    let ids: Vec<_> = store.reports().into_iter().map(|r| r.run_id).collect();
    assert_eq!(ids, ["late", "early"]);
}

#[test]
fn only_the_newest_results_are_kept() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path());
    for index in 0..MAX_STORED_RESULTS + 5 {
        store
            .save(&stored(&format!("run-{index:02}"), index))
            .unwrap();
    }
    let kept = store.reports();
    assert_eq!(kept.len(), MAX_STORED_RESULTS);
    assert_eq!(kept[0].run_id, format!("run-{:02}", MAX_STORED_RESULTS + 4));
    assert_eq!(store.load("run-00"), None);
    assert!(store.load("run-24").is_some());
}

#[test]
fn a_corrupt_result_file_is_ignored() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path());
    store.save(&stored("good", 1)).unwrap();
    let results = directory.path().join("benchmark").join("results");
    std::fs::write(results.join("bad.json"), "{not json").unwrap();
    assert_eq!(store.latest().unwrap().run_id, "good");
    assert_eq!(store.load("bad"), None);
}

#[test]
fn only_one_run_holds_the_lock() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path());
    let first = store.lock().unwrap();
    assert!(first.is_some());
    assert!(store.lock().unwrap().is_none());
    drop(first);
    assert!(store.lock().unwrap().is_some());
}

#[test]
fn an_idle_sweep_removes_leftovers_but_a_running_run_is_left_alone() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path());
    let leftover = directory.path().join("benchmark/scratch/run-killed");
    std::fs::create_dir_all(&leftover).unwrap();
    std::fs::write(leftover.join("disk-test.bin"), [0_u8; 1024]).unwrap();
    let lock = store.lock().unwrap().unwrap();
    assert_eq!(store.sweep_when_idle(), 0);
    assert!(leftover.exists());
    drop(lock);
    assert_eq!(store.sweep_when_idle(), 1);
    assert!(!leftover.exists());
}

#[test]
fn saving_a_result_with_an_unsafe_id_is_refused() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path());
    assert!(store.save(&stored("../evil", 1)).is_err());
}
