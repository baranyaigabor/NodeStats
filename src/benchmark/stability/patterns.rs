//! The memory patterns of the stability check.
//!
//! Each pattern writes a different word to every 64 bit position of the buffer so that a stuck
//! bit, a bit that flips its neighbour and an address that decodes to the wrong cell all show up
//! as a wrong word on read-back. Every pass of a pattern changes its words, so repeated passes
//! test every bit in both states.

use crate::benchmark::{
    load::Shared,
    memory::{CHUNK_BYTES, WORD_BYTES, allocate},
    model::CaseKind,
    verify::{MAX_RECORDED_MISMATCHES, Mismatch, hex},
    workers::lower_priority,
};
use serde::{Deserialize, Serialize};
use std::{
    hint::black_box,
    sync::atomic::{AtomicU64, Ordering},
};

const WORD_BITS: u64 = u64::BITS as u64;
const EVEN_PASS_WORD: u64 = 0x5555_5555_5555_5555;
const ODD_PASS_WORD: u64 = 0xAAAA_AAAA_AAAA_AAAA;
const RANDOM_SEED: u64 = 0x9E37_79B9_7F4A_7C15;
const MIX_FIRST: u64 = 0xBF58_476D_1CE4_E5B9;
const MIX_SECOND: u64 = 0x94D0_49BB_1331_11EB;

/// A memory pattern.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum MemoryPattern {
    /// One bit set, moving one position further in every word and in every pass.
    WalkingOnes,
    /// Every other bit set, inverted in every pass.
    Alternating,
    /// Every word holds its own address.
    AddressInAddress,
    /// Words from a seeded generator.
    SeededRandom,
}

impl MemoryPattern {
    /// Every pattern, in the order a worker cycles through them.
    pub(crate) const ALL: [Self; 4] = [
        Self::WalkingOnes,
        Self::Alternating,
        Self::AddressInAddress,
        Self::SeededRandom,
    ];

    /// The name a report uses.
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::WalkingOnes => "walking ones",
            Self::Alternating => "alternating bits",
            Self::AddressInAddress => "address in address",
            Self::SeededRandom => "seeded random",
        }
    }

    /// The position of the pattern in [`Self::ALL`].
    pub(crate) const fn slot(self) -> usize {
        match self {
            Self::WalkingOnes => 0,
            Self::Alternating => 1,
            Self::AddressInAddress => 2,
            Self::SeededRandom => 3,
        }
    }

    /// The word the pattern puts at word position `index` in pass `pass`, in a buffer that starts
    /// at address `base`.
    pub(crate) fn word(self, index: u64, pass: u64, base: u64) -> u64 {
        match self {
            Self::WalkingOnes => 1_u64 << ((index + pass) % WORD_BITS),
            Self::Alternating => {
                if pass.is_multiple_of(2) {
                    EVEN_PASS_WORD
                } else {
                    ODD_PASS_WORD
                }
            }
            Self::AddressInAddress => base.wrapping_add(index * WORD_BYTES as u64),
            Self::SeededRandom => random_word(index, pass),
        }
    }
}

fn random_word(index: u64, pass: u64) -> u64 {
    let mut value = RANDOM_SEED
        .wrapping_add(index.wrapping_mul(RANDOM_SEED))
        .wrapping_add(pass.rotate_left(32));
    value = (value ^ (value >> 30)).wrapping_mul(MIX_FIRST);
    value = (value ^ (value >> 27)).wrapping_mul(MIX_SECOND);
    value ^ (value >> 31)
}

/// Writes pass `pass` of `pattern` over `chunk`, which starts at word `first_word` of a buffer at
/// address `base`.
pub(super) fn fill(
    pattern: MemoryPattern,
    chunk: &mut [u8],
    first_word: u64,
    pass: u64,
    base: u64,
) {
    for (offset, word) in chunk.as_chunks_mut::<WORD_BYTES>().0.iter_mut().enumerate() {
        *word = pattern
            .word(first_word + offset as u64, pass, base)
            .to_ne_bytes();
    }
}

