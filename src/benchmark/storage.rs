//! The storage test (`volume-2`): the disk test on a chosen volume.
//!
//! One file in the scratch directory of the volume is written and read back sequentially, then read and written at
//! random offsets. The sequential phases are recorded block by block, so the report names the best second, the speed
//! the drive holds and where the write speed fell. Beside the figures it states what is known about the drive, its
//! temperature around the run and what the machine drew.
//!
//! The write never takes the reserve of free space: the size is planned from the free space at the start, and the free
//! space is asked again while the write goes on. Every phase has its own time limit, so a slow drive still ends with
//! figures instead of running into the budget of the run.

mod drive;
mod series;
pub(crate) mod system;
pub(crate) mod wire;

pub(crate) use drive::Described;

use self::{
    series::{Phase, Trace, median, percentile, rounded, summarize},
    system::DriveProbe,
    wire::{
        Missing, Power, Preset, Random, Reason, Sequential, StoppedBy, StorageReport, Temperature,
    },
};
use super::{
    control::Control,
    direct_io::{self, Access, AlignedBuffer, flush_to_drive},
    disk::{Environment, disconnection, fill_deterministically, next_random, to_usize},
    model::{
        CaseKind, CaseResult, Metric, RANDOM_READ_BYTES, RANDOM_WRITE_BYTES, Settings,
        VOLUME_RANDOM_WRITES,
    },
    outcome::{Abort, Measured, conclude, mib_per_second},
    run_live::{PhaseId, PhaseState},
    scratch::TEST_FILE,
};
use std::{
    fs::File,
    hint::black_box,
    io::{self, Read, Seek, SeekFrom, Write},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

const MIB: u64 = 1 << 20;
const MIB_PER_SECOND: &str = "MiB/s";
const IOPS: &str = "IOPS";
const READ_OFFSET_SEED: u64 = 0x94D0_49BB_1331_11EB;
const WRITE_OFFSET_SEED: u64 = 0x2545_F491_4F6C_DD1D;
/// The smallest difference in the power of the machine that is more than its own noise, in watts.
const POWER_NOISE_WATTS: f64 = 1.0;
const IDLE_SAMPLES: u32 = 4;
const WATCH_STEP: Duration = Duration::from_millis(100);

/// The longest each phase lasts and how often the drive and the machine are looked at.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Timing {
    pub write: Duration,
    pub read: Duration,
    pub random_read: Duration,
    pub random_write: Duration,
    pub idle_interval: Duration,
    pub power_interval: Duration,
    pub temperature_interval: Duration,
    /// The free space is asked again after at most this many bytes, and a buffered write is flushed as often.
    pub space_check_bytes: u64,
    /// The sequential read goes over the file again until it lasted this long, so a fast drive still has full
    /// seconds to take figures from. Reading wears nothing.
    pub min_read: Duration,
}

impl Timing {
    /// The limits of a preset. Their sum stays within the budget of the run.
    pub(crate) const fn of(preset: Preset) -> Self {
        let (write, read, random_read, random_write) = match preset {
            Preset::Quick => (40, 28, 10, 20),
            Preset::Sustained => (240, 120, 30, 45),
        };
        Self {
            write: Duration::from_secs(write),
            read: Duration::from_secs(read),
            random_read: Duration::from_secs(random_read),
            random_write: Duration::from_secs(random_write),
            idle_interval: Duration::from_millis(500),
            power_interval: Duration::from_secs(1),
            temperature_interval: Duration::from_secs(5),
            space_check_bytes: 64 * MIB,
            min_read: Duration::from_secs(4),
        }
    }
}

/// What the storage test gives: the disk case every run has and the report of the drive.
#[derive(Debug)]
pub(super) struct Outcome {
    pub case: CaseResult,
    pub report: StorageReport,
}

/// What the phases measured so far. A run that stops early keeps what is in here.
#[derive(Default)]
struct Progress {
    planned: u64,
    written: u64,
    read: u64,
    write: Option<Sequential>,
    write_seconds: f64,
    read_phase: Option<Sequential>,
    read_seconds: f64,
    random_read: Option<Random>,
    random_write: Option<Random>,
}

