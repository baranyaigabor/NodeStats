//! The traversal of one volume.
//!
//! The walk is iterative: a stack of pending directories and a stack of open ones, so the depth of a tree never
//! reaches the call stack. Symbolic links and reparse points are counted as what they are and never entered, and a
//! directory on another device (a nested mount) is not entered either. Memory is bounded by the lists of the top
//! entries, the directories open or pending, and the identities of files with several names. All of them are far fewer
//! than the files of an ordinary volume, and the entry limit bounds them on any other.

use super::{Limits, category::Category, platform};
use serde::Serialize;
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashSet},
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

/// How often the scan reports progress and checks that the volume is still there.
pub(super) const TICK: Duration = Duration::from_millis(500);
/// Read errors after which the scan stops: the drive is failing and every further read makes it worse.
pub(super) const READ_ERROR_LIMIT: u64 = 20;
const DAY_SECONDS: i64 = 86_400;
/// A file not modified for a year counts as old.
pub(super) const OLD_SECONDS: i64 = 365 * DAY_SECONDS;

/// Why a scan ended before it finished. The partial results stay in the report.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Stop {
    Cancelled,
    Disconnected,
    ReadErrors,
    EntryLimit,
}

/// A progress report for the app. It names the scan and counts; it never names a file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Progress {
    pub scan_id: String,
    pub phase: &'static str,
    pub files: u64,
    pub bytes: u64,
}

/// Cancellation, progress and the watch on the volume, shared by the walk and the duplicate check.
pub(super) struct Guard<'a> {
    cancel: &'a AtomicBool,
    mounted: &'a dyn Fn(&Path) -> bool,
    root: &'a Path,
    scan_id: &'a str,
    sink: &'a mut dyn FnMut(&Progress),
    tick: Duration,
    last_tick: Option<Instant>,
    pub read_errors: u64,
}

impl<'a> Guard<'a> {
    pub(super) fn new(
        cancel: &'a AtomicBool,
        mounted: &'a dyn Fn(&Path) -> bool,
        root: &'a Path,
        scan_id: &'a str,
        sink: &'a mut dyn FnMut(&Progress),
        tick: Duration,
    ) -> Self {
        Self {
            cancel,
            mounted,
            root,
            scan_id,
            sink,
            tick,
            last_tick: None,
            read_errors: 0,
        }
    }

    /// Called often. Stops when cancelled; at most `tick` apart it checks the volume and reports progress.
    pub(super) fn check(
        &mut self,
        phase: &'static str,
        files: u64,
        bytes: u64,
    ) -> Result<(), Stop> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err(Stop::Cancelled);
        }
        if self.last_tick.is_some_and(|at| at.elapsed() < self.tick) {
            return Ok(());
        }
        self.last_tick = Some(Instant::now());
        if !(self.mounted)(self.root) {
            return Err(Stop::Disconnected);
        }
        (self.sink)(&Progress {
            scan_id: self.scan_id.to_owned(),
            phase,
            files,
            bytes,
        });
        Ok(())
    }

    /// Counts a read that failed for a reason other than permissions. A volume that vanished ends the scan at once.
    pub(super) fn read_error(&mut self) -> Result<(), Stop> {
        self.read_errors += 1;
        if !(self.mounted)(self.root) {
            return Err(Stop::Disconnected);
        }
        if self.read_errors >= READ_ERROR_LIMIT {
            return Err(Stop::ReadErrors);
        }
        Ok(())
    }
}

/// The totals of a scan. Sizes are allocated sizes; hard links are counted once.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Totals {
    pub files: u64,
    pub folders: u64,
    pub bytes: u64,
    pub entries: u64,
    pub cloud_files: u64,
    pub not_enumerated: u64,
    pub unreadable: u64,
}

/// The space and count of one file category.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Bucket {
    pub bytes: u64,
    pub files: u64,
}

/// A listed entry, ordered by size first so the top lists keep the largest.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Ranked {
    pub bytes: u64,
    pub path: PathBuf,
    pub modified: Option<i64>,
}

/// The `limit` largest items seen so far, in a heap of the smallest kept item.
pub(super) struct TopN<T: Ord> {
    limit: usize,
    heap: BinaryHeap<Reverse<T>>,
}

impl<T: Ord> TopN<T> {
    pub(super) fn new(limit: usize) -> Self {
        Self {
            limit,
            heap: BinaryHeap::new(),
        }
    }

