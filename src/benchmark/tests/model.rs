use super::{limits, tiny_settings};
use crate::benchmark::{
    model::{CaseKind, Limits, Metric, RANDOM_READ_BYTES, Settings, SettingsError},
    storage::wire::Preset,
};
use std::time::Duration;

const MIB: u64 = 1 << 20;

fn refused(change: impl FnOnce(&mut Settings)) -> SettingsError {
    let mut settings = tiny_settings();
    change(&mut settings);
    settings.validate(&limits()).unwrap_err()
}

#[test]
fn the_tiny_settings_used_by_the_tests_are_valid() {
    assert_eq!(tiny_settings().validate(&limits()), Ok(()));
}

#[test]
fn settings_outside_the_limits_are_refused_not_clamped() {
    assert_eq!(refused(|s| s.cases.clear()), SettingsError::NoCases);
    assert_eq!(
        refused(|s| s.cases = vec![CaseKind::Cpu, CaseKind::Cpu]),
        SettingsError::DuplicateCase
    );
    assert_eq!(refused(|s| s.threads = 0), SettingsError::Threads(4));
    assert_eq!(refused(|s| s.threads = 9), SettingsError::Threads(4));
    assert!(matches!(
        refused(|s| s.cpu_iterations = 0),
        SettingsError::CpuIterations(_)
    ));
    assert!(matches!(
        refused(|s| s.cpu_iterations = u64::MAX),
        SettingsError::CpuIterations(_)
    ));
    assert!(matches!(
        refused(|s| s.memory_bytes = 1024),
        SettingsError::Memory(_)
    ));
    assert!(matches!(
        refused(|s| s.memory_bytes = 17 * MIB),
        SettingsError::Memory(_)
    ));
    assert_eq!(refused(|s| s.block_bytes = 0), SettingsError::Block);
    assert_eq!(refused(|s| s.block_bytes = 5000), SettingsError::Block);
    assert_eq!(refused(|s| s.block_bytes = 64 * MIB), SettingsError::Block);
    assert!(matches!(
        refused(|s| s.disk_bytes = s.block_bytes / 2),
        SettingsError::Disk(_)
    ));
    assert!(matches!(
        refused(|s| s.disk_bytes += 1),
        SettingsError::Disk(_)
    ));
    assert!(matches!(
        refused(|s| s.disk_bytes = 9 * MIB),
        SettingsError::Disk(_)
    ));
    assert!(matches!(
        refused(|s| s.random_reads = 1_000_000),
        SettingsError::RandomReads(_)
    ));
}

#[test]
fn every_refusal_names_its_limit() {
    let messages = [
        SettingsError::NoCases,
        SettingsError::DuplicateCase,
        SettingsError::Threads(4),
        SettingsError::CpuIterations(10),
        SettingsError::Memory(20),
        SettingsError::Block,
        SettingsError::Disk(30),
        SettingsError::RandomReads(40),
    ]
    .map(|error| error.to_string());
    assert!(messages[2].contains('4'));
    assert!(messages[3].contains("10"));
    assert!(messages[4].contains("20"));
    assert!(messages[6].contains("30"));
    assert!(messages[7].contains("40"));
    assert!(messages.iter().all(|message| !message.is_empty()));
}

#[test]
fn host_limits_follow_the_cores_and_the_free_memory() {
    let small = Limits::for_host(2, 400 * MIB);
    assert_eq!(small.max_threads, 2);
    assert_eq!(small.max_memory_bytes, 100 * MIB);
    let large = Limits::for_host(64, 64 << 30);
    assert_eq!(large.max_threads, 8);
    assert_eq!(large.max_memory_bytes, 512 * MIB);
    let tiny = Limits::for_host(0, 0);
    assert_eq!(tiny.max_threads, 1);
    assert_eq!(tiny.max_memory_bytes, MIB);
}

#[test]
fn the_standard_settings_never_exceed_the_limits_they_were_built_for() {
    let constrained = Limits::for_host(1, 64 * MIB);
    let standard = Settings::standard(&constrained);
    assert_eq!(standard.validate(&constrained), Ok(()));
    assert!(standard.memory_bytes <= constrained.max_memory_bytes);
    assert_eq!(standard.threads, 1);
}

#[test]
fn metrics_are_rounded_so_they_survive_storage() {
    let metric = Metric::new("x", 113_074.204_946_996_48, "MiB/s");
    assert!((metric.value - 113_074.205).abs() < 1e-9);
    let stored: Metric = serde_json::from_str(&serde_json::to_string(&metric).unwrap()).unwrap();
    assert_eq!(stored, metric);
}

#[test]
fn a_random_read_is_one_aligned_page() {
    assert_eq!(RANDOM_READ_BYTES, 4096);
}

#[test]
fn the_storage_settings_need_a_volume_and_a_sustained_limit_the_sustained_preset() {
    let limits = Limits::for_host(8, 8 << 30);
    let volume = Settings::volume(&limits, "0a1b2c3d");
    assert_eq!(volume.preset, Some(Preset::Quick));
    assert_eq!(volume.test_version(), "volume-2");
    assert_eq!(volume.validate(&limits), Ok(()));
    assert_eq!(limits.budget_for(&volume), Duration::from_secs(120));

    let sustained = Settings {
        preset: Some(Preset::Sustained),
        sustained_bytes: Some(8 << 30),
        ..volume.clone()
    };
    assert_eq!(sustained.validate(&limits), Ok(()));
    assert_eq!(limits.budget_for(&sustained), Duration::from_secs(600));

    let without_volume = Settings {
        preset: Some(Preset::Sustained),
        ..Settings::standard(&limits)
    };
    assert_eq!(
        without_volume.validate(&limits),
        Err(SettingsError::StorageVolume)
    );
    let quick_with_limit = Settings {
        sustained_bytes: Some(8 << 30),
        ..volume.clone()
    };
    assert_eq!(
        quick_with_limit.validate(&limits),
        Err(SettingsError::SustainedPreset)
    );
    for bytes in [(1 << 30) - 1, (128 << 30) + 1] {
        let settings = Settings {
            sustained_bytes: Some(bytes),
            ..sustained.clone()
        };
        assert!(matches!(
            settings.validate(&limits),
            Err(SettingsError::SustainedBytes(..))
        ));
    }
}