/// Runs the storage test of `settings` on the volume of `environment`.
pub(super) fn run(
    settings: &Settings,
    environment: &Environment<'_>,
    control: &Control<'_>,
    probe: &mut dyn DriveProbe,
    timing: Timing,
) -> Outcome {
    let started = Instant::now();
    let preset = settings.preset.unwrap_or_default();
    let mount_point = environment.volume.unwrap_or(environment.scratch.path());
    let described = probe.describe(mount_point);
    let idle = idle_watts(probe, timing);
    let mut progress = Progress::default();
    let (measured, watched) = watch(probe, timing, &described, !idle.is_empty(), || {
        measure(settings, environment, control, timing, &mut progress)
    });
    let after = described
        .temperature
        .is_ok()
        .then(|| probe.temperature())
        .flatten();
    let report = StorageReport {
        preset,
        planned_write_bytes: progress.planned,
        written_bytes: progress.written,
        read_bytes: progress.read,
        temperature: temperature(&described, &watched.temperatures, after),
        power: power(&described, &idle, &watched.watts),
        write: progress.write,
        read: progress.read_phase,
        random_read: progress.random_read,
        random_write: progress.random_write,
        drive: described.drive,
    };
    let case = conclude(
        CaseKind::Disk,
        started,
        measured.map_err(|abort| disconnection(environment, abort)),
    );
    Outcome { case, report }
}

fn measure(
    settings: &Settings,
    environment: &Environment<'_>,
    control: &Control<'_>,
    timing: Timing,
    progress: &mut Progress,
) -> Result<Measured, Abort> {
    control.check()?;
    progress.planned = planned_bytes(settings, environment)?;
    control.plan_write(progress.planned);
    let path = environment.scratch.path().join(TEST_FILE);
    let mut buffer = AlignedBuffer::new(to_usize(settings.block_bytes)?);
    fill_deterministically(buffer.as_mut_slice());

    control.begin(PhaseId::DiskWrite);
    let writer = direct_io::open(&path, Access::Write).map_err(open_failure)?;
    let write_mode = writer.mode;
    let mut file = writer.file;
    let plan = WritePlan {
        bytes: progress.planned,
        limit: timing.write,
        direct: write_mode.direct_io,
        check_bytes: timing.space_check_bytes,
        environment,
    };
    sequential_write(&mut file, buffer.as_slice(), &plan, control, progress)?;
    drop(file);
    // The file holds what the sequential write put there, which every later phase stays inside.
    let available = progress.written;

    control.begin(PhaseId::DiskRead);
    let reader = direct_io::open(&path, Access::Read).map_err(open_failure)?;
    let read_mode = reader.mode;
    let mut file = reader.file;
    let plan = ReadPlan {
        bytes: available,
        limit: timing.read,
        // A buffered second pass would only measure memory.
        at_least: if read_mode.direct_io {
            timing.min_read
        } else {
            Duration::ZERO
        },
        direct: read_mode.direct_io,
    };
    sequential_read(&mut file, buffer.as_mut_slice(), &plan, control, progress)?;
    let plan = RandomPlan {
        available,
        count: settings.random_reads,
        limit: timing.random_read,
    };
    control.begin(PhaseId::DiskRandomRead);
    random_reads(&mut file, buffer.as_mut_slice(), &plan, control, progress)?;
    drop(file);

    let mut block = AlignedBuffer::new(to_usize(RANDOM_WRITE_BYTES)?);
    fill_deterministically(block.as_mut_slice());
    let updater = direct_io::open(&path, Access::Update).map_err(open_failure)?;
    let update_mode = updater.mode;
    let mut file = updater.file;
    let plan = RandomPlan {
        available,
        count: VOLUME_RANDOM_WRITES,
        limit: timing.random_write,
    };
    control.begin(PhaseId::DiskRandomWrite);
    random_writes(&mut file, block.as_slice(), &plan, control, progress)?;
    control.end(PhaseState::Done);

    // Direct only when every access was direct, else the first buffered one.
    let io_mode = [write_mode, read_mode, update_mode]
        .into_iter()
        .reduce(|chosen, mode| if chosen.direct_io { mode } else { chosen });
    Ok(Measured {
        metrics: metrics(progress),
        checksum: None,
        io_mode,
    })
}

