//! The facts about files that differ by platform: allocated sizes, identity, cloud placeholders, the I/O priority of
//! the scan thread and the volume status the scan shows (search indexing and Time Machine). Everything here only
//! reads. Nothing writes to the volume.

use serde::Serialize;
use std::{
    fs::{Metadata, OpenOptions},
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
    time::UNIX_EPOCH,
};
#[cfg(target_os = "macos")]
use std::{
    sync::atomic::Ordering,
    time::{Duration, Instant},
};

/// What the scan knows about a volume's indexing and backup. A value nobody could tell is `unknown`, and the
/// view hides it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VolumeStatus {
    /// `on`, `off` or `unknown`.
    pub indexing: &'static str,
    /// `destination`, `notDestination` or `unknown`.
    pub time_machine: &'static str,
}

/// The longest a status tool may take. The scan does not wait for a slow tool.
#[cfg(target_os = "macos")]
const STATUS_TIMEOUT: Duration = Duration::from_secs(2);

/// The space a file takes on the volume: the allocated blocks, so sparse files count what they occupy and the
/// totals agree with `du`. A directory's own blocks count too, as `du` counts them.
#[cfg(unix)]
pub(super) fn allocated(_path: &Path, metadata: &Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    // `st_blocks` is always in 512-byte units on macOS and Linux.
    metadata.blocks().saturating_mul(512)
}

/// The space a file takes on the volume: the compressed or sparse size Windows reports. A directory takes none
/// of its own. When Windows cannot tell, the logical size stands in.
#[cfg(windows)]
pub(super) fn allocated(path: &Path, metadata: &Metadata) -> u64 {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::{
        Foundation::GetLastError, Storage::FileSystem::GetCompressedFileSizeW,
    };
    if metadata.is_dir() {
        return 0;
    }
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut high = 0u32;
    // SAFETY: `wide` is a NUL-terminated UTF-16 path that lives for the call, and `high` is a valid out pointer.
    let low = unsafe { GetCompressedFileSizeW(wide.as_ptr(), &mut high) };
    // SAFETY: reading the last error has no preconditions.
    if low == u32::MAX && unsafe { GetLastError() } != 0 {
        return metadata.len();
    }
    (u64::from(high) << 32) | u64::from(low)
}

/// The identity of a file: device and inode. Only meaningful where [`links`] can be above one.
#[cfg(unix)]
pub(super) fn identity(metadata: &Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (metadata.dev(), metadata.ino())
}

#[cfg(not(unix))]
pub(super) fn identity(_metadata: &Metadata) -> (u64, u64) {
    (0, 0)
}

/// How many names a file has. A file with more than one name is counted once.
#[cfg(unix)]
pub(super) fn links(metadata: &Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    metadata.nlink()
}

/// Windows hard links are counted per name here: reading the link count needs a handle per file, which a scan of
/// millions of files cannot afford. The report says so in its notes.
#[cfg(not(unix))]
pub(super) fn links(_metadata: &Metadata) -> u64 {
    1
}

/// The name of the mount a path lives on, as the system reports it. On macOS the data volume is reached through
/// firmlinks (`/Users` lives on `/System/Volumes/Data`), and their stat results can carry the device number of the
/// system volume. The device alone then cannot tell the two apart, but the mount name can.
#[cfg(target_os = "macos")]
pub(super) fn mount_name(path: &Path) -> Option<Vec<u8>> {
    use std::{
        ffi::{CStr, CString},
        os::unix::ffi::OsStrExt,
    };
    let path = CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: `statfs` writes only into the struct it is given, and the path is NUL-terminated.
    let mut info: libc::statfs = unsafe { std::mem::zeroed() };
    // SAFETY: as above.
    if unsafe { libc::statfs(path.as_ptr(), &mut info) } != 0 {
        return None;
    }
    // SAFETY: the system stores a NUL-terminated name in `f_mntonname`.
    let name = unsafe { CStr::from_ptr(info.f_mntonname.as_ptr()) };
    Some(name.to_bytes().to_vec())
}

