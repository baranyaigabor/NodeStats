//! The storage test run on a temporary directory that stands in for the volume, with a scripted drive.

use super::{
    drive::{PlatformFacts, SmartRead, assemble},
    system::DriveProbe,
    wire::{Preset, Reason, StoppedBy},
    *,
};
use crate::benchmark::{
    control::Cancel,
    model::{CaseStatus, Limits, RunMode},
    run_live::{Header, Meter, PhaseState, plan_of},
    scratch::{Scratch, SpaceProbe},
    tests::{FixedSpace, limits, metric_value, plenty_of_space},
    volume::VOLUME_DIRECTORY,
};
use std::{
    cell::Cell,
    fs,
    path::{Path, PathBuf},
};

const BUDGET: Duration = Duration::from_secs(120);

/// A drive that answers from a script and reads warmer and hungrier under load.
struct ScriptedProbe {
    facts: Described,
    temperature: Option<f64>,
    idle_watts: Option<f64>,
    load_watts: f64,
    watt_reads: u32,
}

impl ScriptedProbe {
    fn new() -> Self {
        let platform = PlatformFacts {
            model: Some("Example SSD".to_owned()),
            ..PlatformFacts::default()
        };
        let mut facts = assemble(&platform, &SmartRead::Unavailable(Reason::MacosUsb));
        facts.temperature = Ok(35.0);
        Self {
            facts,
            temperature: Some(52.0),
            idle_watts: Some(10.0),
            load_watts: 18.0,
            watt_reads: 0,
        }
    }
}

impl DriveProbe for ScriptedProbe {
    fn describe(&mut self, _mount_point: &Path) -> Described {
        self.facts.clone()
    }

    fn temperature(&mut self) -> Option<f64> {
        self.temperature
    }

    fn machine_watts(&mut self) -> Option<f64> {
        self.watt_reads += 1;
        let idle = self.idle_watts?;
        Some(if self.watt_reads <= IDLE_SAMPLES {
            idle
        } else {
            self.load_watts
        })
    }
}

fn timing() -> Timing {
    Timing {
        idle_interval: Duration::from_millis(1),
        power_interval: Duration::from_millis(1),
        temperature_interval: Duration::from_millis(1),
        space_check_bytes: MIB,
        min_read: Duration::ZERO,
        ..Timing::of(Preset::Quick)
    }
}

fn settings(limits: &Limits) -> Settings {
    Settings {
        disk_bytes: 4 * MIB,
        block_bytes: MIB,
        random_reads: 64,
        ..Settings::volume(limits, "0a1b2c3d")
    }
}

/// Nothing but the volume itself is left in `mount`: no benchmark directory and no test file.
fn assert_clean(mount: &Path) {
    assert!(
        !mount.join(VOLUME_DIRECTORY).exists(),
        "the benchmark directory is removed"
    );
    let entries: Vec<_> = fs::read_dir(mount).unwrap().flatten().collect();
    assert!(entries.is_empty(), "no file is left behind: {entries:?}");
}

struct Run<'a> {
    settings: Settings,
    limits: Limits,
    space: &'a dyn SpaceProbe,
    probe: ScriptedProbe,
    timing: Timing,
    cancel: Cancel,
    meter: Option<&'a Meter>,
}

impl<'a> Run<'a> {
    fn new(space: &'a dyn SpaceProbe) -> Self {
        let limits = limits();
        Self {
            settings: settings(&limits),
            limits,
            space,
            probe: ScriptedProbe::new(),
            timing: timing(),
            cancel: Cancel::default(),
            meter: None,
        }
    }

    /// Runs the test on a temporary volume and checks that nothing is left on it.
    fn run(mut self) -> Outcome {
        let mount = tempfile::tempdir().unwrap();
        let outcome = self.run_on(mount.path(), |_| {});
        assert_clean(mount.path());
        outcome
    }

    fn run_on(&mut self, mount: &Path, prepare: impl FnOnce(&Path)) -> Outcome {
        let scratch = Scratch::on_volume(mount, "storagetest").unwrap();
        prepare(scratch.path());
        let environment = Environment {
            scratch: &scratch,
            space: self.space,
            limits: &self.limits,
            volume: Some(mount),
        };
        let mut control = Control::new(&self.cancel, BUDGET);
        if let Some(meter) = self.meter {
            control = control.with_meter(meter);
        }
        super::run(
            &self.settings,
            &environment,
            &control,
            &mut self.probe,
            self.timing,
        )
    }
}

