//! The worker loops of a stress or stability run.
//!
//! Every worker loops its workload until the run raises the halt flag and counts the work it did
//! in a shared counter, which the run turns into a throughput once per second. With
//! `verifyResults` a worker also compares what it computed or read back with what it must be and
//! reports a wrong value to the [`Ledger`].

use super::{
    block_pattern::BlockPattern,
    control::{Control, Stop},
    cpu::{mix, worker_seed},
    memory::{CHUNK_BYTES, WORD_BYTES, allocate, sum_words},
    model::{CaseKind, RunStatus, Settings},
    safety::StopReason,
    verified_file,
    verify::{Ledger, Mismatch, hex},
    workers::{lower_priority, pin_to_core},
};
use std::{
    hint::black_box,
    path::PathBuf,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

const POLL: Duration = Duration::from_millis(50);

/// Rounds of the integer hash between two checks of the halt flag and two verifications.
const CPU_BATCH_ROUNDS: u64 = 1 << 22;
const MIB: u64 = 1 << 20;
const MIN_WORKER_MEMORY_BYTES: u64 = MIB;
const PATTERN_CYCLE: u8 = 250;
const PATTERN_WORD: u64 = 0x0101_0101_0101_0101;

/// The work every worker has done so far, in the unit its workload counts in.
#[derive(Debug, Default)]
pub(super) struct Counters {
    /// Rounds of the integer hash.
    pub cpu: AtomicU64,
    /// Bytes written, read and copied.
    pub memory: AtomicU64,
    /// Bytes written and read back, or random operations in a phase that counts those.
    pub disk: AtomicU64,
    /// Bytes written to the drive under test, for the live record.
    pub written: AtomicU64,
    /// Bytes read from the drive under test, for the live record.
    pub read: AtomicU64,
}

impl Counters {
    /// The work counter of `case`.
    pub(super) fn of(&self, case: CaseKind) -> &AtomicU64 {
        match case {
            CaseKind::Cpu => &self.cpu,
            CaseKind::Memory => &self.memory,
            CaseKind::Disk => &self.disk,
        }
    }
}

/// What every worker shares with the run.
pub(super) struct Shared {
    pub halt: AtomicBool,
    pub counters: Arc<Counters>,
    pub ledger: Ledger,
    pub verify: bool,
    failure: Mutex<Option<(CaseKind, String)>>,
}

impl Shared {
    pub(super) fn new(verify: bool) -> Self {
        Self {
            halt: AtomicBool::new(false),
            counters: Arc::default(),
            ledger: Ledger::default(),
            verify,
            failure: Mutex::new(None),
        }
    }

    /// The same state counting its work into `counters`, so the live record of the run sees it.
    pub(super) fn counting_into(mut self, counters: Option<Arc<Counters>>) -> Self {
        if let Some(counters) = counters {
            self.counters = counters;
        }
        self
    }

    pub(super) fn halted(&self) -> bool {
        self.halt.load(Ordering::Relaxed)
    }

    /// Records that a workload cannot go on and asks every worker to stop.
    pub(super) fn fail(&self, case: CaseKind, reason: String) {
        self.failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get_or_insert((case, reason));
        self.halt.store(true, Ordering::Relaxed);
    }

    /// The first workload failure, if one happened.
    pub(super) fn failure(&self) -> Option<(CaseKind, String)> {
        self.failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
}

/// How many workers run each workload.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Plan {
    pub cpu: u32,
    pub memory: u32,
    pub disk: u32,
}

impl Plan {
    /// Splits `settings.threads` between the workloads the run exercises.
    ///
    /// A single workload gets every thread. The processor and the memory together give the memory a
    /// quarter of the threads, and each of them at least one. The disk gets one extra thread, which
    /// mostly waits for the device.
    pub(super) fn of(settings: &Settings) -> Self {
        let cpu = settings.exercises(CaseKind::Cpu);
        let memory = settings.exercises(CaseKind::Memory);
        let threads = settings.threads.max(1);
        let memory_cap = u32::try_from(settings.memory_bytes / MIN_WORKER_MEMORY_BYTES)
            .unwrap_or(u32::MAX)
            .max(1);
        let (cpu_threads, memory_threads) = match (cpu, memory) {
            (true, true) => {
                let memory_threads = (threads / 4).max(1);
                (
                    threads.saturating_sub(memory_threads).max(1),
                    memory_threads,
                )
            }
            (true, false) => (threads, 0),
            (false, true) => (0, threads),
            (false, false) => (0, 0),
        };
        Self {
            cpu: cpu_threads,
            memory: memory_threads.min(memory_cap),
            disk: u32::from(settings.exercises(CaseKind::Disk)),
        }
    }
}

/// The expected checksum of every processor worker, computed on the calling thread.
pub(super) fn expected_checksums(workers: u32) -> Vec<u64> {
    (0..workers)
        .map(|index| mix(worker_seed(index), CPU_BATCH_ROUNDS))
        .collect()
}

/// Loops the integer hash from the seed of worker `index`.
///
/// With `pinned` the worker pins itself to the core `index` and counts itself there when it worked.
pub(super) fn cpu_worker(
    index: u32,
    shared: &Shared,
    expected: Option<u64>,
    pinned: Option<&AtomicU32>,
) {
    lower_priority();
    if let Some(pinned) = pinned
        && pin_to_core(index as usize)
    {
        pinned.fetch_add(1, Ordering::Relaxed);
    }
    let seed = worker_seed(index);
    while !shared.halted() {
        let state = mix(seed, CPU_BATCH_ROUNDS);
        shared
            .counters
            .cpu
            .fetch_add(CPU_BATCH_ROUNDS, Ordering::Relaxed);
        if let Some(expected) = expected.filter(|&expected| shared.verify && state != expected) {
            shared.ledger.record(Mismatch {
                case: CaseKind::Cpu,
                worker: Some(index),
                offset: None,
                pattern: None,
                expected: hex(expected),
                actual: hex(state),
            });
        }
    }
}

/// Loops write, read and copy passes over a buffer of `bytes`.
pub(super) fn memory_worker(index: u32, bytes: u64, shared: &Shared) {
    lower_priority();
    let mut buffer = match allocate(bytes) {
        Ok(buffer) => buffer,
        Err(_) => {
            shared.fail(CaseKind::Memory, "the memory buffer was refused".to_owned());
            return;
        }
    };
    let mut pattern: u8 = 0;
    while !shared.halted() {
        pattern = pattern % PATTERN_CYCLE + 1;
        write_pass(&mut buffer, pattern, shared);
        read_pass(&buffer, pattern, index, shared);
        copy_pass(&mut buffer, shared);
    }
}

fn write_pass(buffer: &mut [u8], pattern: u8, shared: &Shared) {
    for chunk in buffer.chunks_mut(CHUNK_BYTES) {
        if shared.halted() {
            return;
        }
        chunk.fill(pattern);
        black_box(&chunk);
        shared
            .counters
            .memory
            .fetch_add(chunk.len() as u64, Ordering::Relaxed);
    }
}

fn read_pass(buffer: &[u8], pattern: u8, index: u32, shared: &Shared) {
    let word = u64::from(pattern) * PATTERN_WORD;
    for (number, chunk) in buffer.chunks(CHUNK_BYTES).enumerate() {
        if shared.halted() {
            return;
        }
        let sum = black_box(sum_words(chunk));
        shared
            .counters
            .memory
            .fetch_add(chunk.len() as u64, Ordering::Relaxed);
        let expected = ((chunk.len() / WORD_BYTES) as u64).wrapping_mul(word);
        if shared.verify && sum != expected {
            shared.ledger.record(Mismatch {
                case: CaseKind::Memory,
                worker: Some(index),
                offset: Some((number * CHUNK_BYTES) as u64),
                pattern: Some(format!("uniform byte {pattern:#04x}")),
                expected: hex(expected),
                actual: hex(sum),
            });
        }
    }
}

fn copy_pass(buffer: &mut [u8], shared: &Shared) {
    let half = buffer.len() / 2;
    let (source, rest) = buffer.split_at_mut(half);
    for (from, to) in source
        .chunks(CHUNK_BYTES)
        .zip(rest[..half].chunks_mut(CHUNK_BYTES))
    {
        if shared.halted() {
            return;
        }
        to.copy_from_slice(from);
        black_box(&to);
        shared
            .counters
            .memory
            .fetch_add(from.len() as u64, Ordering::Relaxed);
    }
}

/// What the disk worker writes.
pub(super) struct DiskJob {
    pub path: PathBuf,
    pub blocks: u64,
    pub block_bytes: usize,
}

/// Loops writing the file and reading it back.
pub(super) fn disk_worker(job: &DiskJob, shared: &Shared) {
    lower_priority();
    let mut pattern = BlockPattern::new(job.block_bytes);
    let stop = || shared.halted();
    let count = |direction: &AtomicU64, bytes: u64| {
        shared.counters.disk.fetch_add(bytes, Ordering::Relaxed);
        direction.fetch_add(bytes, Ordering::Relaxed);
    };
    let wrote = |bytes: u64| count(&shared.counters.written, bytes);
    let moved = |bytes: u64| count(&shared.counters.read, bytes);
    while !shared.halted() {
        let written = verified_file::write(&job.path, &mut pattern, job.blocks, &stop, &wrote);
        if let Err(reason) = written {
            shared.fail(CaseKind::Disk, reason);
            return;
        }
        let read = verified_file::verify(
            &job.path,
            &pattern,
            job.blocks,
            job.block_bytes,
            &shared.ledger,
            &stop,
            &moved,
        );
        if let Err(reason) = read {
            shared.fail(CaseKind::Disk, reason);
            return;
        }
    }
}

/// How a load phase ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Ending {
    Finished,
    Stopped(StopReason),
    Failed,
}

