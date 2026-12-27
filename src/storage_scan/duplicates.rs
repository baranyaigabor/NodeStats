//! The duplicate check. Files of equal size from 1 MiB up are compared by content: the first 64 KiB with SHA-256, then
//! the whole file of those that still match. Only files of equal size are ever read, and only the candidates the walk
//! kept are compared; the walk keeps at most a fixed number of them, and the result says so when that bound is reached.
//!
//! Nothing is written. Files are opened read-only without following a link, and cloud placeholders never reach this
//! module: the walk leaves them out.

use super::{
    platform,
    walk::{Guard, Stop},
};
use ring::digest;
use std::{
    collections::HashMap,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
};

/// Files smaller than this are not compared. Such duplicates free too little to be worth the reads.
pub(super) const MIN_BYTES: u64 = 1024 * 1024;
const PREFIX_BYTES: u64 = 64 * 1024;
const CHUNK_BYTES: usize = 1024 * 1024;

/// The candidates of the walk, grouped by logical size.
pub(super) struct Candidates {
    limit: usize,
    count: usize,
    /// Set when a candidate was refused because the bound was reached.
    pub bounded: bool,
    by_size: HashMap<u64, Vec<Candidate>>,
}

struct Candidate {
    path: PathBuf,
    allocated: u64,
}

impl Candidates {
    pub(super) fn new(limit: usize) -> Self {
        Self {
            limit,
            count: 0,
            bounded: false,
            by_size: HashMap::new(),
        }
    }

    /// Keeps a file of `logical` bytes. A file past the bound is refused and marks the result as partial.
    pub(super) fn add(&mut self, logical: u64, path: PathBuf, allocated: u64) {
        if self.count >= self.limit {
            self.bounded = true;
            return;
        }
        self.count += 1;
        self.by_size
            .entry(logical)
            .or_default()
            .push(Candidate { path, allocated });
    }
}

/// Files with the same content.
pub(super) struct Group {
    /// The allocated size of one member.
    pub allocated: u64,
    pub members: Vec<PathBuf>,
}

impl Group {
    /// The space that would be freed by keeping one member.
    pub(super) fn reclaimable(&self) -> u64 {
        self.allocated
            .saturating_mul(self.members.len().saturating_sub(1) as u64)
    }
}

/// The groups of identical files, largest reclaimable space first, and whether the candidate bound was reached.
pub(super) fn find(candidates: Candidates, guard: &mut Guard) -> Result<(Vec<Group>, bool), Stop> {
    let bounded = candidates.bounded;
    let mut by_size: Vec<(u64, Vec<Candidate>)> = candidates
        .by_size
        .into_iter()
        .filter(|(_, list)| list.len() > 1)
        .collect();
    by_size.sort_by_key(|(size, _)| *size);

    let mut buffer = vec![0u8; CHUNK_BYTES];
    let mut progress = Progress::default();
    let mut groups = Vec::new();
    for (size, list) in by_size {
        // The first 64 KiB, then the whole file of the files that still match.
        let mut by_prefix: HashMap<[u8; 32], Vec<Candidate>> = HashMap::new();
        for candidate in list {
            if let Some(digest) = digest_of(
                &candidate.path,
                PREFIX_BYTES,
                guard,
                &mut buffer,
                &mut progress,
                "partial-hash",
            )? {
                by_prefix.entry(digest).or_default().push(candidate);
            }
        }
        for (_, matching) in by_prefix.into_iter().filter(|(_, list)| list.len() > 1) {
            if size <= PREFIX_BYTES {
                push_group(&mut groups, matching);
                continue;
            }
            let mut by_content: HashMap<[u8; 32], Vec<Candidate>> = HashMap::new();
            for candidate in matching {
                if let Some(digest) = digest_of(
                    &candidate.path,
                    u64::MAX,
                    guard,
                    &mut buffer,
                    &mut progress,
                    "full-hash",
                )? {
                    by_content.entry(digest).or_default().push(candidate);
                }
            }
            for (_, same) in by_content.into_iter().filter(|(_, list)| list.len() > 1) {
                push_group(&mut groups, same);
            }
        }
    }
    groups.sort_by_key(|group| std::cmp::Reverse(group.reclaimable()));
    Ok((groups, bounded))
}

fn push_group(groups: &mut Vec<Group>, mut list: Vec<Candidate>) {
    list.sort_by(|a, b| a.path.cmp(&b.path));
    let allocated = list.first().map_or(0, |candidate| candidate.allocated);
    groups.push(Group {
        allocated,
        members: list.into_iter().map(|candidate| candidate.path).collect(),
    });
}

#[derive(Default)]
struct Progress {
    files: u64,
    bytes: u64,
}

/// SHA-256 of the first `limit` bytes of a file. `None` when the file could not be read; that file is left out of
/// the comparison. Cancellation and the watch on the volume are checked for every chunk, so a large file stops at once.
fn digest_of(
    path: &Path,
    limit: u64,
    guard: &mut Guard,
    buffer: &mut [u8],
    progress: &mut Progress,
    phase: &'static str,
) -> Result<Option<[u8; 32]>, Stop> {
    let mut file = match platform::open_read(path) {
        Ok(file) => file,
        Err(error) => {
            return match error.kind() {
                ErrorKind::PermissionDenied | ErrorKind::NotFound => Ok(None),
                _ => {
                    guard.read_error()?;
                    Ok(None)
                }
            };
        }
    };
    let mut context = digest::Context::new(&digest::SHA256);
    let mut remaining = limit;
    loop {
        guard.check(phase, progress.files, progress.bytes)?;
        let wanted = usize::try_from(remaining.min(buffer.len() as u64)).unwrap_or(buffer.len());
        if wanted == 0 {
            break;
        }
        match file.read(&mut buffer[..wanted]) {
            Ok(0) => break,
            Ok(read) => {
                context.update(&buffer[..read]);
                remaining -= read as u64;
                progress.bytes += read as u64;
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(_) => {
                guard.read_error()?;
                return Ok(None);
            }
        }
    }
    progress.files += 1;
    let mut out = [0u8; 32];
    out.copy_from_slice(context.finish().as_ref());
    Ok(Some(out))
}