    pub(super) fn push(&mut self, item: T) {
        if self.limit == 0 {
            return;
        }
        if self.heap.len() < self.limit {
            self.heap.push(Reverse(item));
        } else if self.heap.peek().is_some_and(|smallest| item > smallest.0) {
            self.heap.pop();
            self.heap.push(Reverse(item));
        }
    }

    /// The kept items, largest first.
    pub(super) fn into_sorted_desc(self) -> Vec<T> {
        let mut items: Vec<T> = self.heap.into_iter().map(|Reverse(item)| item).collect();
        items.sort_by(|a, b| b.cmp(a));
        items
    }
}

enum Task {
    Enter {
        path: PathBuf,
        own: u64,
        dataless: bool,
    },
    Exit,
}

struct Frame {
    path: PathBuf,
    total: u64,
}

/// The walk of one volume and everything it collects on the way.
pub(super) struct Walker<'a> {
    root_device: u64,
    /// The mount name of the root, where the platform reports one. A folder on the same device but another mount
    /// (a firmlinked data volume on macOS) is not entered either.
    root_mount: Option<Vec<u8>>,
    /// Mount points on the same device, which are not entered either.
    nested: HashSet<PathBuf>,
    limits: &'a Limits,
    pub guard: Guard<'a>,
    cutoff: i64,
    work: Vec<Task>,
    frames: Vec<Frame>,
    pub totals: Totals,
    pub types: [Bucket; Category::ALL.len()],
    links: HashSet<(u64, u64)>,
    pub folders: TopN<Ranked>,
    pub files: TopN<Ranked>,
    pub old: TopN<Ranked>,
    pub unreadable: Vec<PathBuf>,
    pub duplicates: Option<super::duplicates::Candidates>,
}

impl<'a> Walker<'a> {
    pub(super) fn new(
        root_device: u64,
        root_mount: Option<Vec<u8>>,
        limits: &'a Limits,
        guard: Guard<'a>,
        cutoff: i64,
        duplicates: bool,
    ) -> Self {
        Self {
            root_device,
            root_mount,
            nested: platform::nested_mounts(),
            limits,
            guard,
            cutoff,
            work: Vec::new(),
            frames: Vec::new(),
            totals: Totals::default(),
            types: [Bucket::default(); Category::ALL.len()],
            links: HashSet::new(),
            folders: TopN::new(limits.listed),
            files: TopN::new(limits.listed),
            old: TopN::new(limits.listed),
            unreadable: Vec::new(),
            duplicates: duplicates
                .then(|| super::duplicates::Candidates::new(limits.duplicate_candidates)),
        }
    }

    /// Walks the tree under `root`, whose own allocated size is `own`.
    pub(super) fn walk(&mut self, root: PathBuf, own: u64) -> Result<(), Stop> {
        self.work.push(Task::Enter {
            path: root,
            own,
            dataless: false,
        });
        while let Some(task) = self.work.pop() {
            match task {
                Task::Enter {
                    path,
                    own,
                    dataless,
                } => self.enter(path, own, dataless)?,
                Task::Exit => self.exit(),
            }
        }
        Ok(())
    }

    fn enter(&mut self, path: PathBuf, own: u64, dataless: bool) -> Result<(), Stop> {
        self.guard
            .check("listing", self.totals.files, self.totals.bytes)?;
        self.totals.folders += 1;
        self.totals.bytes += own;
        self.frames.push(Frame {
            path: path.clone(),
            total: own,
        });
        self.work.push(Task::Exit);
        if dataless {
            // A folder whose content is still in the cloud is not listed: listing it would download it.
            self.totals.not_enumerated += 1;
            return Ok(());
        }
        match fs::read_dir(&path) {
            Ok(entries) => {
                let mut children = Vec::new();
                for entry in entries {
                    self.guard
                        .check("listing", self.totals.files, self.totals.bytes)?;
                    match entry {
                        Ok(entry) => self.entry(entry.path(), &entry, &mut children)?,
                        Err(error) => self.failed(&error)?,
                    }
                }
                // Pushed in reverse, so the first child is the next one the walk enters.
                self.work.extend(children.into_iter().rev());
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) if error.kind() == ErrorKind::PermissionDenied => {
                self.unreadable_folder(path)
            }
            Err(_) => self.guard.read_error()?,
        }
        Ok(())
    }

