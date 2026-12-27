use super::*;
use crate::hardware_health::model::Verdict;
use std::fs;
use tempfile::TempDir;

const DAY: Duration = Duration::from_secs(24 * 3600);

fn controller(root: &Path, name: &str, corrected: &str, uncorrected: &str) {
    let directory = root.join(name);
    fs::create_dir_all(&directory).unwrap();
    fs::write(directory.join("ce_count"), corrected).unwrap();
    fs::write(directory.join("ue_count"), uncorrected).unwrap();
}

fn history() -> CounterHistory {
    CounterHistory::new(DAY)
}

#[test]
fn the_counters_of_every_controller_are_summed() {
    let root = TempDir::new().unwrap();
    controller(root.path(), "mc0", "3\n", "0\n");
    controller(root.path(), "mc1", "4\n", "0\n");
    fs::create_dir_all(root.path().join("power")).unwrap();
    let counts = read(root.path()).unwrap();
    assert_eq!(
        counts,
        Counts {
            corrected: 7,
            uncorrected: 0,
            controllers: 2
        }
    );
}

#[test]
fn a_missing_directory_means_no_controller_is_registered() {
    let root = TempDir::new().unwrap();
    assert_eq!(
        read(&root.path().join("absent")),
        Err(Unreadable::NotRegistered)
    );
    assert_eq!(read(root.path()), Err(Unreadable::NotRegistered));
}

#[test]
fn a_machine_without_ecc_is_unavailable_never_ok() {
    let root = TempDir::new().unwrap();
    let check = check(root.path(), &mut history(), Instant::now());
    assert_eq!(check.verdict(), Verdict::Unavailable);
    assert_eq!(check.reason(), Some(NOT_REGISTERED));
}

#[test]
fn an_uncorrected_error_is_critical() {
    let root = TempDir::new().unwrap();
    controller(root.path(), "mc0", "0\n", "2\n");
    let check = check(root.path(), &mut history(), Instant::now());
    assert_eq!(check.verdict(), Verdict::Critical);
    assert!(check.reason().unwrap().contains("2 uncorrected"));
}

#[test]
fn corrected_errors_are_ok_until_they_rise() {
    let root = TempDir::new().unwrap();
    controller(root.path(), "mc0", "12\n", "0\n");
    let mut history = history();
    let start = Instant::now();
    let first = check(root.path(), &mut history, start);
    assert_eq!(first.verdict(), Verdict::Ok);
    let second = check(root.path(), &mut history, start + Duration::from_secs(3600));
    assert_eq!(second.verdict(), Verdict::Ok);
    controller(root.path(), "mc0", "15\n", "0\n");
    let third = check(root.path(), &mut history, start + Duration::from_secs(7200));
    assert_eq!(third.verdict(), Verdict::Warning);
    assert!(third.reason().unwrap().contains("3 corrected"));
}

#[test]
fn a_clean_machine_says_so() {
    let root = TempDir::new().unwrap();
    controller(root.path(), "mc0", "0\n", "0\n");
    let check = check(root.path(), &mut history(), Instant::now());
    assert_eq!(check.verdict(), Verdict::Ok);
    assert_eq!(check.reason(), Some("No memory errors since boot."));
}

#[test]
fn a_garbled_counter_file_is_skipped() {
    let root = TempDir::new().unwrap();
    controller(root.path(), "mc0", "not a number", "0\n");
    controller(root.path(), "mc1", "1\n", "0\n");
    assert_eq!(read(root.path()).unwrap().controllers, 1);
}
