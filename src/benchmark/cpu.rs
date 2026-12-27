//! The deterministic processor test.
//!
//! Every worker mixes a fixed number of rounds of an integer hash from a fixed seed. The work and
//! the final checksum are identical on every run, so only the elapsed time varies.

use super::{
    control::{Control, Stop},
    model::{CaseKind, CaseResult, Metric, Settings},
    outcome::{Abort, Measured, conclude},
    run_live::{PhaseId, PhaseState},
};
use std::{hint::black_box, thread, time::Instant};

const CHECK_INTERVAL_ROUNDS: u64 = 1 << 20;
pub(super) const SEED: u64 = 0x9E37_79B9_7F4A_7C15;
const MULTIPLIER: u64 = 0x2545_F491_4F6C_DD1D;
const FIRST_SHIFT: u32 = 13;
const SECOND_SHIFT: u32 = 7;
const THIRD_SHIFT: u32 = 17;
const MEGA: f64 = 1_000_000.0;
const UNIT: &str = "Mops/s";

struct Spin {
    mops: f64,
    checksum: u64,
}

/// Runs the single thread and, when more than one thread is allowed, the multi thread test.
pub(super) fn run(settings: &Settings, control: &Control) -> CaseResult {
    let started = Instant::now();
    conclude(CaseKind::Cpu, started, measure(settings, control))
}

fn measure(settings: &Settings, control: &Control) -> Result<Measured, Abort> {
    control.begin(PhaseId::CpuSingle);
    let single = timed_spin(settings.cpu_iterations, 1, control)?;
    control.end(PhaseState::Done);
    let mut metrics = vec![Metric::new("singleThread", single.mops, UNIT)];
    let mut checksum = single.checksum;
    if settings.threads > 1 {
        control.begin(PhaseId::CpuMulti);
        let multi = timed_spin(settings.cpu_iterations, settings.threads, control)?;
        control.end(PhaseState::Done);
        metrics.push(Metric::new("multiThread", multi.mops, UNIT));
        checksum ^= multi.checksum;
    }
    Ok(Measured {
        metrics,
        checksum: Some(format!("{checksum:016x}")),
        io_mode: None,
    })
}

fn timed_spin(iterations: u64, threads: u32, control: &Control) -> Result<Spin, Abort> {
    let started = Instant::now();
    let finals = thread::scope(|scope| {
        let workers: Vec<_> = (0..threads)
            .map(|index| {
                let seed = worker_seed(index);
                scope.spawn(move || spin(iterations, seed, control))
            })
            .collect();
        workers
            .into_iter()
            .map(|worker| worker.join())
            .collect::<Vec<_>>()
    });
    let seconds = started.elapsed().as_secs_f64();
    let mut checksum = 0;
    for joined in finals {
        let state = joined
            .map_err(|_| Abort::Failed("a processor worker panicked".to_owned()))?
            .map_err(Abort::from)?;
        checksum ^= state;
    }
    let operations = iterations as f64 * f64::from(threads);
    Ok(Spin {
        mops: operations / MEGA / seconds.max(f64::EPSILON),
        checksum,
    })
}

fn spin(iterations: u64, seed: u64, control: &Control) -> Result<u64, Stop> {
    let mut state = seed;
    let mut remaining = iterations;
    while remaining > 0 {
        control.check()?;
        let rounds = remaining.min(CHECK_INTERVAL_ROUNDS);
        state = mix(state, rounds);
        control.count(CaseKind::Cpu, rounds);
        remaining -= rounds;
    }
    Ok(state)
}

/// The seed of the worker with index `index`. Every worker of a run starts from its own seed, so a
/// single faulty core produces a checksum no other worker could produce.
pub(super) fn worker_seed(index: u32) -> u64 {
    SEED.wrapping_add(u64::from(index))
}

/// The state after `rounds` rounds of the integer hash started from `state`.
pub(super) fn mix(mut state: u64, rounds: u64) -> u64 {
    for _ in 0..rounds {
        state ^= state << FIRST_SHIFT;
        state ^= state >> SECOND_SHIFT;
        state ^= state << THIRD_SHIFT;
        state = state.wrapping_mul(MULTIPLIER);
    }
    black_box(state)
}
