//! The deterministic disk test.
//!
//! One file of the configured size is written and read back sequentially in fixed blocks, then
//! read at a fixed sequence of random block offsets. The file lives in the program-owned scratch
//! directory and is only written when the volume keeps its reserve of free space. The test of a chosen
//! volume is a test of its own, see [`super::storage`].

use super::{
    control::Control,
    direct_io::{self, Access, AlignedBuffer},
    model::{CaseKind, CaseResult, IoMode, Limits, Metric, RANDOM_READ_BYTES, Settings},
    outcome::{Abort, Measured, conclude, mib_per_second},
    run_live::{PhaseId, PhaseState},
    scratch::{Scratch, SpaceProbe, TEST_FILE},
    volume::went_away,
};
use std::{
    hint::black_box,
    io::{self, Read, Seek, SeekFrom, Write},
    path::Path,
    time::Instant,
};

const MIB_PER_SECOND: &str = "MiB/s";
const IOPS: &str = "IOPS";
const FILL_SEED: u64 = 0xD1B5_4A32_D192_ED03;
const OFFSET_SEED: u64 = 0x94D0_49BB_1331_11EB;
const FIRST_SHIFT: u32 = 13;
const SECOND_SHIFT: u32 = 7;
const THIRD_SHIFT: u32 = 17;

/// What the disk test needs from the run around it.
pub(super) struct Environment<'a> {
    pub scratch: &'a Scratch,
    pub space: &'a dyn SpaceProbe,
    pub limits: &'a Limits,
    /// The mount point of a chosen volume, `None` for the volume of the state directory.
    pub volume: Option<&'a Path>,
}

/// Measures sequential write and read throughput and random read operations per second. The test of a chosen
/// volume is the storage test, see [`super::storage`].
pub(super) fn run(settings: &Settings, environment: &Environment, control: &Control) -> CaseResult {
    let started = Instant::now();
    conclude(
        CaseKind::Disk,
        started,
        measure(settings, environment, control),
    )
}

/// Names a volume that vanished during the test. The drive's own error says little once the volume is gone.
pub(super) fn disconnection(environment: &Environment, abort: Abort) -> Abort {
    match (environment.volume, abort) {
        (Some(mount_point), Abort::Failed(_)) if went_away(mount_point) => Abort::Failed(format!(
            "the volume {} was unmounted or disconnected during the test",
            mount_point.display()
        )),
        (_, abort) => abort,
    }
}

fn measure(
    settings: &Settings,
    environment: &Environment,
    control: &Control,
) -> Result<Measured, Abort> {
    ensure_free_space(settings, environment)?;
    let path = environment.scratch.path().join(TEST_FILE);
    let blocks = settings.disk_bytes / settings.block_bytes;
    let mut buffer = AlignedBuffer::new(to_usize(settings.block_bytes)?);
    fill_deterministically(buffer.as_mut_slice());

    control.begin(PhaseId::DiskWrite);
    let writer = direct_io::open(&path, Access::Write).map_err(open_failure)?;
    let mut file = writer.file;
    let write_seconds = timed(|| {
        write_blocks(&mut file, buffer.as_slice(), blocks, control)?;
        file.sync_all().map_err(write_failure)
    })?;
    drop(file);

    let reader = direct_io::open(&path, Access::Read).map_err(open_failure)?;
    let mut file = reader.file;
    control.begin(PhaseId::DiskRead);
    let read_seconds = timed(|| read_blocks(&mut file, buffer.as_mut_slice(), blocks, control))?;
    control.begin(PhaseId::DiskRandomRead);
    let random_seconds =
        timed(|| random_reads(&mut file, buffer.as_mut_slice(), settings, control))?;
    control.end(PhaseState::Done);

    Ok(Measured {
        metrics: metrics(settings, write_seconds, read_seconds, random_seconds),
        checksum: None,
        io_mode: Some(combined_mode(writer.mode, reader.mode)),
    })
}

