//! The deterministic memory bandwidth test.
//!
//! One buffer of the configured size is filled, summed as little-endian 64 bit words and copied a
//! fixed number of passes. A tail shorter than a word is not summed. The buffer is processed in
//! chunks so a cancel request is noticed within a few milliseconds.

use super::{
    control::Control,
    model::{CaseKind, CaseResult, Metric, Settings},
    outcome::{Abort, Measured, conclude, mib_per_second},
    run_live::{PhaseId, PhaseState},
};
use std::{hint::black_box, time::Instant};

pub(super) const CHUNK_BYTES: usize = 8 << 20;
const PASSES: u64 = 4;
pub(super) const WORD_BYTES: usize = size_of::<u64>();
const UNIT: &str = "MiB/s";

/// Measures write, read and copy bandwidth.
pub(super) fn run(settings: &Settings, control: &Control) -> CaseResult {
    let started = Instant::now();
    conclude(CaseKind::Memory, started, measure(settings, control))
}

fn measure(settings: &Settings, control: &Control) -> Result<Measured, Abort> {
    let mut buffer = allocate(settings.memory_bytes)?;
    let length = buffer.len() as u64;
    control.begin(PhaseId::MemoryWrite);
    let ((), write) = timed(|| write_passes(&mut buffer, control))?;
    control.begin(PhaseId::MemoryRead);
    let (sum, read) = timed(|| read_passes(&buffer, control))?;
    let half = buffer.len() / 2;
    control.begin(PhaseId::MemoryCopy);
    let ((), copy) = timed(|| copy_passes(&mut buffer, half, control))?;
    control.end(PhaseState::Done);
    Ok(Measured {
        metrics: vec![
            Metric::new("write", mib_per_second(length * PASSES, write), UNIT),
            Metric::new("read", mib_per_second(length * PASSES, read), UNIT),
            Metric::new("copy", mib_per_second(half as u64 * PASSES, copy), UNIT),
        ],
        checksum: Some(format!("{sum:016x}")),
        io_mode: None,
    })
}

pub(super) fn allocate(bytes: u64) -> Result<Vec<u8>, Abort> {
    let length = usize::try_from(bytes)
        .map_err(|_| Abort::Skipped("the memory size does not fit the address space".to_owned()))?;
    let mut buffer = Vec::new();
    buffer
        .try_reserve_exact(length)
        .map_err(|error| Abort::Skipped(format!("the memory test buffer was refused: {error}")))?;
    buffer.resize(length, 0);
    Ok(buffer)
}

fn timed<T>(work: impl FnOnce() -> Result<T, Abort>) -> Result<(T, f64), Abort> {
    let started = Instant::now();
    let value = work()?;
    Ok((value, started.elapsed().as_secs_f64()))
}

fn write_passes(buffer: &mut [u8], control: &Control) -> Result<(), Abort> {
    for pass in 1..=PASSES {
        let pattern = u8::try_from(pass).unwrap_or(u8::MAX);
        for chunk in buffer.chunks_mut(CHUNK_BYTES) {
            control.check()?;
            chunk.fill(pattern);
            black_box(&chunk);
            control.count(CaseKind::Memory, chunk.len() as u64);
        }
    }
    Ok(())
}

fn read_passes(buffer: &[u8], control: &Control) -> Result<u64, Abort> {
    let mut sum = 0_u64;
    for _ in 0..PASSES {
        for chunk in buffer.chunks(CHUNK_BYTES) {
            control.check()?;
            sum = sum.wrapping_add(black_box(sum_words(chunk)));
            control.count(CaseKind::Memory, chunk.len() as u64);
        }
    }
    Ok(sum)
}

pub(super) fn sum_words(chunk: &[u8]) -> u64 {
    chunk
        .as_chunks::<WORD_BYTES>()
        .0
        .iter()
        .map(|word| u64::from_le_bytes(*word))
        .fold(0, u64::wrapping_add)
}

fn copy_passes(buffer: &mut [u8], half: usize, control: &Control) -> Result<(), Abort> {
    let (source, rest) = buffer.split_at_mut(half);
    let target = &mut rest[..half];
    for _ in 0..PASSES {
        for (from, to) in source
            .chunks(CHUNK_BYTES)
            .zip(target.chunks_mut(CHUNK_BYTES))
        {
            control.check()?;
            to.copy_from_slice(from);
            black_box(&to);
            control.count(CaseKind::Memory, from.len() as u64);
        }
    }
    Ok(())
}
