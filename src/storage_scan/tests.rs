//! Tests of the storage scan. Every tree is made in a temporary directory with invented names. The totals are checked
//! against `du`, the detach and mount cases against disk images that the ignored tests create and detach themselves.

use super::{
    walk::{Guard, Walker},
    *,
};
use crate::{
    benchmark::{Mounted, Refusal, Store, is_mounted, resolve_for_scan},
    config::CONFIG_FILE,
    control::LocalBenchmark,
    policy::{self, EntryPoint, Flags},
};
use serde_json::json;
use std::{
    fs::{self, File, Permissions},
    io::Write,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use tempfile::TempDir;

/// A name that must appear in the answer of a scan and nowhere else.
const MARKER: &str = "zq7-private-marker";
const TEST_KEY: &str = "00000000";
const MIB: u64 = 1024 * 1024;

fn always_mounted(_: &Path) -> bool {
    true
}

fn volume(root: &Path) -> Volume<'_> {
    Volume {
        key: TEST_KEY,
        label: "Test volume",
        root,
        file_system: "apfs",
        status: VolumeStatus {
            indexing: "unknown",
            time_machine: "unknown",
        },
    }
}

fn settings<'a>(
    mode: Mode,
    limits: Limits,
    cancel: &'a AtomicBool,
    mounted: &'a dyn Fn(&Path) -> bool,
    tick: Duration,
) -> Settings<'a> {
    Settings {
        scan_id: "scan-1",
        mode,
        limits,
        cancel,
        mounted,
        now: SystemTime::now(),
        tick,
    }
}

type Outcome = (Status, Option<&'static str>, Option<Report>);

/// Scans `root` with the defaults, reporting progress to `progress`.
fn scan(root: &Path, mode: Mode, progress: &mut dyn FnMut(&Progress)) -> Outcome {
    let cancel = AtomicBool::new(false);
    scan_with(
        root,
        settings(
            mode,
            Limits::default(),
            &cancel,
            &always_mounted,
            walk::TICK,
        ),
        progress,
    )
}

fn scan_with(root: &Path, settings: Settings, progress: &mut dyn FnMut(&Progress)) -> Outcome {
    scan_volume(&volume(root), &settings, progress)
}

fn report_of(root: &Path) -> Report {
    let (status, _, report) = scan(root, Mode::Overview, &mut |_| {});
    assert_eq!(status, Status::Completed);
    report.expect("a completed scan has a report")
}

/// The allocated bytes `du` reports for `path`, in bytes. `du` exits non-zero when it meets an unreadable folder, but
/// it still prints the total, which is what is read here.
fn du_bytes(path: &Path) -> u64 {
    let output = Command::new("du")
        .arg("-sk")
        .arg(path)
        .output()
        .expect("du runs");
    let text = String::from_utf8_lossy(&output.stdout);
    let kilobytes: u64 = text
        .split_whitespace()
        .next()
        .and_then(|value| value.parse().ok())
        .expect("du prints a size");
    kilobytes * 1024
}

fn write_bytes(path: &Path, bytes: usize) {
    let mut file = File::create(path).unwrap();
    file.write_all(&vec![0x5a; bytes]).unwrap();
}

/// Sets the modification time of `path` to a date in 2019, with the tool every Unix has.
fn age(path: &Path) {
    let status = Command::new("touch")
        .args(["-t", "201901010000"])
        .arg(path)
        .status()
        .expect("touch runs");
    assert!(status.success());
}

/// The file names of listed paths, in the order given.
fn names<'a>(paths: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    paths
        .into_iter()
        .map(|path| {
            Path::new(path)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned()
        })
        .collect()
}