    fn entry(
        &mut self,
        path: PathBuf,
        entry: &fs::DirEntry,
        children: &mut Vec<Task>,
    ) -> Result<(), Stop> {
        // `DirEntry::metadata` describes a link itself, not its target.
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(error) => return self.failed(&error),
        };
        self.totals.entries += 1;
        if self.totals.entries > self.limits.max_entries {
            return Err(Stop::EntryLimit);
        }
        if metadata.is_dir() && !platform::is_reparse(&metadata) {
            if platform::device(&metadata) != self.root_device || !self.same_mount(&path) {
                // A mount point of another volume: it is not part of this one.
                return Ok(());
            }
            let own = platform::allocated(&path, &metadata);
            let dataless = platform::is_dataless(&metadata);
            children.push(Task::Enter {
                path,
                own,
                dataless,
            });
            return Ok(());
        }
        self.file(path, &metadata);
        Ok(())
    }

    /// Whether a folder lies on the mount the walk started on. Where the platform cannot tell, the device decides.
    fn same_mount(&self, path: &Path) -> bool {
        if self.nested.contains(path) {
            return false;
        }
        match &self.root_mount {
            Some(root) => platform::mount_name(path).is_none_or(|here| &here == root),
            None => true,
        }
    }

    /// A file, a link or any other entry that is not a folder the walk enters.
    fn file(&mut self, path: PathBuf, metadata: &fs::Metadata) {
        let dataless = platform::is_dataless(metadata);
        let logical = metadata.len();
        let (device, inode) = platform::identity(metadata);
        // The first name of a file with several names counts its blocks; the others count nothing.
        let first = platform::links(metadata) <= 1 || self.links.insert((device, inode));
        let allocated = if first && !dataless {
            platform::allocated(&path, metadata)
        } else {
            0
        };
        if dataless {
            self.totals.cloud_files += 1;
        }
        self.totals.files += 1;
        self.totals.bytes += allocated;
        self.add_to_open_folder(allocated);
        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let category = Category::of(&name);
        let index = Category::ALL
            .iter()
            .position(|&known| known == category)
            .unwrap_or(0);
        self.types[index].bytes += allocated;
        self.types[index].files += 1;
        if first
            && !dataless
            && logical >= super::duplicates::MIN_BYTES
            && let Some(candidates) = self.duplicates.as_mut()
        {
            candidates.add(logical, path.clone(), allocated);
        }
        if allocated == 0 {
            return;
        }
        let modified = platform::modified(metadata);
        let ranked = Ranked {
            bytes: allocated,
            path,
            modified,
        };
        if modified.is_some_and(|at| at < self.cutoff) {
            self.old.push(ranked.clone());
        }
        self.files.push(ranked);
    }

    fn failed(&mut self, error: &std::io::Error) -> Result<(), Stop> {
        match error.kind() {
            ErrorKind::NotFound => Ok(()),
            ErrorKind::PermissionDenied => {
                self.totals.unreadable += 1;
                Ok(())
            }
            _ => self.guard.read_error(),
        }
    }

    fn unreadable_folder(&mut self, path: PathBuf) {
        self.totals.unreadable += 1;
        if self.unreadable.len() < self.limits.listed {
            self.unreadable.push(path);
        }
    }

    fn add_to_open_folder(&mut self, bytes: u64) {
        if let Some(frame) = self.frames.last_mut() {
            frame.total += bytes;
        }
    }

    /// Closes the innermost folder: its total, descendants included, now belongs to its parent.
    fn exit(&mut self) {
        let Some(frame) = self.frames.pop() else {
            return;
        };
        // The root has no parent and is not listed among the folders.
        let Some(parent) = self.frames.last_mut() else {
            return;
        };
        parent.total += frame.total;
        self.folders.push(Ranked {
            bytes: frame.total,
            path: frame.path,
            modified: None,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::TopN;

    #[test]
    fn keeps_the_largest_items_in_order() {
        let mut top = TopN::new(3);
        for value in [5_u64, 1, 9, 3, 7, 2, 8] {
            top.push(value);
        }
        assert_eq!(top.into_sorted_desc(), vec![9, 8, 7]);
    }

    #[test]
    fn a_zero_limit_keeps_nothing() {
        let mut top = TopN::new(0);
        top.push(1_u64);
        assert!(top.into_sorted_desc().is_empty());
    }
}