/// The bytes of the sequential write: the file size of a quick test, and for a sustained test as much as its limit
/// and the free space allow. Nothing is written when the reserve of free space would be touched.
fn planned_bytes(settings: &Settings, environment: &Environment<'_>) -> Result<u64, Abort> {
    let free = environment
        .space
        .free_now(environment.scratch.path())
        .ok_or_else(|| Abort::Skipped("the free space of the volume is unknown".to_owned()))?;
    let reserve = environment.limits.reserved_free_bytes;
    let (planned, needed) = match settings.preset.unwrap_or_default() {
        Preset::Quick => (
            settings.disk_bytes,
            settings.disk_bytes.saturating_add(reserve),
        ),
        Preset::Sustained => {
            let limit = settings
                .sustained_bytes
                .unwrap_or(environment.limits.default_sustained_bytes);
            let room = sustained_write_bytes(free, limit, reserve);
            (
                room - room % settings.block_bytes.max(1),
                settings.block_bytes.saturating_add(reserve),
            )
        }
    };
    if free < needed || planned < settings.block_bytes {
        return Err(Abort::Skipped(format!(
            "not enough free space: {free} bytes available, {needed} needed"
        )));
    }
    Ok(planned)
}

/// The same rule as `storageSustainedWriteBytes` of the shared contract: the limit, at most three quarters of the
/// free space, never into the reserve, in whole MiB.
pub(crate) fn sustained_write_bytes(free: u64, limit: u64, reserve: u64) -> u64 {
    let room = limit.min(free.saturating_sub(reserve)).min(free / 4 * 3);
    room - room % MIB
}

struct WritePlan<'a, 'e> {
    bytes: u64,
    limit: Duration,
    direct: bool,
    check_bytes: u64,
    environment: &'a Environment<'e>,
}

struct ReadPlan {
    /// The size of the file.
    bytes: u64,
    limit: Duration,
    at_least: Duration,
    direct: bool,
}

struct RandomPlan {
    available: u64,
    count: u32,
    limit: Duration,
}

fn sequential_write(
    file: &mut File,
    block: &[u8],
    plan: &WritePlan<'_, '_>,
    control: &Control<'_>,
    progress: &mut Progress,
) -> Result<(), Abort> {
    let mut trace = Trace::default();
    let started = Instant::now();
    let ended =
        write_blocks(file, block, plan, control, progress, &mut trace).and_then(|stopped_by| {
            flush_to_drive(file)
                .map_err(write_failure)
                .map(|()| stopped_by)
        });
    let elapsed = started.elapsed();
    if trace.is_empty() {
        return ended.and(Err(Abort::Skipped(
            "not enough free space: the volume filled up before the test could write".to_owned(),
        )));
    }
    // A test that was stopped keeps what it measured until then.
    let mut report = summarize(
        &trace,
        Phase {
            find_drop: true,
            stopped_by: *ended.as_ref().unwrap_or(&StoppedBy::Interrupted),
            // A buffered write comes in bursts, one per flush, so a second of it says nothing about the drive.
            unusable: (!plan.direct).then_some(Reason::DirectIoUnavailable),
            series_points: wire::SERIES_MAX_POINTS,
        },
    );
    report.duration_ms = millis(elapsed);
    progress.write = Some(report);
    progress.write_seconds = elapsed.as_secs_f64();
    ended.map(|_| ())
}