/// A tree with every shape the walk must handle: hard links, a sparse file, symbolic links, a link loop and a folder
/// nobody can read. Returns the root and the path of the folder that is locked.
fn prepared_tree(parent: &Path) -> PathBuf {
    let root = parent.join("tree");
    fs::create_dir_all(root.join("alpha").join("deeper")).unwrap();
    fs::create_dir_all(root.join("beta")).unwrap();
    write_bytes(&root.join("alpha").join("first.bin"), 300_000);
    write_bytes(&root.join("alpha").join("deeper").join("second.txt"), 5_000);
    write_bytes(&root.join("beta").join("third.dat"), 70_000);
    fs::hard_link(
        root.join("alpha").join("first.bin"),
        root.join("beta").join("first-again.bin"),
    )
    .unwrap();
    {
        let mut sparse = File::create(root.join("sparse.img")).unwrap();
        sparse.write_all(b"head").unwrap();
        sparse.set_len(64 * MIB).unwrap();
    }
    std::os::unix::fs::symlink("alpha/first.bin", root.join("link-to-first")).unwrap();
    // Points back at the top of the tree: following it would never end.
    std::os::unix::fs::symlink(
        "../..",
        root.join("alpha").join("deeper").join("back-to-top"),
    )
    .unwrap();
    let locked = root.join("locked");
    fs::create_dir(&locked).unwrap();
    write_bytes(&locked.join("hidden.bin"), 200_000);
    fs::set_permissions(&locked, Permissions::from_mode(0o000)).unwrap();
    root
}

/// Makes the locked folder readable again, so the temporary directory can be removed.
fn unlock(root: &Path) {
    let _ = fs::set_permissions(root.join("locked"), Permissions::from_mode(0o755));
}

#[test]
fn totals_equal_du_on_a_tree_with_hard_links_sparse_files_links_and_an_unreadable_folder() {
    let dir = TempDir::new().unwrap();
    let root = prepared_tree(dir.path());
    let report = report_of(&root);
    let expected = du_bytes(&root);
    unlock(&root);
    assert_eq!(
        report.totals.bytes, expected,
        "allocated bytes must match du"
    );
    assert_eq!(report.totals.unreadable, 1);
    assert_eq!(
        names(
            report
                .unreadable_folders
                .iter()
                .map(|item| item.path.as_str())
        ),
        vec!["locked".to_owned()]
    );
    // The hard link counts once, the sparse file what it occupies, the loop is not entered.
    let by_type: u64 = report.types.iter().map(|row| row.bytes).sum();
    // Folders have blocks of their own on some file systems, ext4 for one. They belong to no file type.
    let of_folders: u64 = ["", "alpha", "alpha/deeper", "beta", "locked"]
        .iter()
        .map(|folder| fs::metadata(root.join(folder)).unwrap().blocks() * 512)
        .sum();
    assert_eq!(
        by_type + of_folders,
        report.totals.bytes,
        "the files and the folders add up to the total"
    );
}

#[test]
fn the_scan_changes_nothing_on_the_volume() {
    fn snapshot(path: &Path, out: &mut Vec<String>) {
        // The locked folder cannot be listed; what can be listed must not change.
        let Ok(entries) = fs::read_dir(path) else {
            return;
        };
        for entry in entries.flatten() {
            let meta = fs::symlink_metadata(entry.path()).unwrap();
            out.push(format!(
                "{}|{}|{:?}",
                entry.path().display(),
                meta.len(),
                meta.modified().ok()
            ));
            if meta.is_dir() && !meta.file_type().is_symlink() {
                snapshot(&entry.path(), out);
            }
        }
    }
    let dir = TempDir::new().unwrap();
    let root = prepared_tree(dir.path());
    let mut before = Vec::new();
    snapshot(&root, &mut before);
    let _ = scan(&root, Mode::Duplicates, &mut |_| {});
    let mut after = Vec::new();
    snapshot(&root, &mut after);
    unlock(&root);
    assert_eq!(before, after);
}

#[test]
fn the_overview_lists_largest_folders_and_files_and_leaves_the_root_out_of_the_folders() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("tree");
    fs::create_dir_all(root.join("small-folder")).unwrap();
    fs::create_dir_all(root.join("big-folder")).unwrap();
    write_bytes(&root.join("small-folder").join("little.bin"), 10_000);
    write_bytes(&root.join("big-folder").join("large.bin"), 900_000);
    write_bytes(&root.join("medium.bin"), 300_000);
    let report = report_of(&root);
    assert_eq!(
        names(report.files.iter().map(|item| item.path.as_str())),
        vec!["large.bin", "medium.bin", "little.bin"]
    );
    assert_eq!(
        names(report.folders.iter().map(|item| item.path.as_str())),
        vec!["big-folder", "small-folder"]
    );
    assert!(
        report
            .folders
            .iter()
            .all(|folder| folder.path != root.to_string_lossy())
    );
    assert!(
        report
            .files
            .windows(2)
            .all(|pair| pair[0].bytes >= pair[1].bytes)
    );
    let references: Vec<u32> = report
        .folders
        .iter()
        .chain(&report.files)
        .map(|item| item.reference)
        .collect();
    let mut unique = references.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(
        unique.len(),
        references.len(),
        "every listed path has its own reference"
    );
}

