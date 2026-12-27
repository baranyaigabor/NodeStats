//! Writing a seeded file and reading it back to compare, shared by the stress and stability modes.
//!
//! The file is written in blocks of the [`BlockPattern`], flushed, and read back through the same
//! direct I/O path the disk test uses. A block that differs is recorded with its byte offset in
//! the file, so the report says where the device returned wrong data.

use super::{
    block_pattern::BlockPattern,
    direct_io::{self, Access, AlignedBuffer},
    model::{CaseKind, IoMode},
    verify::{Ledger, Mismatch, hex},
};
use std::{
    io::{self, Read, Write},
    path::Path,
};

const WORD_BYTES: usize = size_of::<u64>();

/// How a pass over the file ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Pass {
    /// How the file reached the device.
    pub mode: IoMode,
    /// False when the stop request ended the pass before the last block.
    pub finished: bool,
}

/// Writes `blocks` blocks of `pattern` to `path` and flushes them.
///
/// `stop` is asked before every block and `moved` is told how many bytes each block carried.
pub(super) fn write(
    path: &Path,
    pattern: &mut BlockPattern,
    blocks: u64,
    stop: &dyn Fn() -> bool,
    moved: &dyn Fn(u64),
) -> Result<Pass, String> {
    let opened = direct_io::open(path, Access::Write).map_err(|error| failure("open", &error))?;
    let mut file = opened.file;
    for index in 0..blocks {
        if stop() {
            return Ok(Pass {
                mode: opened.mode,
                finished: false,
            });
        }
        let block = pattern.block(index);
        file.write_all(block)
            .map_err(|error| failure("write", &error))?;
        moved(block.len() as u64);
    }
    file.sync_all().map_err(|error| failure("flush", &error))?;
    Ok(Pass {
        mode: opened.mode,
        finished: true,
    })
}

/// Reads `blocks` blocks of `block_bytes` back from `path` and records every block that differs
/// from the content `pattern` expects at its index.
pub(super) fn verify(
    path: &Path,
    pattern: &BlockPattern,
    blocks: u64,
    block_bytes: usize,
    ledger: &Ledger,
    stop: &dyn Fn() -> bool,
    moved: &dyn Fn(u64),
) -> Result<Pass, String> {
    let opened = direct_io::open(path, Access::Read).map_err(|error| failure("open", &error))?;
    let mut file = opened.file;
    let mut read = AlignedBuffer::new(block_bytes);
    for index in 0..blocks {
        if stop() {
            return Ok(Pass {
                mode: opened.mode,
                finished: false,
            });
        }
        file.read_exact(read.as_mut_slice())
            .map_err(|error| failure("read", &error))?;
        moved(block_bytes as u64);
        if let Some(inside) = pattern.first_difference(read.as_slice(), index) {
            ledger.record(mismatch(
                pattern,
                read.as_slice(),
                index,
                inside,
                block_bytes,
            ));
        }
    }
    Ok(Pass {
        mode: opened.mode,
        finished: true,
    })
}

fn mismatch(
    pattern: &BlockPattern,
    read: &[u8],
    index: u64,
    inside: usize,
    block_bytes: usize,
) -> Mismatch {
    let start = inside - inside % WORD_BYTES;
    let mut word = [0; WORD_BYTES];
    let end = (start + WORD_BYTES).min(read.len());
    word[..end - start].copy_from_slice(&read[start..end]);
    Mismatch {
        case: CaseKind::Disk,
        worker: None,
        offset: Some(index * block_bytes as u64 + inside as u64),
        pattern: None,
        expected: hex(pattern.expected_word(index, inside)),
        actual: hex(u64::from_le_bytes(word)),
    }
}

fn failure(action: &str, error: &io::Error) -> String {
    if error.kind() == io::ErrorKind::StorageFull {
        "the disk is full".to_owned()
    } else {
        format!("{action} of the verification file failed: {error}")
    }
}
