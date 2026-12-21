//! The seeded content of the blocks of a verified disk file.
//!
//! Every block carries the same seeded body and a stamp of its own index at both ends, so a
//! block that was corrupted and a block that landed at the wrong offset are both detected, and the
//! check is a fast comparison instead of a regeneration of the data.

use super::{direct_io::AlignedBuffer, disk::fill_deterministically};

const STAMP_BYTES: usize = size_of::<u64>();

/// The expected content of the blocks of one file.
pub(super) struct BlockPattern {
    body: Vec<u8>,
    block: AlignedBuffer,
}

impl BlockPattern {
    /// A pattern for blocks of `block_bytes`, which must be at least two stamps long.
    pub(super) fn new(block_bytes: usize) -> Self {
        let mut body = vec![0; block_bytes];
        fill_deterministically(&mut body);
        let mut block = AlignedBuffer::new(block_bytes);
        block.as_mut_slice().copy_from_slice(&body);
        Self { body, block }
    }

    /// The block to write at block index `index`.
    pub(super) fn block(&mut self, index: u64) -> &[u8] {
        let bytes = self.block.as_mut_slice();
        let last = bytes.len() - STAMP_BYTES;
        bytes[..STAMP_BYTES].copy_from_slice(&index.to_le_bytes());
        bytes[last..].copy_from_slice(&(!index).to_le_bytes());
        self.block.as_slice()
    }

    /// The offset inside the block of the first byte that differs from the content expected at
    /// block index `index`, or `None` when the block is right.
    pub(super) fn first_difference(&self, read: &[u8], index: u64) -> Option<usize> {
        let last = self.body.len() - STAMP_BYTES;
        let stamped = |offset: usize| match offset {
            offset if offset < STAMP_BYTES => index.to_le_bytes()[offset],
            offset if offset >= last => (!index).to_le_bytes()[offset - last],
            offset => self.body[offset],
        };
        if read.len() != self.body.len() {
            return Some(read.len().min(self.body.len()));
        }
        if read[STAMP_BYTES..last] == self.body[STAMP_BYTES..last]
            && read[..STAMP_BYTES] == index.to_le_bytes()
            && read[last..] == (!index).to_le_bytes()
        {
            return None;
        }
        (0..read.len()).find(|&offset| read[offset] != stamped(offset))
    }

    /// The expected word at `offset` of block `index`, as text for a report.
    pub(super) fn expected_word(&self, index: u64, offset: usize) -> u64 {
        let start = offset - offset % STAMP_BYTES;
        let last = self.body.len() - STAMP_BYTES;
        let mut word = [0; STAMP_BYTES];
        word.copy_from_slice(&self.body[start..start + STAMP_BYTES]);
        if start < STAMP_BYTES {
            word = index.to_le_bytes();
        } else if start >= last {
            word = (!index).to_le_bytes();
        }
        u64::from_le_bytes(word)
    }
}