#[test]
fn the_space_by_type_follows_the_extensions() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("tree");
    fs::create_dir_all(&root).unwrap();
    write_bytes(&root.join("clip.mov"), 100_000);
    write_bytes(&root.join("notes.pdf"), 50_000);
    write_bytes(&root.join("README"), 10_000);
    let report = report_of(&root);
    let row = |category: category::Category| {
        report
            .types
            .iter()
            .find(|row| row.category == category)
            .unwrap()
    };
    assert_eq!(row(category::Category::Video).files, 1);
    assert_eq!(row(category::Category::Documents).files, 1);
    assert_eq!(row(category::Category::Other).files, 1);
    assert!(row(category::Category::Video).bytes >= 100_000);
}

#[test]
fn files_not_changed_for_a_year_are_listed_as_old() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("tree");
    fs::create_dir_all(&root).unwrap();
    write_bytes(&root.join("archived.bin"), 200_000);
    write_bytes(&root.join("current.bin"), 200_000);
    age(&root.join("archived.bin"));
    let report = report_of(&root);
    assert_eq!(
        names(report.old_files.iter().map(|item| item.path.as_str())),
        vec!["archived.bin"]
    );
    assert!(report.old_files[0].modified_at.is_some());
}

#[test]
fn a_directory_on_another_device_is_not_entered() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("tree");
    fs::create_dir_all(root.join("elsewhere")).unwrap();
    write_bytes(&root.join("here.bin"), 100_000);
    write_bytes(&root.join("elsewhere").join("there.bin"), 100_000);
    let cancel = AtomicBool::new(false);
    let always = |_: &Path| true;
    let limits = Limits::default();
    let mut sink = |_: &Progress| {};
    let guard = Guard::new(&cancel, &always, &root, "scan-1", &mut sink, walk::TICK);
    // Pretend the root lives on another device than its children: every child directory is then a mount point.
    let device = fs::metadata(&root)
        .map(|meta| platform::device(&meta))
        .unwrap();
    let mut walker = Walker::new(device.wrapping_add(1), None, &limits, guard, 0, false);
    walker.walk(root.clone(), 0).unwrap();
    assert_eq!(walker.totals.folders, 1, "only the root is entered");
    assert_eq!(walker.totals.files, 1, "the files of the root are counted");
}

#[test]
fn cancelling_before_the_start_ends_at_once_with_a_partial_report() {
    let dir = TempDir::new().unwrap();
    let root = prepared_tree(dir.path());
    let cancel = AtomicBool::new(true);
    let (status, message, report) = scan_with(
        &root,
        settings(
            Mode::Overview,
            Limits::default(),
            &cancel,
            &always_mounted,
            walk::TICK,
        ),
        &mut |_| {},
    );
    unlock(&root);
    assert_eq!(status, Status::Cancelled);
    assert_eq!(message, Some(CANCELLED));
    assert_eq!(report.expect("the partial report stays").totals.files, 0);
}

#[test]
fn cancelling_inside_the_hashing_of_a_large_file_takes_under_a_second() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("tree");
    fs::create_dir_all(&root).unwrap();
    // Two sparse files of equal size and content: the whole of both must be read to tell them apart from others.
    for name in ["big-one.bin", "big-two.bin"] {
        File::create(root.join(name))
            .unwrap()
            .set_len(2 * 1024 * MIB)
            .unwrap();
    }
    let cancel = Arc::new(AtomicBool::new(false));
    let stopper = {
        let cancel = Arc::clone(&cancel);
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            let asked = Instant::now();
            cancel.store(true, Ordering::Relaxed);
            asked
        })
    };
    let started = Instant::now();
    let (status, _, _) = scan_with(
        &root,
        settings(
            Mode::Duplicates,
            Limits::default(),
            &cancel,
            &always_mounted,
            walk::TICK,
        ),
        &mut |_| {},
    );
    let returned = Instant::now();
    let asked = stopper.join().unwrap();
    assert_eq!(
        status,
        Status::Cancelled,
        "the scan must still be hashing when it is asked to stop"
    );
    assert!(returned > started);
    assert!(
        returned.duration_since(asked) < Duration::from_secs(1),
        "the scan took {:?} to stop",
        returned.duration_since(asked)
    );
}

