use super::tiny_settings;
use crate::benchmark::{
    block_pattern::BlockPattern,
    load::{Plan, Shared, cpu_worker, expected_checksums},
    model::{CaseKind, Settings},
    verified_file,
    verify::{Ledger, MAX_RECORDED_MISMATCHES, Mismatch, hex},
    workers::{Pinning, SUPPORTED, lower_priority, pin_to_core},
};
use std::{
    cell::Cell,
    fs::OpenOptions,
    io::{Seek, SeekFrom, Write},
    path::Path,
    sync::atomic::{AtomicU32, Ordering},
    thread,
    time::Duration,
};

const BLOCK: usize = 64 * 1024;
const BLOCKS: u64 = 8;

fn mismatch(case: CaseKind) -> Mismatch {
    Mismatch {
        case,
        worker: None,
        offset: Some(1),
        pattern: None,
        expected: hex(1),
        actual: hex(2),
    }
}

fn written(path: &Path) {
    let mut pattern = BlockPattern::new(BLOCK);
    let moved = Cell::new(0_u64);
    let pass = verified_file::write(path, &mut pattern, BLOCKS, &|| false, &|bytes| {
        moved.set(moved.get() + bytes);
    })
    .unwrap();
    assert!(pass.finished);
    assert_eq!(moved.get(), BLOCKS * BLOCK as u64);
}

fn verified(path: &Path, ledger: &Ledger) -> bool {
    let pattern = BlockPattern::new(BLOCK);
    verified_file::verify(path, &pattern, BLOCKS, BLOCK, ledger, &|| false, &|_| {})
        .unwrap()
        .finished
}

#[test]
fn every_block_carries_its_own_index() {
    let mut pattern = BlockPattern::new(BLOCK);
    let third = pattern.block(3).to_vec();
    let fourth = pattern.block(4).to_vec();
    assert_ne!(third, fourth);
    let checker = BlockPattern::new(BLOCK);
    assert_eq!(checker.first_difference(&third, 3), None);
    assert_eq!(checker.first_difference(&third, 4), Some(0));
    assert_eq!(checker.first_difference(&fourth, 4), None);
}

#[test]
fn a_flipped_byte_is_found_at_its_offset_inside_the_block() {
    let mut pattern = BlockPattern::new(BLOCK);
    let mut block = pattern.block(2).to_vec();
    for offset in [0, 9, 4096, BLOCK / 2, BLOCK - 1] {
        let original = block[offset];
        block[offset] ^= 0x10;
        assert_eq!(pattern.first_difference(&block, 2), Some(offset));
        block[offset] = original;
    }
    assert_eq!(
        pattern.first_difference(&block[..BLOCK - 8], 2),
        Some(BLOCK - 8)
    );
}

#[test]
fn the_expected_word_matches_the_written_block() {
    let mut pattern = BlockPattern::new(BLOCK);
    let block = pattern.block(5).to_vec();
    for offset in [0_usize, 8, 4096, BLOCK - 8] {
        let word = u64::from_le_bytes(block[offset..offset + 8].try_into().unwrap());
        assert_eq!(
            pattern.expected_word(5, offset + 3),
            word,
            "offset {offset}"
        );
    }
}

#[test]
fn a_file_that_is_read_back_unchanged_verifies() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("verified.bin");
    written(&path);
    let ledger = Ledger::default();
    assert!(verified(&path, &ledger));
    assert_eq!(ledger.finish(&[CaseKind::Disk]).total_mismatches, 0);
}

#[test]
fn a_corrupted_block_is_reported_with_its_byte_offset_in_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("corrupt.bin");
    written(&path);
    let target = 3 * BLOCK as u64 + 500;
    let mut file = OpenOptions::new().write(true).open(&path).unwrap();
    file.seek(SeekFrom::Start(target)).unwrap();
    file.write_all(&[0xFF; 4]).unwrap();
    file.sync_all().unwrap();
    let ledger = Ledger::default();
    verified(&path, &ledger);
    let result = ledger.finish(&[CaseKind::Disk]);
    assert!(!result.passed);
    assert_eq!(result.total_mismatches, 1);
    let found = &result.recorded[0];
    assert_eq!(found.case, CaseKind::Disk);
    assert_eq!(found.offset, Some(target));
    assert_ne!(found.expected, found.actual);
}

#[test]
fn a_stop_request_ends_a_pass_before_its_last_block() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("stopped.bin");
    let mut pattern = BlockPattern::new(BLOCK);
    let pass = verified_file::write(&path, &mut pattern, BLOCKS, &|| true, &|_| {}).unwrap();
    assert!(!pass.finished);
}