fn metrics(settings: &Settings, write: f64, read: f64, random: f64) -> Vec<Metric> {
    let mut metrics = vec![
        Metric::new(
            "sequentialWrite",
            mib_per_second(settings.disk_bytes, write),
            MIB_PER_SECOND,
        ),
        Metric::new(
            "sequentialRead",
            mib_per_second(settings.disk_bytes, read),
            MIB_PER_SECOND,
        ),
    ];
    if settings.random_reads > 0 {
        let operations = f64::from(settings.random_reads);
        metrics.push(Metric::new(
            "randomRead",
            operations / random.max(f64::EPSILON),
            IOPS,
        ));
    }
    metrics
}

/// The mode of the whole test: direct only when both the write and the read were direct.
fn combined_mode(write: IoMode, read: IoMode) -> IoMode {
    if write.direct_io { read } else { write }
}

fn ensure_free_space(settings: &Settings, environment: &Environment) -> Result<(), Abort> {
    let available = environment
        .space
        .available(environment.scratch.path())
        .ok_or_else(|| Abort::Skipped("the free space of the volume is unknown".to_owned()))?;
    let needed = settings
        .disk_bytes
        .saturating_add(environment.limits.reserved_free_bytes);
    if available < needed {
        return Err(Abort::Skipped(format!(
            "not enough free space: {available} bytes available, {needed} needed"
        )));
    }
    Ok(())
}

fn timed(work: impl FnOnce() -> Result<(), Abort>) -> Result<f64, Abort> {
    let started = Instant::now();
    work()?;
    Ok(started.elapsed().as_secs_f64())
}

/// Writes `blocks` copies of `block` and stops at the first error, naming a full disk as such.
pub(super) fn write_blocks<W: Write>(
    writer: &mut W,
    block: &[u8],
    blocks: u64,
    control: &Control,
) -> Result<(), Abort> {
    for _ in 0..blocks {
        control.check()?;
        writer.write_all(block).map_err(write_failure)?;
        control.count(CaseKind::Disk, block.len() as u64);
        control.wrote(block.len() as u64);
    }
    Ok(())
}

fn read_blocks<R: Read>(
    reader: &mut R,
    block: &mut [u8],
    blocks: u64,
    control: &Control,
) -> Result<(), Abort> {
    for _ in 0..blocks {
        control.check()?;
        reader.read_exact(block).map_err(read_failure)?;
        black_box(&block);
        control.count(CaseKind::Disk, block.len() as u64);
        control.read(block.len() as u64);
    }
    Ok(())
}

fn random_reads<R: Read + Seek>(
    reader: &mut R,
    block: &mut [u8],
    settings: &Settings,
    control: &Control,
) -> Result<(), Abort> {
    let slots = settings.disk_bytes / RANDOM_READ_BYTES;
    let target = &mut block[..to_usize(RANDOM_READ_BYTES)?];
    let mut state = OFFSET_SEED;
    for _ in 0..settings.random_reads {
        control.check()?;
        state = next_random(state);
        reader
            .seek(SeekFrom::Start((state % slots) * RANDOM_READ_BYTES))
            .map_err(read_failure)?;
        reader.read_exact(target).map_err(read_failure)?;
        black_box(&target);
        control.count(CaseKind::Disk, 1);
        control.read(RANDOM_READ_BYTES);
    }
    Ok(())
}

pub(super) fn fill_deterministically(block: &mut [u8]) {
    let mut state = FILL_SEED;
    for word in block.chunks_mut(size_of::<u64>()) {
        state = next_random(state);
        let bytes = state.to_le_bytes();
        word.copy_from_slice(&bytes[..word.len()]);
    }
}

pub(super) fn next_random(mut state: u64) -> u64 {
    state ^= state << FIRST_SHIFT;
    state ^= state >> SECOND_SHIFT;
    state ^= state << THIRD_SHIFT;
    state
}

pub(super) fn to_usize(bytes: u64) -> Result<usize, Abort> {
    usize::try_from(bytes)
        .map_err(|_| Abort::Skipped("the block size does not fit the address space".to_owned()))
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