#[test]
fn a_volume_that_disappears_during_the_scan_ends_it_with_its_message() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("tree");
    fs::create_dir_all(root.join("one").join("two")).unwrap();
    for name in ["a.bin", "b.bin", "c.bin", "d.bin"] {
        write_bytes(&root.join(name), 1_000);
    }
    // Checked at every step: the first three checks see the volume, the rest do not.
    let checks = AtomicUsize::new(0);
    let vanishing = |_: &Path| checks.fetch_add(1, Ordering::Relaxed) < 3;
    let cancel = AtomicBool::new(false);
    let (status, message, report) = scan_with(
        &root,
        settings(
            Mode::Overview,
            Limits::default(),
            &cancel,
            &vanishing,
            Duration::ZERO,
        ),
        &mut |_| {},
    );
    assert_eq!(status, Status::Disconnected);
    assert_eq!(message, Some(DISCONNECTED));
    assert!(report.is_some(), "what was found before is kept");
}

#[test]
fn twenty_read_errors_stop_the_scan_and_a_vanished_volume_stops_it_at_once() {
    let dir = TempDir::new().unwrap();
    let cancel = AtomicBool::new(false);
    let always = |_: &Path| true;
    let mut sink = |_: &Progress| {};
    let mut guard = Guard::new(
        &cancel,
        &always,
        dir.path(),
        "scan-1",
        &mut sink,
        walk::TICK,
    );
    for _ in 0..(walk::READ_ERROR_LIMIT - 1) {
        assert_eq!(guard.read_error(), Ok(()));
    }
    assert_eq!(guard.read_error(), Err(walk::Stop::ReadErrors));
    let gone = |_: &Path| false;
    let mut guard = Guard::new(&cancel, &gone, dir.path(), "scan-1", &mut sink, walk::TICK);
    assert_eq!(guard.read_error(), Err(walk::Stop::Disconnected));
}

#[test]
fn the_entry_limit_and_the_listing_limit_are_applied_and_marked() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("tree");
    fs::create_dir_all(&root).unwrap();
    for index in 0..6 {
        write_bytes(&root.join(format!("file-{index}.bin")), 4_096 * (index + 1));
    }
    let cancel = AtomicBool::new(false);
    let limits = Limits {
        listed: 2,
        ..Limits::default()
    };
    let (status, _, report) = scan_with(
        &root,
        settings(Mode::Overview, limits, &cancel, &always_mounted, walk::TICK),
        &mut |_| {},
    );
    assert_eq!(status, Status::Completed);
    let report = report.unwrap();
    assert_eq!(report.files.len(), 2);

    let cancel = AtomicBool::new(false);
    let limits = Limits {
        max_entries: 3,
        ..Limits::default()
    };
    let (status, message, report) = scan_with(
        &root,
        settings(Mode::Overview, limits, &cancel, &always_mounted, walk::TICK),
        &mut |_| {},
    );
    assert_eq!(status, Status::Partial);
    assert_eq!(message, Some(ENTRY_LIMIT));
    assert!(report.is_some());
}

#[test]
fn identical_files_form_a_group_and_a_hard_link_is_not_a_duplicate() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("tree");
    fs::create_dir_all(root.join("copies")).unwrap();
    let content: Vec<u8> = (0..(3 * MIB as usize))
        .map(|index| (index % 251) as u8)
        .collect();
    fs::write(root.join("copies").join("first.bin"), &content).unwrap();
    fs::write(root.join("second.bin"), &content).unwrap();
    fs::hard_link(
        root.join("copies").join("first.bin"),
        root.join("first-link.bin"),
    )
    .unwrap();
    // Same size, same first 64 KiB, different last byte: found only by the whole-file comparison.
    let mut near = content.clone();
    *near.last_mut().unwrap() ^= 0xff;
    fs::write(root.join("near.bin"), &near).unwrap();
    // Below one MiB: never compared.
    fs::write(root.join("small-one.bin"), vec![1u8; 10_000]).unwrap();
    fs::write(root.join("small-two.bin"), vec![1u8; 10_000]).unwrap();

    let (status, _, report) = scan(&root, Mode::Duplicates, &mut |_| {});
    assert_eq!(status, Status::Completed);
    let duplicates = report.unwrap().duplicates.expect("the duplicate check ran");
    assert_eq!(duplicates.groups_found, 1);
    assert!(!duplicates.bounded);
    let group = &duplicates.groups[0];
    assert_eq!(group.count, 2);
    // The two names of one file count as one member: the group has the file once and the copy.
    let members = names(group.members.iter().map(|member| member.path.as_str()));
    let linked = members
        .iter()
        .filter(|name| name.starts_with("first"))
        .count();
    assert_eq!(
        linked, 1,
        "one name of the hard-linked file is a member: {members:?}"
    );
    assert!(members.contains(&"second.bin".to_owned()));
    assert_eq!(group.reclaimable, group.bytes);
}