/// Compares `chunk` with pass `pass` of `pattern` and returns the byte offsets inside the chunk,
/// the words found and the words expected, for every word that is wrong.
pub(super) fn differences(
    pattern: MemoryPattern,
    chunk: &[u8],
    first_word: u64,
    pass: u64,
    base: u64,
) -> Vec<(usize, u64, u64)> {
    chunk
        .as_chunks::<WORD_BYTES>()
        .0
        .iter()
        .enumerate()
        .filter_map(|(offset, word)| {
            let expected = pattern.word(first_word + offset as u64, pass, base);
            let actual = u64::from_ne_bytes(*word);
            (actual != expected).then_some((offset * WORD_BYTES, actual, expected))
        })
        .collect()
}

/// The completed passes of each pattern.
#[derive(Debug, Default)]
pub(super) struct PassCounters([AtomicU64; MemoryPattern::ALL.len()]);

impl PassCounters {
    pub(super) fn add(&self, pattern: MemoryPattern) {
        self.0[pattern.slot()].fetch_add(1, Ordering::Relaxed);
    }

    pub(super) fn count(&self, pattern: MemoryPattern) -> u64 {
        self.0[pattern.slot()].load(Ordering::Relaxed)
    }
}

/// Cycles through the patterns over a buffer of `bytes` until the run halts, counting every
/// wrong word in the ledger of `shared`.
pub(super) fn memory_worker(index: u32, bytes: u64, shared: &Shared, passes: &PassCounters) {
    lower_priority();
    let mut buffer = match allocate(bytes) {
        Ok(buffer) => buffer,
        Err(_) => {
            shared.fail(CaseKind::Memory, "the memory buffer was refused".to_owned());
            return;
        }
    };
    let base = buffer.as_ptr() as u64;
    let mut pass = 0_u64;
    while !shared.halted() {
        for pattern in MemoryPattern::ALL {
            if shared.halted() {
                return;
            }
            if write_and_check(pattern, &mut buffer, pass, base, index, shared) {
                passes.add(pattern);
            }
        }
        pass += 1;
    }
}

fn write_and_check(
    pattern: MemoryPattern,
    buffer: &mut [u8],
    pass: u64,
    base: u64,
    worker: u32,
    shared: &Shared,
) -> bool {
    let words_per_chunk = (CHUNK_BYTES / WORD_BYTES) as u64;
    for (number, chunk) in buffer.chunks_mut(CHUNK_BYTES).enumerate() {
        if shared.halted() {
            return false;
        }
        fill(pattern, chunk, number as u64 * words_per_chunk, pass, base);
        black_box(&chunk);
        shared
            .counters
            .memory
            .fetch_add(chunk.len() as u64, Ordering::Relaxed);
    }
    for (number, chunk) in buffer.chunks(CHUNK_BYTES).enumerate() {
        if shared.halted() {
            return false;
        }
        let first_word = number as u64 * words_per_chunk;
        let wrong = differences(pattern, black_box(chunk), first_word, pass, base);
        shared
            .counters
            .memory
            .fetch_add(chunk.len() as u64, Ordering::Relaxed);
        record(&wrong, pattern, number, worker, shared);
    }
    true
}

fn record(
    wrong: &[(usize, u64, u64)],
    pattern: MemoryPattern,
    chunk: usize,
    worker: u32,
    shared: &Shared,
) {
    for (counted, &(offset, actual, expected)) in wrong.iter().enumerate() {
        let mismatch = Mismatch {
            case: CaseKind::Memory,
            worker: Some(worker),
            offset: Some((chunk * CHUNK_BYTES + offset) as u64),
            pattern: Some(pattern.name().to_owned()),
            expected: hex(expected),
            actual: hex(actual),
        };
        if counted < MAX_RECORDED_MISMATCHES {
            shared.ledger.record(mismatch);
        } else {
            shared.ledger.add_uncounted(CaseKind::Memory, 1);
        }
    }
}