/// Writes the blocks of the sequential write and records their course. Returns what ended it.
fn write_blocks(
    file: &mut File,
    block: &[u8],
    plan: &WritePlan<'_, '_>,
    control: &Control<'_>,
    progress: &mut Progress,
    trace: &mut Trace,
) -> Result<StoppedBy, Abort> {
    let environment = plan.environment;
    let step = plan.check_bytes.max(block.len() as u64);
    let reserve = environment.limits.reserved_free_bytes;
    let mut next_check = 0;
    let mut written = 0;
    let started = Instant::now();
    while written < plan.bytes {
        control.check()?;
        if written >= next_check {
            if !plan.direct && written > 0 {
                // A buffered write reports the speed of memory unless the data is made to leave it.
                file.sync_data().map_err(write_failure)?;
            }
            let ahead = step.min(plan.bytes - written);
            let free = environment.space.free_now(environment.scratch.path());
            if free.is_none_or(|free| free < reserve.saturating_add(ahead)) {
                return Ok(StoppedBy::Space);
            }
            next_check = written + step;
        }
        file.write_all(block).map_err(write_failure)?;
        written += block.len() as u64;
        progress.written += block.len() as u64;
        control.count(CaseKind::Disk, block.len() as u64);
        control.wrote(block.len() as u64);
        let elapsed = started.elapsed();
        trace.push(elapsed, written);
        if elapsed >= plan.limit && written < plan.bytes {
            return Ok(StoppedBy::Time);
        }
    }
    Ok(StoppedBy::Size)
}

fn sequential_read(
    file: &mut File,
    block: &mut [u8],
    plan: &ReadPlan,
    control: &Control<'_>,
    progress: &mut Progress,
) -> Result<(), Abort> {
    let mut trace = Trace::default();
    let mut stopped_by = StoppedBy::Size;
    let mut done = 0;
    let mut position = 0;
    let started = Instant::now();
    while done < plan.bytes || started.elapsed() < plan.at_least {
        control.check()?;
        if position >= plan.bytes {
            file.rewind().map_err(read_failure)?;
            position = 0;
        }
        file.read_exact(block).map_err(read_failure)?;
        black_box(&block);
        position += block.len() as u64;
        done += block.len() as u64;
        progress.read += block.len() as u64;
        control.count(CaseKind::Disk, block.len() as u64);
        control.read(block.len() as u64);
        let elapsed = started.elapsed();
        trace.push(elapsed, done);
        if elapsed >= plan.limit {
            if done < plan.bytes {
                stopped_by = StoppedBy::Time;
            }
            break;
        }
    }
    progress.read_seconds = started.elapsed().as_secs_f64();
    progress.read_phase = Some(summarize(
        &trace,
        Phase {
            find_drop: false,
            stopped_by,
            unusable: (!plan.direct).then_some(Reason::DirectIoUnavailable),
            series_points: wire::SERIES_MAX_POINTS,
        },
    ));
    Ok(())
}

/// The latencies of random operations and the time they took together.
struct Operations {
    latencies: Vec<f64>,
    started: Instant,
}

impl Operations {
    fn start() -> Self {
        Self {
            latencies: Vec::new(),
            started: Instant::now(),
        }
    }

    fn time(&mut self, work: impl FnOnce() -> Result<(), Abort>) -> Result<(), Abort> {
        let started = Instant::now();
        work()?;
        self.latencies
            .push(started.elapsed().as_secs_f64() * 1000.0);
        Ok(())
    }

    fn finish(mut self) -> Option<Random> {
        let elapsed = self.started.elapsed();
        let operations = self.latencies.len() as u64;
        (operations > 0).then(|| Random {
            operations,
            duration_ms: millis(elapsed),
            iops: rounded(operations as f64 / elapsed.as_secs_f64().max(f64::EPSILON)),
            p50_ms: rounded(percentile(&mut self.latencies, 50)),
            p99_ms: rounded(percentile(&mut self.latencies, 99)),
        })
    }
}