#[test]
fn the_candidate_bound_marks_the_duplicates_partial() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("tree");
    fs::create_dir_all(&root).unwrap();
    for index in 0..4 {
        write_bytes(&root.join(format!("same-{index}.bin")), MIB as usize);
    }
    let cancel = AtomicBool::new(false);
    let limits = Limits {
        duplicate_candidates: 2,
        ..Limits::default()
    };
    let (status, message, report) = scan_with(
        &root,
        settings(
            Mode::Duplicates,
            limits,
            &cancel,
            &always_mounted,
            walk::TICK,
        ),
        &mut |_| {},
    );
    assert_eq!(status, Status::Partial);
    assert_eq!(message, Some(CANDIDATE_LIMIT));
    assert!(report.unwrap().duplicates.unwrap().bounded);
}

#[test]
fn the_names_of_the_tree_appear_only_in_the_answer() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("tree");
    fs::create_dir_all(root.join(format!("{MARKER}-folder"))).unwrap();
    write_bytes(
        &root
            .join(format!("{MARKER}-folder"))
            .join(format!("{MARKER}-file.bin")),
        200_000,
    );
    write_bytes(&root.join(format!("{MARKER}-copy.bin")), 200_000);
    fs::write(root.join(format!("{MARKER}-line\nbreak.txt")), b"x").unwrap();
    age(&root.join(format!("{MARKER}-copy.bin")));
    let mut progress_lines = Vec::new();
    let (status, message, report) = scan(&root, Mode::Duplicates, &mut |progress| {
        progress_lines.push(serde_json::to_string(progress).unwrap());
    });
    let answer = Answer {
        id: "scan-1".to_owned(),
        status,
        message,
        report,
    };
    let answer_json = serde_json::to_string(&answer).unwrap();
    assert!(
        answer_json.contains(MARKER),
        "the answer to the app carries the names"
    );
    assert!(
        !answer_json.contains('\n'),
        "the answer is one line of the protocol"
    );
    assert!(
        answer_json.contains("line\\nbreak"),
        "a newline in a name is escaped"
    );
    for line in &progress_lines {
        assert!(
            !line.contains(MARKER),
            "progress carries counts only: {line}"
        );
    }
    assert!(!progress_lines.is_empty());
    assert!(!message.unwrap_or_default().contains(MARKER));
}

#[test]
fn the_largest_report_stays_well_under_the_line_size_the_app_handles() {
    let long = "p".repeat(1000);
    let listed = |count: usize, offset: u32| -> Vec<Listed> {
        (0..count)
            .map(|index| Listed {
                reference: offset + index as u32,
                path: format!("{long}{index}"),
                bytes: 1,
                modified_at: Some(1),
            })
            .collect()
    };
    let members: Vec<Entry> = (0..500)
        .map(|index| Entry {
            reference: 2000 + index,
            path: format!("{long}{index}"),
        })
        .collect();
    let report = Report {
        volume: VolumeInfo {
            key: TEST_KEY.to_owned(),
            label: long.clone(),
            file_system: "apfs".to_owned(),
            shared_space: true,
        },
        started_at: 0,
        finished_at: 0,
        totals: Summary {
            files: 0,
            folders: 0,
            bytes: 0,
            cloud_files: 0,
            not_enumerated: 0,
            unreadable: 0,
            read_errors: 0,
        },
        types: Vec::new(),
        folders: listed(100, 0),
        files: listed(100, 100),
        old_files: listed(100, 200),
        unreadable_folders: members
            .iter()
            .take(100)
            .map(|member| Entry {
                reference: member.reference,
                path: member.path.clone(),
            })
            .collect(),
        duplicates: Some(Duplicates {
            groups_found: 100,
            bounded: true,
            groups: (0..100)
                .map(|_| DuplicateGroup {
                    bytes: 1,
                    reclaimable: 1,
                    count: 5,
                    members: members
                        .iter()
                        .take(5)
                        .map(|m| Entry {
                            reference: m.reference,
                            path: m.path.clone(),
                        })
                        .collect(),
                })
                .collect(),
        }),
        status: VolumeStatus {
            indexing: "unknown",
            time_machine: "unknown",
        },
        notes: vec!["sharedSpace"],
    };
    let line = serde_json::to_string(&Answer {
        id: "scan-1".to_owned(),
        status: Status::Partial,
        message: Some(BUSY),
        report: Some(report),
    })
    .unwrap();
    assert!(line.len() < 1_500_000, "the answer is {} bytes", line.len());
    assert!(!line.contains('\n'));
}

