#[cfg(any(target_os = "linux", target_os = "windows", test))]
use crate::scheduler::Availability;
use crate::{
    metrics::Metric,
    scheduler::{Context, Handle, Provider, Registration, Scheduler, SectionReport, Tier},
};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::{
    io::{ErrorKind, Read},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread,
    time::{Duration, Instant},
};
use wait_timeout::ChildExt;

/// Run vendor utilities off the sampler thread and discard stalled or oversized output.
pub fn probe(program: &str, args: &[&str]) -> Option<Vec<u8>> {
    probe_runtime(program, args, Duration::from_secs(4), false)
}

pub(crate) fn probe_runtime(
    program: &str,
    args: &[&str],
    timeout: Duration,
    logs: bool,
) -> Option<Vec<u8>> {
    probe_with_status(program, args, timeout, logs, |status| status == 0)
}

pub(crate) fn probe_with_status(
    program: &str,
    args: &[&str],
    timeout: Duration,
    logs: bool,
    accept_status: impl FnOnce(i32) -> bool,
) -> Option<Vec<u8>> {
    probe_detailed(program, args, timeout, logs, accept_status)
        .ok()
        .map(|probed| probed.output)
}

/// Why a vendor utility produced no usable output.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ProbeFailure {
    /// The program does not exist.
    Missing,
    /// The operating system refused to run the program.
    Denied,
    /// The program stalled, was killed by a signal or printed too much.
    Failed,
    /// The program finished with an exit status the caller does not accept.
    Rejected(i32),
}

/// The exit status and the output of a vendor utility.
#[derive(Debug)]
pub(crate) struct Probed {
    pub(crate) status: i32,
    pub(crate) output: Vec<u8>,
}

/// Runs a vendor utility like [`probe_with_status`] and tells why it failed.
///
/// `accept_status` decides before the output is read, so a rejected run costs nothing. Accept every
/// status to inspect the output of a failed run.
///
/// The whole run, including the wait for the output, takes at most `timeout`. On Unix a stalled
/// utility is stopped together with the processes it started.
pub(crate) fn probe_detailed(
    program: &str,
    args: &[&str],
    timeout: Duration,
    logs: bool,
    accept_status: impl FnOnce(i32) -> bool,
) -> Result<Probed, ProbeFailure> {
    let deadline = Instant::now() + timeout;
    let mut command = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(if logs { Stdio::piped() } else { Stdio::null() })
        .spawn()
        .map_err(|error| match error.kind() {
            ErrorKind::NotFound => ProbeFailure::Missing,
            ErrorKind::PermissionDenied => ProbeFailure::Denied,
            _ => ProbeFailure::Failed,
        })?;
    fn read(pipe: impl Read + Send + 'static) -> Receiver<Option<Vec<u8>>> {
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let read = pipe.take(4 * 1024 * 1024 + 1).read_to_end(&mut bytes);
            let _ = sender.send(
                read.ok()
                    .and_then(|_| (bytes.len() <= 4 * 1024 * 1024).then_some(bytes)),
            );
        });
        receiver
    }
    let stdout = read(child.stdout.take().ok_or(ProbeFailure::Failed)?);
    let stderr = child.stderr.take().map(read);
    let status = match child.wait_timeout(timeout) {
        Ok(Some(s)) => s,
        _ => {
            terminate(&mut child);
            return Err(ProbeFailure::Failed);
        }
    };
    let code = status.code().ok_or(ProbeFailure::Failed)?;
    if !accept_status(code) {
        return Err(ProbeFailure::Rejected(code));
    }
    let mut output = collect(&stdout, deadline)?;
    if let Some(stderr) = stderr {
        output.extend(collect(&stderr, deadline)?);
    }
    Ok(Probed {
        status: code,
        output,
    })
}

