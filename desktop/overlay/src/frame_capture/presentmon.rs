use std::ffi::c_void;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

use super::{FrameRate, FrameReading};
use crate::desktop_target::FrameTarget;
use crate::presentmon_csv::{Displays, Fields};

struct CaptureJob(HANDLE);

impl CaptureJob {
    fn new() -> Option<Self> {
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return None;
        }
        let job = Self(handle);
        let mut options = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        options.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let result = unsafe {
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&options as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast::<c_void>(),
                std::mem::size_of_val(&options) as u32,
            )
        };
        (result != 0).then_some(job)
    }

    fn attach(&self, child: &Child) -> bool {
        unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle() as HANDLE) != 0 }
    }
}

impl Drop for CaptureJob {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

pub(super) struct Capture {
    child: Child,
    executable: PathBuf,
    session: String,
    displays: Arc<Mutex<Displays>>,
    _job: CaptureJob,
}

impl Capture {
    pub(super) fn open(target: FrameTarget) -> Option<Self> {
        let executable = std::env::current_exe()
            .ok()?
            .with_file_name("PresentMon.exe");
        let session = format!("NodeStats-HUD-{}", std::process::id());
        let job = CaptureJob::new()?;
        let mut child = Command::new(&executable)
            .args([
                "--process_id",
                &target.pid.to_string(),
                "--session_name",
                &session,
                "--stop_existing_session",
                "--terminate_on_proc_exit",
                "--output_stdout",
                "--no_console_stats",
                "--v2_metrics",
                "--exclude_dropped",
                "--no_track_gpu",
                "--no_track_input",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        if !job.attach(&child) {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        let output = child.stdout.take()?;
        let displays = Arc::new(Mutex::new(Displays::default()));
        let readings = Arc::clone(&displays);
        thread::spawn(move || {
            let mut reader = csv::ReaderBuilder::new().flexible(true).from_reader(output);
            let Some(fields) = reader.headers().ok().and_then(Fields::from_header) else {
                return;
            };
            let mut row = csv::StringRecord::new();
            while reader.read_record(&mut row).unwrap_or(false) {
                if let Some((chain, duration)) = fields.display(&row, target.pid) {
                    if let Ok(mut readings) = readings.lock() {
                        readings.push(chain, duration, Instant::now());
                    }
                }
            }
        });
        Some(Self {
            child,
            executable,
            session,
            displays,
            _job: job,
        })
    }

    pub(super) fn sample(&mut self) -> Result<FrameReading, ()> {
        if self.child.try_wait().map_err(|_| ())?.is_some() {
            return Err(());
        }
        let displays = self.displays.lock().map_err(|_| ())?;
        let now = Instant::now();
        let (rate, stats) = displays.rate_and_stats(now);
        Ok(FrameReading {
            rate: rate.map(|value| FrameRate {
                value,
                estimated: false,
            }),
            stats,
        })
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(None)) {
            return;
        }
        // Ask the helper to tear down its own ETW session before closing the job.
        // The worker has a bounded wait even if ETW access changes mid-capture.
        if let Ok(mut stopper) = Command::new(&self.executable)
            .args([
                "--terminate_existing_session",
                "--session_name",
                &self.session,
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            let deadline = Instant::now() + Duration::from_millis(300);
            while Instant::now() < deadline {
                if !matches!(stopper.try_wait(), Ok(None)) {
                    break;
                }
                thread::sleep(Duration::from_millis(15));
            }
            if matches!(stopper.try_wait(), Ok(None)) {
                let _ = stopper.kill();
                let _ = stopper.wait();
            }
        }
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}
