//! Opening the test file so the page cache is bypassed, with a recorded fallback.
//!
//! Linux uses `O_DIRECT`, macOS `F_NOCACHE` and Windows `FILE_FLAG_NO_BUFFERING`. When the file
//! system refuses it, for example a RAM disk, the file is opened buffered and the reason goes into
//! the result, because buffered reads may be served from memory.

use super::model::{BLOCK_ALIGNMENT, IoMode};
use std::{
    fs::{File, OpenOptions},
    io,
    path::Path,
};

const BUFFERED: &str = "buffered";

/// An open test file and how it reaches the device.
pub(super) struct Opened {
    pub file: File,
    pub mode: IoMode,
}

/// What the file is opened for. `Update` writes into the file as it is, without truncating it.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Access {
    Write,
    Read,
    Update,
}

/// Opens `path`, direct when the platform and file system allow it and buffered otherwise.
pub(super) fn open(path: &Path, access: Access) -> io::Result<Opened> {
    match open_direct(path, access) {
        Ok(opened) => Ok(opened),
        Err(refusal) => Ok(Opened {
            file: options(access).open(path)?,
            mode: IoMode {
                direct_io: false,
                method: BUFFERED.to_owned(),
                fallback_reason: Some(refusal.to_string()),
            },
        }),
    }
}

fn options(access: Access) -> OpenOptions {
    let mut options = OpenOptions::new();
    match access {
        Access::Write => options.write(true).create(true).truncate(true),
        Access::Read => options.read(true),
        Access::Update => options.read(true).write(true),
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(NO_FOLLOW);
    }
    options
}

/// The test file is never reached through a symbolic link somebody else put in its place.
#[cfg(unix)]
const NO_FOLLOW: i32 = libc::O_NOFOLLOW;

/// Flushes the data of `file` to the drive, not only to the operating system's cache. On macOS `fsync` stops at the
/// drive's own cache, so `F_FULLFSYNC` is asked for first; a file system that refuses it gets `fsync`. Elsewhere
/// `sync_all` is `fsync` on Linux and `FlushFileBuffers` on Windows.
pub(super) fn flush_to_drive(file: &File) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: the descriptor belongs to `file`, which outlives the call, and F_FULLFSYNC takes no argument.
        if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_FULLFSYNC) } != -1 {
            return Ok(());
        }
    }
    file.sync_all()
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
fn direct_mode(method: &str) -> IoMode {
    IoMode {
        direct_io: true,
        method: method.to_owned(),
        fallback_reason: None,
    }
}

#[cfg(target_os = "linux")]
fn open_direct(path: &Path, access: Access) -> io::Result<Opened> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = options(access)
        .custom_flags(libc::O_DIRECT | NO_FOLLOW)
        .open(path)?;
    Ok(Opened {
        file,
        mode: direct_mode("o_direct"),
    })
}

#[cfg(target_os = "macos")]
fn open_direct(path: &Path, access: Access) -> io::Result<Opened> {
    let file = options(access).open(path)?;
    disable_cache(&file)?;
    Ok(Opened {
        file,
        mode: direct_mode("f_nocache"),
    })
}

/// Turns the page cache off for `file` with `F_NOCACHE`. The call only passes a descriptor the
/// caller owns and a plain integer flag.
#[cfg(target_os = "macos")]
fn disable_cache(file: &File) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let result = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_NOCACHE, 1) };
    if result == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(target_os = "windows")]
fn open_direct(path: &Path, access: Access) -> io::Result<Opened> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_NO_BUFFERING: u32 = 0x2000_0000;
    const FILE_FLAG_WRITE_THROUGH: u32 = 0x8000_0000;
    let file = options(access)
        .custom_flags(FILE_FLAG_NO_BUFFERING | FILE_FLAG_WRITE_THROUGH)
        .open(path)?;
    Ok(Opened {
        file,
        mode: direct_mode("no_buffering"),
    })
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn open_direct(_path: &Path, _access: Access) -> io::Result<Opened> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "direct I/O is not supported on this platform",
    ))
}

/// A byte buffer whose start is aligned to [`BLOCK_ALIGNMENT`], as direct I/O requires.
pub(super) struct AlignedBuffer {
    storage: Vec<u8>,
    offset: usize,
    length: usize,
}

impl AlignedBuffer {
    /// A zeroed buffer of `length` bytes.
    pub(super) fn new(length: usize) -> Self {
        let alignment = BLOCK_ALIGNMENT as usize;
        let storage = vec![0; length + alignment];
        let offset = storage.as_ptr().align_offset(alignment);
        Self {
            storage,
            offset,
            length,
        }
    }

    pub(super) fn as_slice(&self) -> &[u8] {
        &self.storage[self.offset..self.offset + self.length]
    }

    pub(super) fn as_mut_slice(&mut self) -> &mut [u8] {
        &mut self.storage[self.offset..self.offset + self.length]
    }
}