#[test]
fn a_storage_test_reports_figures_drive_temperature_and_power_and_leaves_nothing_behind() {
    let space = plenty_of_space();
    let Outcome { case, report } = Run::new(&space).run();
    assert_eq!(case.status, CaseStatus::Ok, "{:?}", case.reason);
    let names: Vec<&str> = case.metrics.iter().map(|m| m.name.as_str()).collect();
    assert_eq!(
        names,
        [
            "sequentialWrite",
            "sequentialRead",
            "randomRead",
            "randomWrite"
        ]
    );
    for name in names {
        assert!(metric_value(&case, name) > 0.0, "{name}");
    }
    assert!(case.io_mode.is_some());

    assert_eq!(report.preset, Preset::Quick);
    assert_eq!(report.planned_write_bytes, 4 * MIB);
    let write = report.write.expect("the write");
    assert_eq!(write.bytes, 4 * MIB);
    assert_eq!(write.stopped_by, StoppedBy::Size);
    assert_eq!(write.series.last().expect("points").bytes, 4 * MIB);
    assert_eq!(report.read.expect("the read").bytes, 4 * MIB);
    let reads = report.random_read.expect("random reads");
    assert_eq!(reads.operations, 64);
    assert!(reads.p99_ms >= reads.p50_ms);
    let writes = report.random_write.expect("random writes");
    assert_eq!(writes.operations, u64::from(VOLUME_RANDOM_WRITES));
    assert_eq!(report.written_bytes, 4 * MIB + 512 * 4096);
    assert_eq!(report.read_bytes, 4 * MIB + 64 * 4096);

    assert_eq!(report.drive.model.as_deref(), Some("Example SSD"));
    assert_eq!(report.drive.missing["healthPercent"], Reason::MacosUsb);
    assert_eq!(report.temperature.before_celsius, Some(35.0));
    assert_eq!(report.temperature.highest_celsius, Some(52.0));
    assert_eq!(report.temperature.after_celsius, Some(52.0));
    assert_eq!(report.power.machine_idle_watts, Some(10.0));
    assert_eq!(report.power.machine_test_watts, Some(18.0));
    assert_eq!(report.power.machine_extra_watts, Some(8.0));
}

#[test]
fn the_live_record_follows_the_phases_and_counts_what_the_report_counts() {
    let space = plenty_of_space();
    let mut run = Run::new(&space);
    let meter = Meter::new(plan_of(&run.settings), None);
    run.meter = Some(&meter);
    let report = run.run().report;
    let record = meter.record(&Header {
        run_id: "storage".to_owned(),
        mode: RunMode::Standard,
        test_version: "volume-2".to_owned(),
        started_at: "2026-12-26T10:00:00Z".to_owned(),
    });
    let phases: Vec<_> = record
        .phases
        .iter()
        .map(|phase| (phase.state, phase.unit.as_deref()))
        .collect();
    assert_eq!(
        phases,
        [
            (PhaseState::Done, Some("MiB/s")),
            (PhaseState::Done, Some("MiB/s")),
            (PhaseState::Done, Some("IOPS")),
            (PhaseState::Done, Some("IOPS")),
        ]
    );
    assert_eq!(record.planned_write_bytes, Some(report.planned_write_bytes));
    assert_eq!(record.bytes_written, report.written_bytes);
    assert_eq!(record.bytes_read, report.read_bytes);
}

#[test]
fn a_power_difference_within_the_noise_or_without_a_sensor_is_no_figure() {
    let space = plenty_of_space();
    let mut run = Run::new(&space);
    run.probe.load_watts = 10.4;
    let power = run.run().report.power;
    assert_eq!(power.machine_extra_watts, None);
    assert_eq!(power.missing["machineExtraWatts"], Reason::BelowNoise);

    let mut run = Run::new(&space);
    run.probe.idle_watts = None;
    let power = run.run().report.power;
    assert_eq!(power.machine_idle_watts, None);
    assert_eq!(power.missing["machineExtraWatts"], Reason::NoSensor);
    assert_eq!(power.missing["machineIdleWatts"], Reason::NoSensor);
}

#[test]
fn a_sensor_that_did_not_refresh_during_the_test_gives_no_figure_for_it() {
    let space = plenty_of_space();
    let mut run = Run::new(&space);
    run.probe.load_watts = 10.0;
    let power = run.run().report.power;
    assert_eq!(power.machine_idle_watts, Some(10.0));
    assert_eq!(power.machine_test_watts, None);
    assert_eq!(power.machine_extra_watts, None);
    assert_eq!(power.missing["machineTestWatts"], Reason::TestTooShort);
    assert_eq!(power.missing["machineExtraWatts"], Reason::TestTooShort);
}