impl Ending {
    /// The reason of a stop, when it was one.
    pub(super) fn stop(self) -> Option<StopReason> {
        match self {
            Self::Stopped(reason) => Some(reason),
            Self::Finished | Self::Failed => None,
        }
    }
}

/// Sleeps until `due`, unless the run is cancelled, out of budget or a workload failed first.
pub(super) fn wait_until(due: Instant, control: &Control<'_>, shared: &Shared) -> Option<Ending> {
    while Instant::now() < due {
        if let Err(stop) = control.check() {
            return Some(Ending::Stopped(reason_of(stop)));
        }
        if shared.failure().is_some() {
            return Some(Ending::Failed);
        }
        thread::sleep(POLL.min(due.saturating_duration_since(Instant::now())));
    }
    None
}

fn reason_of(stop: Stop) -> StopReason {
    match stop {
        Stop::Cancelled => StopReason::Cancelled,
        Stop::TimeBudget => StopReason::TimeBudget,
    }
}

/// How a whole run ended: a failed workload or a wrong result fails it, any other early stop
/// cancels it.
pub(super) fn run_status(ending: Ending, failed: bool, verified: bool) -> RunStatus {
    if failed || !verified || ending == Ending::Failed {
        RunStatus::Failed
    } else if ending == Ending::Finished {
        RunStatus::Completed
    } else {
        RunStatus::Cancelled
    }
}