/// Waits for the output of a utility that has already exited, but no longer than the deadline.
///
/// A helper the utility left behind can keep the pipe open for as long as it lives. The wait ends at
/// the deadline instead of stalling the provider; the reader thread ends with the helper.
fn collect(output: &Receiver<Option<Vec<u8>>>, deadline: Instant) -> Result<Vec<u8>, ProbeFailure> {
    match output.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        Ok(Some(bytes)) => Ok(bytes),
        Ok(None) | Err(_) => Err(ProbeFailure::Failed),
    }
}

/// Stops a stalled utility together with every process it started.
///
/// The utility has not been reaped yet, so its process group cannot belong to anything else. A helper
/// that outlived it would otherwise keep the output pipe open and hold one reader thread and one
/// descriptor for as long as it runs.
fn terminate(child: &mut Child) {
    #[cfg(unix)]
    if let Ok(group) = i32::try_from(child.id()) {
        unsafe { libc::killpg(group, libc::SIGKILL) };
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[derive(Clone, Default)]
pub struct Readings {
    pub sensors: Vec<Metric>,
    pub io: Vec<Metric>,
    #[cfg(target_os = "macos")]
    pub(crate) metal_fps: Option<crate::macos::MetalFrameRate>,
}

/// The sections a sample takes from the hardware providers, with their metadata.
pub struct ExtrasReading {
    pub readings: Readings,
    pub sections: Vec<(&'static str, SectionReport)>,
}

/// Hardware sensors, power, storage latency and network buffer metrics on the fast tier.
struct Sensors {
    #[cfg(target_os = "macos")]
    desktop: bool,
    host: bool,
    #[cfg(target_os = "linux")]
    counters: crate::linux::EnergyCounters,
    #[cfg(windows)]
    disks: Option<crate::windows::disk_latency::DiskLatency>,
    io_history: crate::io_metrics::History,
    #[cfg(not(windows))]
    batteries: crate::hardware::power_devices::BatteryMetrics,
    #[cfg(target_os = "macos")]
    cached_fps: Option<(Instant, Metric, Option<crate::macos::MetalFrameRate>)>,
}

impl Sensors {
    fn new(_desktop: bool, host: bool) -> Self {
        Self {
            #[cfg(target_os = "macos")]
            desktop: _desktop,
            host,
            #[cfg(target_os = "linux")]
            counters: crate::linux::EnergyCounters::default(),
            #[cfg(windows)]
            disks: host.then(crate::windows::disk_latency::start),
            io_history: crate::io_metrics::History::default(),
            #[cfg(not(windows))]
            batteries: Default::default(),
            #[cfg(target_os = "macos")]
            cached_fps: None,
        }
    }
}

impl Provider for Sensors {
    type Output = Readings;

    fn collect(&mut self, _context: &Context) -> Readings {
        #[cfg(target_os = "linux")]
        let mut values = crate::linux::sensors(&mut self.counters);
        #[cfg(target_os = "macos")]
        let (mut values, metal_fps) = {
            let fps_cadence = _context
                .interval
                .clamp(Duration::from_millis(500), Duration::from_secs(60));
            let mut values = crate::macos::sensors();
            let mut metal_fps = None;
            if self.desktop {
                let (metric, source) = match &self.cached_fps {
                    Some((at, metric, source)) if at.elapsed() < fps_cadence => {
                        (metric.clone(), *source)
                    }
                    _ => {
                        let (metric, source) = crate::macos::fps_reading();
                        self.cached_fps = Some((Instant::now(), metric.clone(), source));
                        (metric, source)
                    }
                };
                values.push(metric);
                metal_fps = source;
            }
            (values, metal_fps)
        };
        #[cfg(target_os = "windows")]
        let mut values = crate::windows::sensors();
        #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
        let mut values = Vec::new();
        let io = if self.host {
            self.io_history
                .set_gap_limit((_context.interval * 4).max(Duration::from_secs(10)));
            self.io_history
                .sample(crate::io_metrics::Snapshot::default())
        } else {
            Vec::new()
        };
        #[cfg(windows)]
        let io = {
            let mut io = io;
            if let Some(disks) = &self.disks {
                io.extend(disks.read((_context.interval * 2).max(Duration::from_secs(12))));
            }
            io
        };
        if let Some(battery_metrics) = crate::hardware::power_devices::latest_battery_metrics() {
            values.extend(battery_metrics);
        } else {
            #[cfg(not(windows))]
            values.extend(self.batteries.sample(Instant::now(), || {
                crate::hardware::power_devices::read_batteries().devices
            }));
        }
        values.push(crate::network::buffer());
        values.extend(crate::hardware::fans::metrics(
            &crate::hardware::fans::read(),
        ));
        Readings {
            sensors: values,
            io,
            #[cfg(target_os = "macos")]
            metal_fps,
        }
    }
}

/// NVIDIA board readings on the fast tier, in their own slot so `nvidia-smi` cannot hold up the
/// other sensors.
///
/// A host without `nvidia-smi` or without a loaded driver reports `unsupported`. A host that
/// refuses the user access to the boards reports `denied`.
#[cfg(any(target_os = "linux", target_os = "windows"))]
#[derive(Default)]
struct Nvidia {
    availability: Availability,
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
impl Provider for Nvidia {
    type Output = Vec<Metric>;

    fn collect(&mut self, _context: &Context) -> Vec<Metric> {
        let (rows, availability) = nvidia();
        self.availability = availability;
        rows
    }

    fn availability(&self) -> Availability {
        self.availability
    }
}

/// How the exit of `nvidia-smi` maps to the availability of the GPU section.
///
/// Exit status 4 is a permission failure. Status 3, 9, 12 and 13 mean the driver or the queried
/// feature is not there. Anything else keeps the section available so a transient failure is not
/// mistaken for a missing source.
#[cfg(any(target_os = "linux", target_os = "windows", test))]
fn nvidia_availability(failure: ProbeFailure) -> Availability {
    match failure {
        ProbeFailure::Denied | ProbeFailure::Rejected(4) => Availability::Denied,
        ProbeFailure::Missing | ProbeFailure::Rejected(3 | 9 | 12 | 13) => {
            Availability::Unsupported
        }
        ProbeFailure::Failed | ProbeFailure::Rejected(_) => Availability::Available,
    }
}

/// The fast tier hardware providers behind one reader.
pub struct Extras {
    sensors: Handle<Readings>,
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    gpu: Handle<Vec<Metric>>,
    #[cfg(target_os = "macos")]
    power: crate::macos::Power,
}

impl Extras {
    /// Starts the fast tier hardware providers on `scheduler`.
    pub fn new(scheduler: &Scheduler, _interactive: bool, desktop: bool, host: bool) -> Self {
        Self {
            sensors: scheduler.register(
                Registration::new("sensors", Tier::Fast),
                Sensors::new(desktop, host),
            ),
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            gpu: scheduler.register(Registration::new("gpu", Tier::Fast), Nvidia::default()),
            #[cfg(target_os = "macos")]
            power: crate::macos::Power::start(_interactive, scheduler.interval(Tier::Fast)),
        }
    }

    /// The latest hardware readings. A provider that aged out contributes nothing.
    pub fn read(&self) -> ExtrasReading {
        let sensors = self.sensors.read();
        let mut readings = sensors.value.as_deref().cloned().unwrap_or_default();
        let gpu = self.merge_gpu(&mut readings);
        #[cfg(target_os = "macos")]
        readings.sensors.extend(self.power.read());
        let sections = [Some((self.sensors.name(), sensors.report)), gpu]
            .into_iter()
            .flatten()
            .collect();
        ExtrasReading { readings, sections }
    }

    #[cfg(any(target_os = "linux", target_os = "windows"))]
    fn merge_gpu(&self, readings: &mut Readings) -> Option<(&'static str, SectionReport)> {
        let gpu = self.gpu.read();
        if let Some(rows) = &gpu.value {
            readings.sensors.extend(rows.iter().cloned());
        }
        Some((self.gpu.name(), gpu.report))
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    fn merge_gpu(&self, _readings: &mut Readings) -> Option<(&'static str, SectionReport)> {
        None
    }
}
// Vendor probes run using the client's account. Resolve them in system driver
// directories rather than searching the user's PATH or current working directory.
#[cfg(target_os = "linux")]
fn nvidia_tool() -> Option<std::path::PathBuf> {
    [
        "/usr/bin/nvidia-smi",
        "/usr/local/nvidia/bin/nvidia-smi",
        "/usr/lib/wsl/lib/nvidia-smi",
        "/run/current-system/sw/bin/nvidia-smi",
    ]
    .into_iter()
    .map(std::path::PathBuf::from)
    .find(|p| p.is_file())
}

#[cfg(target_os = "windows")]
fn nvidia_tool() -> Option<std::path::PathBuf> {
    let root = std::env::var_os("SystemRoot").map(std::path::PathBuf::from);
    let program_files = std::env::var_os("ProgramW6432")
        .or_else(|| std::env::var_os("ProgramFiles"))
        .map(std::path::PathBuf::from);
    [
        root.map(|p| p.join(r"System32\nvidia-smi.exe")),
        program_files.map(|p| p.join(r"NVIDIA Corporation\NVSMI\nvidia-smi.exe")),
    ]
    .into_iter()
    .flatten()
    .find(|p| p.is_absolute() && p.is_file())
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn nvidia() -> (Vec<Metric>, Availability) {
    let query = "--query-gpu=uuid,name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw,clocks.current.graphics,clocks.current.memory";
    let Some(tool) = nvidia_tool() else {
        return (Vec::new(), Availability::Unsupported);
    };
    let Some(path) = tool.to_str() else {
        return (Vec::new(), Availability::Available);
    };
    match probe_detailed(
        path,
        &[query, "--format=csv,noheader,nounits"],
        Duration::from_secs(4),
        false,
        |status| status == 0,
    ) {
        Ok(probed) => (nvidia_rows(&probed.output), Availability::Available),
        Err(failure) => (Vec::new(), nvidia_availability(failure)),
    }
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn nvidia_rows(bytes: &[u8]) -> Vec<Metric> {
    let mut m = Vec::new();
    for row in String::from_utf8_lossy(bytes).lines() {
        let f: Vec<_> = row.split(',').map(str::trim).collect();
        if f.len() != 10 {
            continue;
        }
        let id = crate::metrics::id(f[0]);
        let name = f[1];
        for (i, group, key, label, unit, scale) in [
            (2, "gpu", "usage", "utilization", "%", 1.),
            (3, "gpu", "memory_busy", "memory bus", "%", 1.),
            (4, "gpu", "vram_used", "VRAM used", "B", 1048576.),
            (5, "gpu", "vram_total", "VRAM capacity", "B", 1048576.),
            (6, "temperature", "gpu", "temperature", "°C", 1.),
            (7, "power", "gpu", "board power", "W", 1.),
            (8, "gpu", "clock", "graphics clock", "MHz", 1.),
            (9, "gpu", "vram_clock", "memory clock", "MHz", 1.),
        ] {
            if let Ok(v) = f[i].parse::<f64>() {
                m.push(Metric::new(
                    format!("{group}.{id}.{key}"),
                    format!("{name} {label}"),
                    group,
                    unit,
                    v * scale,
                    "host GPU",
                ));
            }
        }
    }
    m
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_nvidia_smi_permission_failure_is_denied() {
        for failure in [ProbeFailure::Denied, ProbeFailure::Rejected(4)] {
            assert_eq!(nvidia_availability(failure), Availability::Denied);
        }
    }

    #[test]
    fn a_missing_tool_or_driver_is_unsupported() {
        for failure in [
            ProbeFailure::Missing,
            ProbeFailure::Rejected(3),
            ProbeFailure::Rejected(9),
            ProbeFailure::Rejected(12),
            ProbeFailure::Rejected(13),
        ] {
            assert_eq!(nvidia_availability(failure), Availability::Unsupported);
        }
    }

    #[test]
    fn a_transient_failure_does_not_change_the_availability() {
        for failure in [
            ProbeFailure::Failed,
            ProbeFailure::Rejected(15),
            ProbeFailure::Rejected(255),
        ] {
            assert_eq!(nvidia_availability(failure), Availability::Available);
        }
    }

    #[test]
    fn a_missing_program_is_reported_as_missing() {
        let probed = probe_detailed(
            "/nonexistent/nodestats-probe",
            &[],
            Duration::from_secs(1),
            false,
            |_| true,
        );
        assert_eq!(probed.unwrap_err(), ProbeFailure::Missing);
    }

    #[cfg(unix)]
    #[test]
    fn a_program_the_system_refuses_to_run_is_denied() {
        let probed = probe_detailed("/etc/hosts", &[], Duration::from_secs(1), false, |_| true);
        assert_eq!(probed.unwrap_err(), ProbeFailure::Denied);
    }

    #[cfg(unix)]
    #[test]
    fn the_exit_status_and_output_are_reported_even_when_the_run_failed() {
        let probed = probe_detailed(
            "/bin/sh",
            &["-c", "printf out; exit 4"],
            Duration::from_secs(5),
            false,
            |_| true,
        )
        .unwrap();
        assert_eq!((probed.status, probed.output.as_slice()), (4, &b"out"[..]));
        let rejected = probe_detailed(
            "/bin/sh",
            &["-c", "exit 4"],
            Duration::from_secs(5),
            false,
            |status| status == 0,
        );
        assert_eq!(rejected.unwrap_err(), ProbeFailure::Rejected(4));
    }

    #[cfg(unix)]
    fn helper_pid(file: &std::path::Path) -> Option<String> {
        let pid = std::fs::read_to_string(file).ok()?.trim().to_owned();
        (!pid.is_empty()).then_some(pid)
    }

    #[cfg(unix)]
    fn is_running(pid: &str) -> bool {
        let output = Command::new("ps")
            .args(["-o", "stat=", "-p", pid])
            .output()
            .unwrap();
        let state = String::from_utf8_lossy(&output.stdout);
        !state.trim().is_empty() && !state.trim().starts_with('Z')
    }

    #[cfg(unix)]
    fn stop_helper(pid: &str) {
        let _ = Command::new("kill").args(["-KILL", pid]).status();
    }

    #[cfg(unix)]
    #[test]
    fn a_stalled_utility_is_stopped_together_with_its_helpers() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("helper.pid");
        let probed = probe_detailed(
            "/bin/sh",
            &[
                "-c",
                "sleep 60 & echo $! > \"$1\"; wait",
                "sh",
                file.to_str().unwrap(),
            ],
            Duration::from_millis(600),
            false,
            |_| true,
        );
        assert_eq!(probed.unwrap_err(), ProbeFailure::Failed);
        let pid = helper_pid(&file).expect("the helper started");
        let deadline = Instant::now() + Duration::from_secs(5);
        while is_running(&pid) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(50));
        }
        let survived = is_running(&pid);
        stop_helper(&pid);
        assert!(!survived, "the helper outlived the stalled utility");
    }

    #[cfg(unix)]
    #[test]
    fn a_helper_that_keeps_the_output_open_cannot_stall_the_caller() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("helper.pid");
        let started = Instant::now();
        let probed = probe_detailed(
            "/bin/sh",
            &[
                "-c",
                "sleep 60 & echo $! > \"$1\"; exit 0",
                "sh",
                file.to_str().unwrap(),
            ],
            Duration::from_millis(600),
            false,
            |_| true,
        );
        let elapsed = started.elapsed();
        if let Some(pid) = helper_pid(&file) {
            stop_helper(&pid);
        }
        assert_eq!(probed.unwrap_err(), ProbeFailure::Failed);
        assert!(elapsed < Duration::from_secs(10), "waited {elapsed:?}");
    }
}