#[test]
fn the_run_is_refused_when_the_policy_turns_the_scan_off_and_on_by_default_for_the_app() {
    let cancel = AtomicBool::new(false);
    let (dir, policy) = policy::testing::handle(EntryPoint::DesktopLocal, Flags::default());
    std::fs::write(dir.path().join(CONFIG_FILE), "allow_storage_scan = false\n").unwrap();
    let answer = run(
        "scan-1",
        TEST_KEY,
        "overview",
        &policy,
        &cancel,
        &mut |_| {},
    );
    assert_eq!(answer.status, Status::Refused);
    assert_eq!(answer.message, Some(DISABLED));

    let (_dir, on) = policy::testing::handle(EntryPoint::DesktopLocal, Flags::default());
    let answer = run("scan-1", TEST_KEY, "overview", &on, &cancel, &mut |_| {});
    assert_ne!(
        answer.message,
        Some(DISABLED),
        "the desktop app allows the scan by default"
    );

    let (_dir, host) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let answer = run("scan-1", TEST_KEY, "overview", &host, &cancel, &mut |_| {});
    assert_eq!(
        answer.message,
        Some(DISABLED),
        "the background agent does not allow it"
    );
}

#[test]
fn read_only_mode_keeps_the_scan_because_it_writes_nothing() {
    let cancel = AtomicBool::new(false);
    let (dir, policy) = policy::testing::handle(EntryPoint::DesktopLocal, Flags::default());
    std::fs::write(dir.path().join(CONFIG_FILE), "read_only = true\n").unwrap();
    let answer = run(
        "scan-1",
        TEST_KEY,
        "overview",
        &policy,
        &cancel,
        &mut |_| {},
    );
    assert_ne!(answer.message, Some(DISABLED));
}

#[test]
fn an_unknown_mode_or_volume_is_refused_before_anything_is_read() {
    let cancel = AtomicBool::new(false);
    let (_dir, policy) = policy::testing::handle(EntryPoint::DesktopLocal, Flags::default());
    let answer = run(
        "scan-1",
        TEST_KEY,
        "delete-everything",
        &policy,
        &cancel,
        &mut |_| {},
    );
    assert_eq!(answer.message, Some(INVALID_MODE));
    let answer = run(
        "scan-1",
        "ffffffff",
        "overview",
        &policy,
        &cancel,
        &mut |_| {},
    );
    assert_eq!(answer.status, Status::Refused);
    assert!(answer.report.is_none());
}

#[test]
fn network_and_virtual_volumes_are_refused_and_read_only_ones_are_not() {
    let mount = Path::new("/Volumes/zq-test-network");
    let key = crate::metrics::id(&mount.to_string_lossy());
    let network = vec![Mounted {
        mount_point: mount.to_path_buf(),
        file_system: "smbfs".to_owned(),
        read_only: false,
        available: 1,
    }];
    assert!(matches!(
        resolve_for_scan(&key, &network),
        Err(Refusal::Network(_))
    ));
    let virtual_volume = vec![Mounted {
        file_system: "devfs".to_owned(),
        ..network[0].clone()
    }];
    assert!(matches!(
        resolve_for_scan(&key, &virtual_volume),
        Err(Refusal::Virtual(_))
    ));
    // A read-only volume is refused by the test, but a scan only reads it.
    let here = std::env::temp_dir();
    let key = crate::metrics::id(&here.to_string_lossy());
    let read_only = vec![Mounted {
        mount_point: here.clone(),
        file_system: "apfs".to_owned(),
        read_only: true,
        available: 0,
    }];
    assert!(resolve_for_scan(&key, &read_only).is_ok());
}