#[cfg(not(target_os = "macos"))]
pub(super) fn mount_name(_path: &Path) -> Option<Vec<u8>> {
    None
}

/// The mount points of this machine that the device number does not give away. On Linux a bind mount shows a folder of
/// the same file system at a second place, with the same device, so its files would count twice.
#[cfg(target_os = "linux")]
pub(super) fn nested_mounts() -> std::collections::HashSet<PathBuf> {
    crate::volume_drives::mount_points(
        &std::fs::read_to_string("/proc/self/mountinfo").unwrap_or_default(),
    )
}

#[cfg(not(target_os = "linux"))]
pub(super) fn nested_mounts() -> std::collections::HashSet<PathBuf> {
    std::collections::HashSet::new()
}

/// The device a directory or file lives on. A directory on another device is a mount point, and the scan does
/// not enter it.
#[cfg(unix)]
pub(super) fn device(metadata: &Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    metadata.dev()
}

#[cfg(not(unix))]
pub(super) fn device(_metadata: &Metadata) -> u64 {
    0
}

/// Whether an entry is a reparse point on Windows (a junction, a symbolic link or a cloud placeholder folder). The
/// scan never follows one.
#[cfg(windows)]
pub(super) fn is_reparse(metadata: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
pub(super) fn is_reparse(_metadata: &Metadata) -> bool {
    false
}

/// Whether the content of a file is still in the cloud. Such a file is listed but never read: opening it would
/// download it. On macOS that is the `SF_DATALESS` flag, on Windows the recall and offline attributes.
#[cfg(target_os = "macos")]
pub(super) fn is_dataless(metadata: &Metadata) -> bool {
    use std::os::macos::fs::MetadataExt;
    const SF_DATALESS: u32 = 0x4000_0000;
    metadata.st_flags() & SF_DATALESS != 0
}

#[cfg(windows)]
pub(super) fn is_dataless(metadata: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_OFFLINE: u32 = 0x0000_1000;
    const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
    metadata.file_attributes() & (FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)
        != 0
}

#[cfg(not(any(target_os = "macos", windows)))]
pub(super) fn is_dataless(_metadata: &Metadata) -> bool {
    false
}

/// The last modification time in seconds since the epoch, when the platform reports one.
pub(super) fn modified(metadata: &Metadata) -> Option<i64> {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .and_then(|since| i64::try_from(since.as_secs()).ok())
}

/// Opens a file for reading only, without following a link in its last component.
pub(super) fn open_read(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = OpenOptions::new();
    options.read(true);
    no_follow(&mut options);
    options.open(path)
}

#[cfg(unix)]
fn no_follow(options: &mut OpenOptions) {
    use std::os::unix::fs::OpenOptionsExt;
    options.custom_flags(libc::O_NOFOLLOW);
}

#[cfg(windows)]
fn no_follow(options: &mut OpenOptions) {
    use std::os::windows::fs::OpenOptionsExt;
    // FILE_FLAG_OPEN_REPARSE_POINT: a link is opened as itself, never as its target.
    options.custom_flags(0x0020_0000);
}

#[cfg(not(any(unix, windows)))]
fn no_follow(_options: &mut OpenOptions) {}

/// Lowers the I/O priority of the calling thread where the system has a way to do it. Called on the thread that
/// runs the scan, so the rest of the collector keeps its priority.
#[cfg(target_os = "macos")]
pub(crate) fn lower_io_priority() {
    use std::ffi::c_int;
    const IOPOL_TYPE_DISK: c_int = 0;
    const IOPOL_SCOPE_THREAD: c_int = 1;
    const IOPOL_UTILITY: c_int = 4;
    unsafe extern "C" {
        fn setiopolicy_np(iotype: c_int, scope: c_int, policy: c_int) -> c_int;
    }
    // SAFETY: the call only changes the I/O policy of this thread; the result is advisory.
    unsafe {
        setiopolicy_np(IOPOL_TYPE_DISK, IOPOL_SCOPE_THREAD, IOPOL_UTILITY);
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn lower_io_priority() {
    const IOPRIO_WHO_PROCESS: libc::c_long = 1;
    const IOPRIO_CLASS_IDLE: libc::c_long = 3;
    const IOPRIO_CLASS_SHIFT: libc::c_long = 13;
    const THIS_THREAD: libc::c_long = 0;
    // SAFETY: `ioprio_set` takes plain integers and changes only the scheduling class of the calling thread (pid 0).
    unsafe {
        libc::syscall(
            libc::SYS_ioprio_set,
            IOPRIO_WHO_PROCESS,
            THIS_THREAD,
            IOPRIO_CLASS_IDLE << IOPRIO_CLASS_SHIFT,
        );
    }
}

#[cfg(windows)]
pub(crate) fn lower_io_priority() {
    use windows_sys::Win32::System::Threading::{GetCurrentThread, SetThreadPriority};
    const THREAD_MODE_BACKGROUND_BEGIN: i32 = 0x0001_0000;
    // SAFETY: the pseudo-handle of the current thread is always valid for this call.
    unsafe {
        SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN);
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
pub(crate) fn lower_io_priority() {}

/// The indexing and Time Machine status of the volume at `mount`. Only macOS has tools for it that this scan uses;
/// elsewhere both are unknown and the view hides them.
#[cfg(target_os = "macos")]
pub(super) fn volume_status(mount: &Path, cancel: &AtomicBool) -> VolumeStatus {
    VolumeStatus {
        indexing: indexing(mount, cancel),
        time_machine: time_machine(mount, cancel),
    }
}

#[cfg(not(target_os = "macos"))]
pub(super) fn volume_status(_mount: &Path, _cancel: &AtomicBool) -> VolumeStatus {
    VolumeStatus {
        indexing: "unknown",
        time_machine: "unknown",
    }
}

#[cfg(target_os = "macos")]
fn indexing(mount: &Path, cancel: &AtomicBool) -> &'static str {
    let Some(text) = run_with_timeout(
        "/usr/bin/mdutil",
        &["-s".as_ref(), mount.as_os_str()],
        cancel,
    ) else {
        return "unknown";
    };
    let line = text
        .lines()
        .find(|line| line.to_ascii_lowercase().contains("indexing"));
    match line.map(str::to_ascii_lowercase) {
        Some(line) if line.contains("disabled") => "off",
        Some(line) if line.contains("enabled") => "on",
        _ => "unknown",
    }
}

#[cfg(target_os = "macos")]
fn time_machine(mount: &Path, cancel: &AtomicBool) -> &'static str {
    let Some(text) = run_with_timeout("/usr/bin/tmutil", &["destinationinfo".as_ref()], cancel)
    else {
        return "unknown";
    };
    if text.contains("No destinations configured") {
        return "notDestination";
    }
    let wanted = mount.to_string_lossy();
    let is_destination = text.lines().any(|line| {
        line.trim_start()
            .strip_prefix("Mount Point")
            .map(|rest| rest.trim_start().trim_start_matches(':').trim())
            .is_some_and(|point| point == wanted)
    });
    if is_destination {
        "destination"
    } else {
        "notDestination"
    }
}

/// Runs a read-only status tool and returns what it printed, or nothing when it fails takes too long, or the scan was cancelled.
#[cfg(target_os = "macos")]
fn run_with_timeout(
    program: &str,
    args: &[&std::ffi::OsStr],
    cancel: &AtomicBool,
) -> Option<String> {
    use std::{
        io::Read,
        process::{Command, Stdio},
        thread,
    };
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + STATUS_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                let mut text = String::new();
                child.stdout.take()?.read_to_string(&mut text).ok()?;
                return Some(text);
            }
            Ok(None) if Instant::now() < deadline && !cancel.load(Ordering::Relaxed) => {
                thread::sleep(Duration::from_millis(20))
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Err(_) => return None,
        }
    }
}