fn random_reads(
    file: &mut File,
    block: &mut [u8],
    plan: &RandomPlan,
    control: &Control<'_>,
    progress: &mut Progress,
) -> Result<(), Abort> {
    let slots = plan.available / RANDOM_READ_BYTES;
    let target = &mut block[..to_usize(RANDOM_READ_BYTES)?];
    let mut state = READ_OFFSET_SEED;
    let mut operations = Operations::start();
    for _ in 0..plan.count {
        control.check()?;
        if slots == 0 || operations.started.elapsed() >= plan.limit {
            break;
        }
        state = next_random(state);
        operations.time(|| {
            file.seek(SeekFrom::Start((state % slots) * RANDOM_READ_BYTES))
                .map_err(read_failure)?;
            file.read_exact(target).map_err(read_failure)
        })?;
        black_box(&target);
        progress.read += RANDOM_READ_BYTES;
        control.count(CaseKind::Disk, 1);
        control.read(RANDOM_READ_BYTES);
    }
    progress.random_read = operations.finish();
    Ok(())
}

/// Writes blocks at pseudo-random offsets, each flushed to the drive before the next one starts.
fn random_writes(
    file: &mut File,
    block: &[u8],
    plan: &RandomPlan,
    control: &Control<'_>,
    progress: &mut Progress,
) -> Result<(), Abort> {
    let slots = plan.available / RANDOM_WRITE_BYTES;
    let mut state = WRITE_OFFSET_SEED;
    let mut operations = Operations::start();
    for _ in 0..plan.count {
        control.check()?;
        if slots == 0 || operations.started.elapsed() >= plan.limit {
            break;
        }
        state = next_random(state);
        operations.time(|| {
            file.seek(SeekFrom::Start((state % slots) * RANDOM_WRITE_BYTES))
                .map_err(write_failure)?;
            file.write_all(block).map_err(write_failure)?;
            flush_to_drive(file).map_err(write_failure)
        })?;
        progress.written += RANDOM_WRITE_BYTES;
        control.count(CaseKind::Disk, 1);
        control.wrote(RANDOM_WRITE_BYTES);
    }
    progress.random_write = operations.finish();
    Ok(())
}

/// The four figures of the disk case. The sequential ones are the average of the whole phase, the flush included.
fn metrics(progress: &Progress) -> Vec<Metric> {
    let mut metrics = Vec::new();
    for (name, phase, seconds) in [
        ("sequentialWrite", &progress.write, progress.write_seconds),
        (
            "sequentialRead",
            &progress.read_phase,
            progress.read_seconds,
        ),
    ] {
        if let Some(phase) = phase {
            metrics.push(Metric::new(
                name,
                mib_per_second(phase.bytes, seconds),
                MIB_PER_SECOND,
            ));
        }
    }
    for (name, random) in [
        ("randomRead", progress.random_read),
        ("randomWrite", progress.random_write),
    ] {
        if let Some(random) = random {
            metrics.push(Metric::new(name, random.iops, IOPS));
        }
    }
    metrics
}

/// What the machine draws while nothing of the test runs yet. Empty when it has no sensor.
fn idle_watts(probe: &mut dyn DriveProbe, timing: Timing) -> Vec<f64> {
    let mut samples: Vec<f64> = probe.machine_watts().into_iter().collect();
    if !samples.is_empty() {
        for _ in 1..IDLE_SAMPLES {
            thread::sleep(timing.idle_interval);
            samples.extend(probe.machine_watts());
        }
    }
    samples
}

#[derive(Default)]
struct Watched {
    temperatures: Vec<f64>,
    watts: Vec<f64>,
}

/// Runs `work` while a second thread reads the temperature of the drive and the power of the machine.
fn watch<R>(
    probe: &mut dyn DriveProbe,
    timing: Timing,
    described: &Described,
    power: bool,
    work: impl FnOnce() -> R,
) -> (R, Watched) {
    let temperature = described.temperature.is_ok();
    if !temperature && !power {
        return (work(), Watched::default());
    }
    let done = AtomicBool::new(false);
    let done = &done;
    thread::scope(|scope| {
        let watcher = scope.spawn(move || {
            let mut watched = Watched::default();
            let mut next_power = Instant::now() + timing.power_interval;
            let mut next_temperature = Instant::now() + timing.temperature_interval;
            while !done.load(Ordering::Relaxed) {
                thread::sleep(WATCH_STEP.min(timing.power_interval));
                if power && Instant::now() >= next_power {
                    watched.watts.extend(probe.machine_watts());
                    next_power = Instant::now() + timing.power_interval;
                }
                if temperature && Instant::now() >= next_temperature {
                    watched.temperatures.extend(probe.temperature());
                    next_temperature = Instant::now() + timing.temperature_interval;
                }
            }
            // A run shorter than the interval still gets one reading under load.
            if power && watched.watts.is_empty() {
                watched.watts.extend(probe.machine_watts());
            }
            watched
        });
        let result = work();
        done.store(true, Ordering::Relaxed);
        (result, watcher.join().unwrap_or_default())
    })
}