#[test]
fn a_benchmark_and_a_scan_never_run_together() {
    let cancel = AtomicBool::new(false);
    let (dir, policy) = policy::testing::handle(EntryPoint::DesktopLocal, Flags::default());
    std::fs::write(dir.path().join(CONFIG_FILE), "allow_benchmark = true\n").unwrap();
    // A scan holds the run lock while it works. The benchmark asks the same lock.
    let scan_lock = Store::new(dir.path())
        .lock()
        .unwrap()
        .expect("the lock is free");
    let benchmark = LocalBenchmark::new(Arc::clone(&policy));
    let settings = json!({"cases": ["cpu"], "threads": 1, "cpuIterations": 20_000});
    let refused = serde_json::to_value(benchmark.run("b1", settings.clone())).unwrap();
    assert_eq!(refused["failure"]["code"], "benchmarkBusy");
    let answer = run(
        "scan-1",
        TEST_KEY,
        "overview",
        &policy,
        &cancel,
        &mut |_| {},
    );
    assert_eq!(answer.status, Status::Refused);
    assert_eq!(answer.message, Some(BUSY));
    drop(scan_lock);
    // Once the scan let go, the benchmark runs again.
    let started = serde_json::to_value(benchmark.run("b2", settings)).unwrap();
    assert_eq!(started["status"], "succeeded");
}

#[test]
fn a_status_tool_that_is_missing_leaves_the_status_unknown() {
    let status = platform::volume_status(Path::new("/zq-no-such-volume"), &AtomicBool::new(false));
    if cfg!(target_os = "macos") {
        assert_eq!(status.time_machine, "notDestination");
    } else {
        assert_eq!(
            status,
            VolumeStatus {
                indexing: "unknown",
                time_machine: "unknown"
            }
        );
    }
}

#[test]
#[ignore = "creates and detaches a disk image: run with --ignored on macOS"]
fn a_disk_image_detached_during_a_scan_ends_it_as_disconnected() {
    let image = DiskImage::attach("detach");
    // Two identical files of one MiB: candidates of the duplicate check.
    let content = vec![0x33_u8; MIB as usize];
    fs::write(image.mount.join("twin-one.bin"), &content).unwrap();
    fs::write(image.mount.join("twin-two.bin"), &content).unwrap();
    let cancel = AtomicBool::new(false);
    let mounted = |path: &Path| is_mounted(path);
    // The detach happens inside the first progress report, on the scan's own thread, so it lands before the reads
    // start. The volume is then checked at every step, so the next check sees it gone.
    let mut detached = false;
    let (status, message, _) = scan_with(
        &image.mount,
        settings(
            Mode::Duplicates,
            Limits::default(),
            &cancel,
            &mounted,
            Duration::ZERO,
        ),
        &mut |_| {
            if !detached {
                detached = true;
                image.detach_now();
            }
        },
    );
    assert!(detached, "the scan reported progress");
    assert_eq!(status, Status::Disconnected, "detached while scanning");
    assert_eq!(message, Some(DISCONNECTED));
}

#[test]
#[ignore = "creates and detaches disk images: run with --ignored on macOS"]
fn a_nested_mount_is_not_entered() {
    let outer = DiskImage::attach("outer");
    let inner = DiskImage::attach_at("inner", &outer.mount.join("nested-volume"));
    write_bytes(&inner.mount.join("inside.bin"), 300_000);
    write_bytes(&outer.mount.join("outside.bin"), 100_000);
    let report = report_of(&outer.mount);
    drop(inner);
    assert!(
        !report
            .files
            .iter()
            .any(|file| file.path.contains("inside.bin")),
        "a file of the nested volume must not be listed"
    );
    assert_eq!(
        report.totals.files, 1,
        "only the file of the outer volume is counted"
    );
}

/// A small disk image that the test creates in a temporary directory and detaches itself.
struct DiskImage {
    _dir: TempDir,
    mount: PathBuf,
}

impl DiskImage {
    fn attach(name: &str) -> Self {
        let dir = TempDir::new().unwrap();
        let mount = dir.path().join("mounted");
        fs::create_dir(&mount).unwrap();
        Self::attach_into(dir, name, mount)
    }

    fn attach_at(name: &str, mount: &Path) -> Self {
        fs::create_dir_all(mount).unwrap();
        let dir = TempDir::new().unwrap();
        Self::attach_into(dir, name, mount.to_path_buf())
    }

