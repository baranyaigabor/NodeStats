use super::{
    PatternPasses, StabilityReport,
    patterns::{MemoryPattern, differences, fill},
    verdict,
};
use crate::benchmark::{
    model::CaseKind,
    safety::StopReason,
    verify::{CaseVerification, Ledger, Mismatch, Verification, hex},
    workers::Pinning,
};
use std::time::Duration;

const WORDS: usize = 512;

fn buffer() -> Vec<u8> {
    vec![0; WORDS * 8]
}

fn passing() -> Verification {
    Ledger::default().finish(&[CaseKind::Cpu, CaseKind::Memory])
}

fn failing(count: u64) -> Verification {
    let ledger = Ledger::default();
    for offset in 0..count {
        ledger.record(Mismatch {
            case: CaseKind::Memory,
            worker: Some(0),
            offset: Some(offset),
            pattern: Some("walking ones".to_owned()),
            expected: hex(1),
            actual: hex(3),
        });
    }
    ledger.finish(&[CaseKind::Memory])
}

#[test]
fn every_pattern_reads_back_clean_in_every_pass() {
    for pattern in MemoryPattern::ALL {
        for pass in 0..4 {
            let mut chunk = buffer();
            let base = chunk.as_ptr() as u64;
            fill(pattern, &mut chunk, 0, pass, base);
            assert!(
                differences(pattern, &chunk, 0, pass, base).is_empty(),
                "{pattern:?} pass {pass}"
            );
        }
    }
}

#[test]
fn a_single_flipped_bit_is_found_at_its_offset_with_both_words() {
    for pattern in MemoryPattern::ALL {
        let mut chunk = buffer();
        let base = chunk.as_ptr() as u64;
        fill(pattern, &mut chunk, 0, 1, base);
        let original = chunk[8 * 100 + 3];
        chunk[8 * 100 + 3] ^= 0x04;
        let wrong = differences(pattern, &chunk, 0, 1, base);
        assert_eq!(wrong.len(), 1, "{pattern:?}");
        let (offset, actual, expected) = wrong[0];
        assert_eq!(offset, 8 * 100, "{pattern:?}");
        assert_eq!(actual ^ expected, 0x04 << 24, "{pattern:?}");
        chunk[8 * 100 + 3] = original;
        assert!(differences(pattern, &chunk, 0, 1, base).is_empty());
    }
}

#[test]
fn a_pass_of_another_number_does_not_match() {
    for pattern in [
        MemoryPattern::WalkingOnes,
        MemoryPattern::Alternating,
        MemoryPattern::SeededRandom,
    ] {
        let mut chunk = buffer();
        fill(pattern, &mut chunk, 0, 0, 0);
        assert!(
            !differences(pattern, &chunk, 0, 1, 0).is_empty(),
            "{pattern:?}"
        );
    }
}

#[test]
fn the_words_of_a_later_chunk_continue_the_pattern() {
    let mut chunk = buffer();
    fill(MemoryPattern::WalkingOnes, &mut chunk, 70, 0, 0);
    assert_eq!(
        u64::from_ne_bytes(chunk[..8].try_into().unwrap()),
        1 << (70 % 64)
    );
    assert!(differences(MemoryPattern::WalkingOnes, &chunk, 70, 0, 0).is_empty());
    assert!(!differences(MemoryPattern::WalkingOnes, &chunk, 0, 0, 0).is_empty());
}

#[test]
fn the_address_pattern_holds_the_address_of_each_word() {
    let mut chunk = buffer();
    fill(MemoryPattern::AddressInAddress, &mut chunk, 0, 0, 0x1000);
    let third = u64::from_ne_bytes(chunk[16..24].try_into().unwrap());
    assert_eq!(third, 0x1010);
}

#[test]
fn the_patterns_have_distinct_names_and_slots() {
    let mut names: Vec<_> = MemoryPattern::ALL
        .iter()
        .map(|pattern| pattern.name())
        .collect();
    names.sort_unstable();
    names.dedup();
    assert_eq!(names.len(), 4);
    let slots: Vec<_> = MemoryPattern::ALL
        .iter()
        .map(|pattern| pattern.slot())
        .collect();
    assert_eq!(slots, [0, 1, 2, 3]);
}

#[test]
fn the_verdict_states_the_stable_result_and_the_wrong_ones() {
    let time = Duration::from_secs(300);
    assert_eq!(
        verdict(&passing(), None, None, time),
        "Stable: no wrong result in 300 seconds."
    );
    let bad = verdict(&failing(3), None, None, time);
    assert!(
        bad.starts_with("Not stable: 3 wrong result(s) in 300 seconds"),
        "{bad}"
    );
    let stopped = verdict(&passing(), Some(StopReason::OnBattery), None, time);
    assert!(
        stopped.contains("stopped early: The machine runs on battery power"),
        "{stopped}"
    );
    let failed = verdict(
        &passing(),
        None,
        Some(&(CaseKind::Disk, "the disk is full".to_owned())),
        time,
    );
    assert_eq!(failed, "The disk check could not run: the disk is full.");
}

#[test]
fn the_report_round_trips_through_json_and_omits_empty_fields() {
    let report = StabilityReport {
        stop_reason: None,
        duration_seconds: 30,
        verification: Verification {
            passed: true,
            total_mismatches: 0,
            cases: vec![CaseVerification {
                case: CaseKind::Cpu,
                mismatches: 0,
            }],
            recorded: Vec::new(),
        },
        pinning: Pinning::Unsupported,
        cpu_workers: 3,
        memory_bytes: 1 << 20,
        disk_bytes: 0,
        patterns: vec![PatternPasses {
            pattern: "walking ones".to_owned(),
            passes: 4,
        }],
        peak_celsius: None,
        verdict: "Stable".to_owned(),
    };
    let value = serde_json::to_value(&report).unwrap();
    assert!(value.get("stopReason").is_none());
    assert!(value.get("peakCelsius").is_none());
    assert_eq!(value["pinning"], "unsupported");
    let back: StabilityReport = serde_json::from_value(value).unwrap();
    assert_eq!(back, report);
}