#[test]
fn the_ledger_counts_every_mismatch_and_keeps_only_the_first_ones() {
    let ledger = Ledger::default();
    for _ in 0..MAX_RECORDED_MISMATCHES + 5 {
        ledger.record(mismatch(CaseKind::Memory));
    }
    ledger.add_uncounted(CaseKind::Memory, 10);
    ledger.record(mismatch(CaseKind::Cpu));
    let result = ledger.finish(&[CaseKind::Cpu, CaseKind::Memory, CaseKind::Disk]);
    assert!(!result.passed);
    assert_eq!(result.recorded.len(), MAX_RECORDED_MISMATCHES);
    assert_eq!(
        ledger.count(CaseKind::Memory),
        (MAX_RECORDED_MISMATCHES + 15) as u64
    );
    let counts: Vec<_> = result.cases.iter().map(|case| case.mismatches).collect();
    assert_eq!(counts, [1, (MAX_RECORDED_MISMATCHES + 15) as u64, 0]);
    assert_eq!(result.total_mismatches, counts.iter().sum::<u64>());
}

#[test]
fn an_empty_ledger_passes() {
    let result = Ledger::default().finish(&CaseKind::ALL);
    assert!(result.passed);
    assert!(result.recorded.is_empty());
}

#[test]
fn pinning_is_reported_from_what_the_platform_allowed() {
    assert_eq!(
        Pinning::of(4, 4),
        if SUPPORTED {
            Pinning::Pinned
        } else {
            Pinning::Unsupported
        }
    );
    assert_eq!(
        Pinning::of(2, 4),
        if SUPPORTED {
            Pinning::Partial
        } else {
            Pinning::Unsupported
        }
    );
    assert_eq!(
        Pinning::of(0, 0),
        if SUPPORTED {
            Pinning::Pinned
        } else {
            Pinning::Unsupported
        }
    );
    let pinned = thread::spawn(|| {
        lower_priority();
        pin_to_core(0)
    })
    .join()
    .unwrap();
    assert!(SUPPORTED || !pinned);
}

fn halt_after(shared: &Shared, milliseconds: u64) {
    thread::sleep(Duration::from_millis(milliseconds));
    shared.halt.store(true, Ordering::Relaxed);
}

#[test]
fn a_processor_worker_with_the_right_checksum_records_nothing() {
    let shared = Shared::new(true);
    let expected = expected_checksums(2);
    assert_ne!(expected[0], expected[1]);
    let pinned = AtomicU32::new(0);
    thread::scope(|scope| {
        scope.spawn(|| cpu_worker(1, &shared, Some(expected[1]), Some(&pinned)));
        halt_after(&shared, 150);
    });
    assert_eq!(shared.ledger.count(CaseKind::Cpu), 0);
    assert!(shared.counters.cpu.load(Ordering::Relaxed) > 0);
    assert_eq!(pinned.load(Ordering::Relaxed), u32::from(SUPPORTED));
}

#[test]
fn a_processor_worker_with_a_wrong_checksum_is_named_in_the_report() {
    let shared = Shared::new(true);
    let expected = expected_checksums(1)[0];
    thread::scope(|scope| {
        scope.spawn(|| cpu_worker(0, &shared, Some(expected ^ 1), None));
        halt_after(&shared, 150);
    });
    let result = shared.ledger.finish(&[CaseKind::Cpu]);
    assert!(!result.passed);
    assert_eq!(result.recorded[0].worker, Some(0));
    assert_eq!(result.recorded[0].expected, hex(expected ^ 1));
    assert_eq!(result.recorded[0].actual, hex(expected));
}

#[test]
fn without_verification_a_wrong_checksum_is_not_looked_at() {
    let shared = Shared::new(false);
    thread::scope(|scope| {
        scope.spawn(|| cpu_worker(0, &shared, Some(0), None));
        halt_after(&shared, 100);
    });
    assert_eq!(shared.ledger.count(CaseKind::Cpu), 0);
}

#[test]
fn the_threads_are_shared_between_the_workloads_the_run_exercises() {
    let plan = |change: fn(&mut Settings)| {
        let mut settings = tiny_settings();
        settings.threads = 8;
        change(&mut settings);
        Plan::of(&settings.normalized())
    };
    let only_cpu = plan(|s| s.cases = vec![CaseKind::Cpu]);
    assert_eq!((only_cpu.cpu, only_cpu.memory, only_cpu.disk), (8, 0, 0));
    let both = plan(|s| s.cases = vec![CaseKind::Cpu, CaseKind::Memory]);
    assert_eq!((both.cpu, both.memory, both.disk), (6, 2, 0));
    let all = plan(|_| {});
    assert_eq!((all.cpu, all.memory, all.disk), (6, 2, 1));
    let one_thread = plan(|s| {
        s.threads = 1;
        s.cases = vec![CaseKind::Cpu, CaseKind::Memory];
    });
    assert_eq!((one_thread.cpu, one_thread.memory), (1, 1));
}