#[test]
fn a_fast_drive_is_read_again_until_the_read_has_full_seconds() {
    let space = plenty_of_space();
    let mut run = Run::new(&space);
    run.timing.min_read = Duration::from_millis(1100);
    let report = run.run().report;
    let read = report.read.expect("the read");
    assert!(read.bytes > 4 * MIB, "{}", read.bytes);
    assert!(read.duration_ms >= 1100);
    assert_eq!(read.stopped_by, StoppedBy::Size);
    assert!(read.peak_mib_per_second.is_some());
    assert_eq!(report.read_bytes, read.bytes + 64 * 4096);
    assert_eq!(report.written_bytes, 4 * MIB + 512 * 4096);
}

#[test]
fn a_cancelled_test_ends_cancelled_and_leaves_nothing_behind() {
    let space = plenty_of_space();
    let run = Run::new(&space);
    run.cancel.cancel();
    let outcome = run.run();
    assert_eq!(outcome.case.status, CaseStatus::Cancelled);
    assert_eq!(outcome.report.written_bytes, 0);
    assert!(outcome.report.write.is_none());
}

/// Stops the run when the write asks for the free space for the `at`th time.
struct StopsAt {
    asked: Cell<u32>,
    at: u32,
    cancel: Cancel,
}

impl SpaceProbe for StopsAt {
    fn available(&self, _directory: &Path) -> Option<u64> {
        self.asked.set(self.asked.get() + 1);
        if self.asked.get() == self.at {
            self.cancel.cancel();
        }
        Some(1 << 40)
    }
}

#[test]
fn a_write_that_was_stopped_keeps_what_it_measured() {
    let cancel = Cancel::default();
    let space = StopsAt {
        asked: Cell::new(0),
        at: 3,
        cancel: cancel.clone(),
    };
    let mut run = Run::new(&space);
    run.cancel = cancel;
    let outcome = run.run();
    assert_eq!(outcome.case.status, CaseStatus::Cancelled);
    let write = outcome.report.write.expect("the write until the stop");
    assert_eq!(write.stopped_by, StoppedBy::Interrupted);
    assert_eq!(write.bytes, 2 * MIB);
    assert!(outcome.report.read.is_none());
}

#[cfg(unix)]
#[test]
fn a_link_in_place_of_the_test_file_is_refused_and_its_target_stays_whole() {
    let space = plenty_of_space();
    let mut run = Run::new(&space);
    let mount = tempfile::tempdir().unwrap();
    let elsewhere = tempfile::tempdir().unwrap();
    let target = elsewhere.path().join("notes.txt");
    fs::write(&target, b"keep me").unwrap();
    let outcome = run.run_on(mount.path(), |scratch: &Path| {
        std::os::unix::fs::symlink(&target, scratch.join(TEST_FILE)).unwrap();
    });
    assert_eq!(outcome.case.status, CaseStatus::Failed);
    assert_eq!(fs::read(&target).unwrap(), b"keep me");
    assert_clean(mount.path());
}

#[test]
fn a_volume_without_room_is_skipped_with_the_reason_and_nothing_is_written() {
    let space = FixedSpace(Some(0));
    let outcome = Run::new(&space).run();
    assert_eq!(outcome.case.status, CaseStatus::Skipped);
    assert!(
        outcome
            .case
            .reason
            .unwrap_or_default()
            .contains("not enough free space")
    );
    assert_eq!(outcome.report.written_bytes, 0);
}

/// A volume on which something else takes the free space while the test writes.
struct Filling {
    asked: Cell<u32>,
    until: u32,
    free_after: u64,
}

impl SpaceProbe for Filling {
    fn available(&self, _directory: &Path) -> Option<u64> {
        let asked = self.asked.get() + 1;
        self.asked.set(asked);
        Some(if asked <= self.until {
            1 << 40
        } else {
            self.free_after
        })
    }
}

#[test]
fn the_write_stops_before_the_reserve_when_the_volume_fills_up() {
    // The plan and two checks see room, the third check sees only the reserve and half a block.
    let space = Filling {
        asked: Cell::new(0),
        until: 3,
        free_after: 8 * MIB + MIB / 2,
    };
    let mut run = Run::new(&space);
    run.limits.reserved_free_bytes = 8 * MIB;
    let outcome = run.run();
    assert_eq!(outcome.case.status, CaseStatus::Ok);
    let write = outcome.report.write.expect("the write");
    assert_eq!(write.stopped_by, StoppedBy::Space);
    assert_eq!(write.bytes, 2 * MIB);
    assert_eq!(outcome.report.read.expect("the read").bytes, 2 * MIB);
}