    fn attach_into(dir: TempDir, name: &str, mount: PathBuf) -> Self {
        let image = dir.path().join(format!("{name}.dmg"));
        let created = Command::new("hdiutil")
            .args([
                "create", "-size", "512m", "-fs", "HFS+", "-volname", "ZqTest", "-type", "UDIF",
                "-quiet",
            ])
            .arg(&image)
            .status()
            .expect("hdiutil runs");
        assert!(created.success());
        let attached = Command::new("hdiutil")
            .args([
                "attach",
                "-nobrowse",
                "-noverify",
                "-noautofsck",
                "-quiet",
                "-mountpoint",
            ])
            .arg(&mount)
            .arg(&image)
            .output()
            .expect("hdiutil runs");
        assert!(attached.status.success(), "hdiutil attach failed");
        Self { _dir: dir, mount }
    }

    fn detach_now(&self) {
        let _ = Command::new("hdiutil")
            .args(["detach", "-force", "-quiet"])
            .arg(&self.mount)
            .status();
    }
}

impl Drop for DiskImage {
    fn drop(&mut self) {
        self.detach_now();
    }
}

#[test]
fn the_scan_is_not_part_of_the_capability_report_the_server_reads() {
    let (_dir, policy) = policy::testing::handle(EntryPoint::DesktopLocal, Flags::default());
    let now = policy.fresh();
    assert!(
        now.grants().get(Capability::StorageScan),
        "the desktop app allows it"
    );
    let report = serde_json::to_value(now.grants()).unwrap();
    assert!(
        report.get("storageScan").is_none(),
        "the grants sent to the server omit it: {report}"
    );
    let (_dir, host) = policy::testing::handle(EntryPoint::Host, Flags::default());
    assert!(
        !host.fresh().grants().get(Capability::StorageScan),
        "the agent does not allow it"
    );
}

#[test]
#[ignore = "creates a disk image and scans it once: run with --ignored on macOS"]
fn an_image_scan_totals_equal_du() {
    let image = DiskImage::attach("totals");
    let tree = prepared_tree(&image.mount);
    let report = report_of(&tree);
    let expected = du_bytes(&tree);
    unlock(&tree);
    eprintln!(
        "image scan: bytes {} du {} files {} folders {} unreadable {}",
        report.totals.bytes,
        expected,
        report.totals.files,
        report.totals.folders,
        report.totals.unreadable
    );
    assert_eq!(report.totals.bytes, expected);
}

#[cfg(target_os = "macos")]
#[test]
fn a_folder_of_another_mount_on_the_same_device_is_not_entered() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("tree");
    fs::create_dir_all(root.join("inside")).unwrap();
    write_bytes(&root.join("here.bin"), 100_000);
    write_bytes(&root.join("inside").join("there.bin"), 100_000);
    let cancel = AtomicBool::new(false);
    let always = |_: &Path| true;
    let limits = Limits::default();
    let mut sink = |_: &Progress| {};
    let guard = Guard::new(&cancel, &always, &root, "scan-1", &mut sink, walk::TICK);
    // The root claims another mount than its folders really have: the folder is then another mount.
    let device = fs::metadata(&root)
        .map(|meta| platform::device(&meta))
        .unwrap();
    let mut walker = Walker::new(
        device,
        Some(b"zq-another-mount".to_vec()),
        &limits,
        guard,
        0,
        false,
    );
    walker.walk(root.clone(), 0).unwrap();
    assert_eq!(
        walker.totals.folders, 1,
        "the folder of another mount is not entered"
    );
    assert_eq!(walker.totals.files, 1);
}

#[cfg(target_os = "macos")]
#[test]
fn a_firmlinked_folder_is_on_another_mount_than_the_system_volume() {
    // `/Users` is reached through a firmlink to the data volume. Scanning `/` must not walk into it: the mount names
    // differ even where the device numbers agree.
    let system = platform::mount_name(Path::new("/")).expect("the system volume has a mount name");
    let users = platform::mount_name(Path::new("/Users")).expect("/Users has a mount name");
    assert_ne!(system, users);
    let dir = TempDir::new().unwrap();
    assert_eq!(
        platform::mount_name(dir.path()),
        platform::mount_name(&dir.path().join("..")),
        "a folder and its parent in the same temporary directory share a mount"
    );
}
