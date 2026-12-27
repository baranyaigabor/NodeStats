//! Ties a follow process to the life of the agent.
//!
//! `docker logs --follow` of a quiet container never writes, so it never notices that nobody reads
//! it any more. Dropping the source kills it, but an agent that is terminated, killed or crashes
//! runs no destructors. The process is therefore also stopped from outside of the agent.
//!
//! On Unix a shell starts a watchdog and then becomes the follow command. The watchdog waits on a
//! pipe whose other end only the agent holds, and both share one process group. So the guard is in
//! place before the command runs, and the group cannot be anyone else's while the watchdog waits.
//! On Windows a job object kills its members when its last handle closes.

#[cfg(unix)]
mod platform {
    use std::{
        io,
        os::unix::process::CommandExt,
        path::Path,
        process::{Child, Command, Stdio},
    };

    /// `$@` is the follow command. A background job reads nothing from standard input, so the
    /// watchdog gets the pipe as descriptor 3, and the command does not get it at all.
    const SCRIPT: &str = r#"exec 3<&0
( read -r unused <&3; kill -9 -$$ ) >/dev/null 2>&1 &
exec "$@" </dev/null 3<&-"#;

    /// Nothing to hold: the watchdog is part of the group of the process.
    pub(in super::super) struct Guard;

    /// The command that runs `program` under a guard. Its pipes are still to be set.
    pub(in super::super) fn command(program: &str, arguments: &[String]) -> io::Result<Command> {
        // The shell would report a missing program only once it runs.
        if program.contains('/') && !Path::new(program).is_file() {
            return Err(io::Error::from(io::ErrorKind::NotFound));
        }
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", SCRIPT, "nodestats-log-guard", program])
            .args(arguments)
            .stdin(Stdio::piped())
            .process_group(0);
        Ok(command)
    }

    pub(in super::super) fn arm(_: &mut Child) -> io::Result<Guard> {
        Ok(Guard)
    }

    /// Kills the process, its watchdog and whatever it started. Must run before the process is
    /// waited for, because waiting closes the pipe.
    pub(in super::super) fn kill(child: &mut Child) {
        if let Ok(group) = i32::try_from(child.id()) {
            unsafe { libc::killpg(group, libc::SIGKILL) };
        }
        let _ = child.kill();
    }
}

#[cfg(windows)]
mod platform {
    use std::{
        io,
        os::windows::{io::AsRawHandle, process::CommandExt},
        process::{Child, Command, Stdio},
    };
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HANDLE},
        System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        },
    };

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// The job of one follow process. Closing it ends the process and what it started.
    pub(in super::super) struct Guard {
        job: HANDLE,
    }

    // A job handle may be closed from any thread.
    unsafe impl Send for Guard {}

    impl Drop for Guard {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.job) };
        }
    }

    /// The command that runs `program`. Its pipes are still to be set.
    pub(in super::super) fn command(program: &str, arguments: &[String]) -> io::Result<Command> {
        let mut command = Command::new(program);
        command
            .args(arguments)
            .stdin(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        Ok(command)
    }

    /// Puts a process that was just started into its job, and stops it when that is impossible.
    pub(in super::super) fn arm(child: &mut Child) -> io::Result<Guard> {
        let armed = job_of(child);
        if armed.is_err() {
            kill(child);
            let _ = child.wait();
        }
        armed
    }

    fn job_of(child: &Child) -> io::Result<Guard> {
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let guard = Guard { job };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let set = unsafe {
            SetInformationJobObject(
                guard.job,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of_val(&limits) as u32,
            )
        };
        if set == 0
            || unsafe { AssignProcessToJobObject(guard.job, child.as_raw_handle().cast()) } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(guard)
    }

    pub(in super::super) fn kill(child: &mut Child) {
        let _ = child.kill();
    }
}

pub(super) use platform::{Guard, arm, command, kill};
