//! Runs a vendor utility with a hard time and output budget and keeps its exit status.
//!
//! The network sections shell out to tools such as `wg`, `tailscale` and `journalctl`. A stalled
//! tool must never hold a sampler, and a chatty one must never fill memory. The runner kills the
//! child at the deadline, keeps at most the configured number of bytes of each stream and drains
//! the rest, so the child can finish. Unlike [`crate::platform::probe`] it keeps stdout and stderr
//! apart and reports the exit status, which the sections need to tell a denied read from a missing
//! tool.

use std::{
    ffi::OsStr,
    io::{self, Read},
    process::{Command, Stdio},
    thread::{self, JoinHandle},
    time::Duration,
};
use wait_timeout::ChildExt;

/// Time and size limits of one run.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Limits {
    pub timeout: Duration,
    pub max_stdout: usize,
    pub max_stderr: usize,
}

impl Limits {
    /// The largest stderr text kept, enough for any error message of the supported tools.
    const STDERR_BYTES: usize = 8 * 1024;

    /// Limits with the standard stderr budget.
    pub(crate) const fn new(timeout: Duration, max_stdout: usize) -> Self {
        Self {
            timeout,
            max_stdout,
            max_stderr: Self::STDERR_BYTES,
        }
    }
}

/// What one run produced.
#[derive(Debug)]
pub(crate) struct Outcome {
    /// The exit code, or `None` when the process was killed by a signal or at the deadline.
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// Whether stdout held more than the limit, so only its beginning was kept.
    pub truncated: bool,
    /// Whether the process was killed because it ran past the deadline.
    pub timed_out: bool,
}

impl Outcome {
    /// Whether the process exited with code zero within its budget and with complete output.
    pub(crate) fn succeeded(&self) -> bool {
        self.code == Some(0) && !self.timed_out && !self.truncated
    }

    /// The captured stderr as lossy text.
    pub(crate) fn stderr_text(&self) -> String {
        String::from_utf8_lossy(&self.stderr).into_owned()
    }
}

struct Capture {
    bytes: Vec<u8>,
    truncated: bool,
}

fn capture(mut pipe: impl Read + Send + 'static, limit: usize) -> JoinHandle<Capture> {
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let kept = pipe
            .by_ref()
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .is_ok();
        let truncated = bytes.len() > limit;
        bytes.truncate(limit);
        if kept && truncated {
            let _ = io::copy(&mut pipe, &mut io::sink());
        }
        Capture { bytes, truncated }
    })
}

fn join(handle: Option<JoinHandle<Capture>>) -> Capture {
    handle
        .and_then(|handle| handle.join().ok())
        .unwrap_or(Capture {
            bytes: Vec::new(),
            truncated: false,
        })
}

/// Runs `program` with `args` and no stdin. Fails when the program cannot be started.
pub(crate) fn run<I, S>(program: &OsStr, args: I, limits: Limits) -> io::Result<Outcome>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut command = Command::new(program);
    command
        .args(args)
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn()?;
    let stdout = child
        .stdout
        .take()
        .map(|pipe| capture(pipe, limits.max_stdout));
    let stderr = child
        .stderr
        .take()
        .map(|pipe| capture(pipe, limits.max_stderr));
    let (code, timed_out) = match child.wait_timeout(limits.timeout)? {
        Some(status) => (status.code(), false),
        None => {
            let _ = child.kill();
            let _ = child.wait();
            (None, true)
        }
    };
    let stdout = join(stdout);
    let stderr = join(stderr);
    Ok(Outcome {
        code,
        stdout: stdout.bytes,
        stderr: stderr.bytes,
        truncated: stdout.truncated,
        timed_out,
    })
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    const SHORT: Duration = Duration::from_secs(5);

    fn shell(script: &str, limits: Limits) -> Outcome {
        run(OsStr::new("/bin/sh"), ["-c", script], limits).unwrap()
    }

    #[test]
    fn keeps_both_streams_and_the_exit_code_apart() {
        let outcome = shell("echo out; echo err >&2; exit 3", Limits::new(SHORT, 1024));
        assert_eq!(outcome.code, Some(3));
        assert_eq!(outcome.stdout, b"out\n");
        assert_eq!(outcome.stderr_text(), "err\n");
        assert!(!outcome.succeeded());
    }

    #[test]
    fn output_over_the_limit_is_cut_and_marked_but_the_child_still_finishes() {
        let outcome = shell("yes | head -c 100000", Limits::new(SHORT, 100));
        assert_eq!(outcome.stdout.len(), 100);
        assert!(outcome.truncated);
        assert_eq!(outcome.code, Some(0));
        assert!(!outcome.succeeded());
    }

    #[test]
    fn a_stalled_child_is_killed_at_the_deadline() {
        let outcome = shell("sleep 30", Limits::new(Duration::from_millis(200), 1024));
        assert!(outcome.timed_out);
        assert_eq!(outcome.code, None);
        assert!(!outcome.succeeded());
    }

    #[test]
    fn a_missing_program_is_an_error_not_an_outcome() {
        let error = run(
            OsStr::new("/nonexistent/nodestats-tool"),
            std::iter::empty::<&str>(),
            Limits::new(SHORT, 16),
        )
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
    }
}