#[test]
fn a_sustained_test_plans_from_the_free_space_and_stops_at_its_time_limit() {
    let space = FixedSpace(Some(16 * MIB));
    let mut run = Run::new(&space);
    run.settings.preset = Some(Preset::Sustained);
    run.timing.write = Duration::ZERO;
    let outcome = run.run();
    // Three quarters of the free space.
    assert_eq!(outcome.report.planned_write_bytes, 8 * MIB);
    let write = outcome.report.write.expect("the write");
    assert_eq!(write.stopped_by, StoppedBy::Time);
    assert_eq!(write.bytes, MIB);
    assert_eq!(outcome.report.read.expect("the read").bytes, MIB);

    let space = FixedSpace(Some(1 << 40));
    let mut run = Run::new(&space);
    run.settings.preset = Some(Preset::Sustained);
    run.settings.sustained_bytes = Some(2 * MIB);
    assert_eq!(run.run().report.planned_write_bytes, 2 * MIB);
}

#[test]
fn a_failed_phase_keeps_the_drive_facts_and_removes_the_scratch_directory() {
    let space = plenty_of_space();
    let mut run = Run::new(&space);
    let mount = tempfile::tempdir().unwrap();
    let outcome = run.run_on(mount.path(), |scratch: &Path| {
        fs::create_dir(PathBuf::from(scratch).join(TEST_FILE)).unwrap();
    });
    assert_eq!(outcome.case.status, CaseStatus::Failed);
    assert_eq!(outcome.report.drive.model.as_deref(), Some("Example SSD"));
    assert!(outcome.report.write.is_none());
    assert_clean(mount.path());
}

#[test]
fn the_sustained_size_follows_the_rule_of_the_shared_contract() {
    const GIB: u64 = 1 << 30;
    let size = |free| sustained_write_bytes(free, 32 * GIB, GIB);
    assert_eq!(size(1000 * GIB), 32 * GIB);
    assert_eq!(sustained_write_bytes(1000 * GIB, 8 * GIB, GIB), 8 * GIB);
    assert_eq!(size(20 * GIB), 15 * GIB);
    assert_eq!(size(2 * GIB), GIB);
    assert_eq!(size(GIB), 0);
    assert_eq!(size(0), 0);
    assert_eq!(size(3 * GIB + 12_345) % MIB, 0);
}

#[test]
fn the_time_limits_of_a_preset_fit_the_budget_of_its_run() {
    for (preset, budget) in [(Preset::Quick, 120), (Preset::Sustained, 600)] {
        let timing = Timing::of(preset);
        let phases = timing.write + timing.read + timing.random_read + timing.random_write;
        // What is left covers reading the drive facts and the idle power before the test.
        assert!(phases + Duration::from_secs(20) <= Duration::from_secs(budget));
    }
}

/// Measures the drive of a directory of this machine, for a check by hand. It writes at most what
/// `NODESTATS_STORAGE_TEST_MIB` names (256 MiB by default) below `NODESTATS_STORAGE_TEST_DIR`, and removes it.
///
/// `NODESTATS_STORAGE_TEST_MOUNT` names the mount point whose drive is described.
#[test]
#[ignore = "writes to a real drive"]
fn real_drive() {
    let from_env = |name: &str| std::env::var(name).ok();
    let directory = from_env("NODESTATS_STORAGE_TEST_DIR").expect("a directory");
    let mount = from_env("NODESTATS_STORAGE_TEST_MOUNT").expect("a mount point");
    let mib: u64 = from_env("NODESTATS_STORAGE_TEST_MIB")
        .and_then(|text| text.parse().ok())
        .unwrap_or(256);
    let sustained = from_env("NODESTATS_STORAGE_TEST_SUSTAINED").is_some();
    let limits = Limits::for_host(8, 8 << 30);
    let mut settings = Settings::volume(&limits, "0a1b2c3d");
    settings.disk_bytes = mib * MIB;
    if sustained {
        settings.preset = Some(Preset::Sustained);
        settings.sustained_bytes = Some(mib * MIB);
    }
    let workspace = tempfile::tempdir_in(directory).unwrap();
    let scratch = Scratch::on_volume(workspace.path(), "realdrive").unwrap();
    let environment = Environment {
        scratch: &scratch,
        space: &crate::benchmark::scratch::VolumeSpace,
        limits: &limits,
        volume: Some(Path::new(&mount)),
    };
    let cancel = Cancel::default();
    let control = Control::new(&cancel, Duration::from_secs(600));
    let preset = settings.preset.unwrap_or_default();
    let mut probe = crate::benchmark::storage::system::SystemDrives.open();
    use crate::benchmark::storage::system::DriveSource as _;
    let outcome = super::run(
        &settings,
        &environment,
        &control,
        probe.as_mut(),
        Timing::of(preset),
    );
    println!("{}", serde_json::to_string_pretty(&outcome.case).unwrap());
    println!("{}", serde_json::to_string_pretty(&outcome.report).unwrap());
    drop(scratch);
    assert_clean(workspace.path());
}
