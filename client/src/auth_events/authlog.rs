//! Incremental reading of `auth.log` or `secure` that survives log rotation.
//!
//! A position is the pair of file identity (inode) and byte offset. When the identity of the file at
//! the log path changed, the log was rotated: the rest of the old file is read first, found by its
//! identity next to the log path, and then the new file from its start. A file that shrank was
//! truncated in place and is read from its start, unless it grew past the saved offset again
//! between two passes, which cannot be told apart from an append. Only complete lines are
//! consumed, so a line that is still being written is read on the next pass.

use crate::section_wire::SourceStatus;
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, Metadata},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

/// The most bytes one pass reads from one file.
pub(crate) const MAX_READ_BYTES: u64 = 2 * 1024 * 1024;
/// How far back the very first pass starts.
pub(crate) const FIRST_READ_BYTES: u64 = 1024 * 1024;
const MAX_SIBLINGS: usize = 64;
const COMPRESSED_SUFFIXES: [&str; 5] = [".gz", ".xz", ".bz2", ".zst", ".lz4"];

/// A reading position inside one log file.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Mark {
    pub inode: u64,
    pub offset: u64,
}

/// One complete line with the position of its first byte.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct RawLine {
    pub inode: u64,
    pub offset: u64,
    pub text: String,
}

/// The lines of one pass and the position reached in every file the pass read, oldest file first.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Batch {
    pub lines: Vec<RawLine>,
    pub marks: Vec<Mark>,
}

impl Batch {
    /// The position to continue from: the end of the file the log path points to now.
    #[cfg(test)]
    pub(crate) fn resume_at(&self) -> Option<Mark> {
        self.marks.last().copied()
    }
}

#[cfg(unix)]
fn inode_of(meta: &Metadata) -> u64 {
    std::os::unix::fs::MetadataExt::ino(meta)
}

#[cfg(not(unix))]
fn inode_of(_meta: &Metadata) -> u64 {
    0
}

fn status_of(error: &io::Error) -> SourceStatus {
    match error.kind() {
        io::ErrorKind::PermissionDenied => SourceStatus::Denied,
        io::ErrorKind::NotFound => SourceStatus::Unsupported,
        _ => SourceStatus::Unknown,
    }
}

fn split_lines(inode: u64, start: u64, buffer: &[u8], capped: bool) -> (Vec<RawLine>, u64) {
    let complete = match buffer.iter().rposition(|byte| *byte == b'\n') {
        Some(last) => last + 1,
        None if capped => buffer.len(),
        None => 0,
    };
    let mut lines = Vec::new();
    let mut at = 0usize;
    for piece in buffer[..complete].split_inclusive(|byte| *byte == b'\n') {
        let text = String::from_utf8_lossy(piece)
            .trim_end_matches(['\n', '\r'])
            .to_owned();
        if !text.is_empty() {
            lines.push(RawLine {
                inode,
                offset: start + at as u64,
                text,
            });
        }
        at += piece.len();
    }
    (lines, start + complete as u64)
}

fn read_file(
    path: &Path,
    expected: Option<u64>,
    from: Start,
) -> Result<Option<Pass>, SourceStatus> {
    let mut file = File::open(path).map_err(|error| status_of(&error))?;
    let meta = file.metadata().map_err(|error| status_of(&error))?;
    let inode = inode_of(&meta);
    if expected.is_some_and(|wanted| wanted != inode) {
        return Ok(None);
    }
    let size = meta.len();
    let (mut start, skip_partial) = match from {
        Start::At(offset) if offset <= size => (offset, false),
        Start::At(_) | Start::Beginning => (0, false),
        Start::Recent => {
            let start = size.saturating_sub(FIRST_READ_BYTES);
            (start, start > 0)
        }
    };
    file.seek(SeekFrom::Start(start))
        .map_err(|error| status_of(&error))?;
    let mut buffer = Vec::new();
    (&mut file)
        .take(MAX_READ_BYTES)
        .read_to_end(&mut buffer)
        .map_err(|error| status_of(&error))?;
    let capped = buffer.len() as u64 == MAX_READ_BYTES && start + MAX_READ_BYTES < size;
    let mut body = buffer.as_slice();
    if skip_partial {
        let skipped = body
            .iter()
            .position(|byte| *byte == b'\n')
            .map_or(body.len(), |at| at + 1);
        body = &body[skipped..];
        start += skipped as u64;
    }
    let (lines, end) = split_lines(inode, start, body, capped);
    Ok(Some(Pass {
        lines,
        marks: vec![Mark { inode, offset: end }],
        more: capped,
    }))
}

#[derive(Clone, Copy)]
enum Start {
    Beginning,
    Recent,
    At(u64),
}

struct Pass {
    lines: Vec<RawLine>,
    marks: Vec<Mark>,
    more: bool,
}

fn rotated_copy(current: &Path, inode: u64) -> Option<PathBuf> {
    let parent = current.parent()?;
    let name = current.file_name()?.to_str()?;
    let numbered = PathBuf::from(format!("{}.1", current.display()));
    let siblings = fs::read_dir(parent)
        .ok()?
        .flatten()
        .take(MAX_SIBLINGS)
        .map(|entry| entry.path());
    std::iter::once(numbered)
        .chain(siblings.filter(|path| {
            path.file_name()
                .and_then(|sibling| sibling.to_str())
                .is_some_and(|sibling| {
                    sibling != name
                        && (sibling.starts_with(&format!("{name}-"))
                            || sibling.starts_with(&format!("{name}.")))
                        && !COMPRESSED_SUFFIXES
                            .iter()
                            .any(|suffix| sibling.ends_with(suffix))
                })
        }))
        .find(|path| {
            fs::metadata(path).is_ok_and(|meta| meta.is_file() && inode_of(&meta) == inode)
        })
}

/// Reads the lines written since `previous` from the first existing path in `candidates`.
pub(crate) fn read_incremental(
    candidates: &[PathBuf],
    previous: Option<Mark>,
) -> Result<Batch, SourceStatus> {
    let current = candidates
        .iter()
        .find(|path| path.exists())
        .ok_or(SourceStatus::Unsupported)?;
    let meta = fs::metadata(current).map_err(|error| status_of(&error))?;
    let inode = inode_of(&meta);
    let pass = match previous {
        None => read_file(current, None, Start::Recent)?,
        Some(mark) if mark.inode == inode => {
            read_file(current, Some(inode), Start::At(mark.offset))?
        }
        Some(mark) => return read_after_rotation(current, mark),
    };
    pass.map(batch_of).ok_or(SourceStatus::Unknown)
}

fn read_after_rotation(current: &Path, mark: Mark) -> Result<Batch, SourceStatus> {
    let old = rotated_copy(current, mark.inode).and_then(|path| {
        read_file(&path, Some(mark.inode), Start::At(mark.offset))
            .ok()
            .flatten()
    });
    match old {
        Some(tail) if tail.more => Ok(batch_of(tail)),
        Some(mut tail) => {
            let rest = read_file(current, None, Start::Beginning)?.ok_or(SourceStatus::Unknown)?;
            tail.lines.extend(rest.lines);
            tail.marks.extend(rest.marks);
            Ok(batch_of(tail))
        }
        None => read_file(current, None, Start::Beginning)?
            .map(batch_of)
            .ok_or(SourceStatus::Unknown),
    }
}

fn batch_of(pass: Pass) -> Batch {
    Batch {
        lines: pass.lines,
        marks: pass.marks,
    }
}