fn temperature(described: &Described, during: &[f64], after: Option<f64>) -> Temperature {
    let mut missing = Missing::new();
    let before = match described.temperature {
        Ok(celsius) => Some(celsius),
        Err(reason) => {
            for field in ["beforeCelsius", "highestCelsius", "afterCelsius"] {
                missing.insert(field.to_owned(), reason);
            }
            None
        }
    };
    if before.is_some() && after.is_none() {
        missing.insert("afterCelsius".to_owned(), Reason::ReadFailed);
    }
    Temperature {
        before_celsius: before,
        highest_celsius: before
            .into_iter()
            .chain(during.iter().copied())
            .chain(after)
            .reduce(f64::max),
        after_celsius: after,
        missing,
    }
}

fn power(described: &Described, idle: &[f64], test: &[f64]) -> Power {
    let mut missing = Missing::new();
    let mut note = |field: &str, reason: Reason| {
        missing.insert(field.to_owned(), reason);
    };
    let nvme_max_watts = described
        .nvme_max_watts
        .map_err(|reason| note("nvmeMaxWatts", reason))
        .ok();
    let usb_requested_milliamps = described
        .usb_requested_milliamps
        .map_err(|reason| note("usbRequestedMilliamps", reason))
        .ok();
    let typical = |samples: &[f64]| (!samples.is_empty()).then(|| rounded(median(samples)));
    let machine_idle_watts = typical(idle);
    // Some sensors refresh only every few dozen seconds, so a reading that still says what the last idle one said
    // tells nothing about the test. The readings count from the first that moved.
    let fresh = idle
        .last()
        .and_then(|last| test.iter().position(|watts| watts != last))
        .map_or(&[][..], |first| &test[first..]);
    let machine_test_watts = typical(fresh);
    let unmeasured = if machine_idle_watts.is_none() || test.is_empty() {
        Reason::NoSensor
    } else {
        Reason::TestTooShort
    };
    let spread = idle
        .iter()
        .copied()
        .reduce(f64::max)
        .zip(idle.iter().copied().reduce(f64::min))
        .map_or(0.0, |(high, low)| high - low);
    let machine_extra_watts = machine_idle_watts
        .zip(machine_test_watts)
        .map(|(idle, test)| test - idle)
        .filter(|extra| *extra > spread.max(POWER_NOISE_WATTS))
        .map(rounded);
    if machine_idle_watts.is_none() {
        note("machineIdleWatts", Reason::NoSensor);
    }
    if machine_test_watts.is_none() {
        note("machineTestWatts", unmeasured);
    }
    if machine_extra_watts.is_none() {
        note(
            "machineExtraWatts",
            if machine_test_watts.is_none() {
                unmeasured
            } else {
                Reason::BelowNoise
            },
        );
    }
    Power {
        nvme_max_watts,
        usb_requested_milliamps,
        machine_idle_watts,
        machine_test_watts,
        machine_extra_watts,
        missing,
    }
}

fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

fn open_failure(error: io::Error) -> Abort {
    Abort::Failed(format!("opening the test file failed: {error}"))
}

fn write_failure(error: io::Error) -> Abort {
    if error.kind() == io::ErrorKind::StorageFull {
        Abort::Failed("the disk is full".to_owned())
    } else {
        Abort::Failed(format!("writing the test file failed: {error}"))
    }
}

fn read_failure(error: io::Error) -> Abort {
    Abort::Failed(format!("reading the test file failed: {error}"))
}

#[cfg(test)]
mod tests;
