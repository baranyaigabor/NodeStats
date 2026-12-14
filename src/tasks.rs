use crate::{
    engines::EngineKind,
    policy::{Authority, Capability},
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
#[cfg(windows)]
use std::fmt::Write;
use std::{
    env,
    ffi::OsString,
    path::Path,
    process,
    time::{Duration, Instant},
};
use sysinfo::{
    Pid, Process, ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System, UpdateKind,
};
use time::OffsetDateTime;

const MAX_JS_SAFE_INT: u64 = (1 << 53) - 1;

#[cfg(target_os = "linux")]
#[path = "tasks_linux.rs"]
mod linux_resources;
#[cfg(target_os = "macos")]
mod macos;

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[derive(Clone, Copy, Default)]
struct ProcessReading {
    gpu_percent: Option<f64>,
    network_received_per_sec: Option<u64>,
    network_sent_per_sec: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskProcess {
    pid: u32,
    started: String,
    name: String,
    cpu: f32,
    memory: u64,
    can_quit: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    app_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    memory_percent: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    virtual_memory: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gpu_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    network_received_per_sec: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    network_sent_per_sec: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disk_read: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disk_written: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_disk_read: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_disk_written: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    run_time: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exe: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<String>,
}

/// A force quit requested for one process.
///
/// `expiresAt` is optional so commands from older servers keep working. A command past its
/// expiry is refused.
#[derive(Deserialize)]
pub struct TaskCommand {
    pub id: String,
    pid: u32,
    started: String,
    #[serde(default, rename = "expiresAt", with = "time::serde::rfc3339::option")]
    expires_at: Option<OffsetDateTime>,
}

#[derive(Serialize)]
pub struct TaskResult {
    pub id: String,
    pub status: &'static str,
}

/// The operating system's identifier of a process owner: the numeric user id on Unix.
#[cfg(unix)]
type Owner = u32;

/// The operating system's identifier of a process owner: the security identifier text on Windows.
#[cfg(windows)]
type Owner = String;

#[cfg(unix)]
fn owner_of(uid: &sysinfo::Uid) -> Option<Owner> {
    Some(**uid)
}

#[cfg(windows)]
fn owner_of(uid: &sysinfo::Uid) -> Option<Owner> {
    let mut sid = String::new();
    write!(sid, "{}", **uid).ok()?;
    Some(sid)
}

/// The most process owners whose names stay cached.
const MAX_CACHED_USERS: usize = 1024;

pub struct Tasks {
    system: System,
    own_pid: Pid,
    can_signal: bool,
    total_memory: u64,
    io: ProcessIo,
    #[cfg(target_os = "linux")]
    resources: linux_resources::ProcessResources,
    #[cfg(target_os = "macos")]
    resources: macos::Collector,
    #[cfg(target_os = "windows")]
    gpu: crate::windows::process_gpu::ProcessGpu,
    #[cfg(unix)]
    users: HashMap<u32, String>,
    #[cfg(windows)]
    accounts: HashMap<String, String>,
}

#[derive(Default)]
struct ProcessIo {
    sampled_at: Option<Instant>,
    readings: HashMap<u32, (u64, IoReading)>,
}

struct IoReading {
    totals: (u64, u64),
    delta: Option<(u64, u64)>,
}

impl ProcessIo {
    fn sample(&mut self, pids: &[(u32, u64)]) {
        let now = Instant::now();
        if self
            .sampled_at
            .is_some_and(|at| now.duration_since(at) < Duration::from_secs(1))
        {
            return;
        }
        self.sampled_at = Some(now);
        self.readings = pids
            .iter()
            .filter_map(|&(pid, start)| {
                let totals = platform::io_totals(pid, start)?;
                let delta = self.get(pid, start).and_then(|previous| {
                    Some((
                        totals.0.checked_sub(previous.totals.0)?,
                        totals.1.checked_sub(previous.totals.1)?,
                    ))
                });
                Some((pid, (start, IoReading { totals, delta })))
            })
            .collect();
    }

    fn get(&self, pid: u32, start: u64) -> Option<&IoReading> {
        let (measured_start, reading) = self.readings.get(&pid)?;
        (*measured_start == start).then_some(reading)
    }
}

fn refresh_kind() -> ProcessRefreshKind {
    ProcessRefreshKind::nothing()
        .without_tasks()
        .with_user(UpdateKind::Always)
        .with_exe(UpdateKind::Always)
}

fn sanitize_text(input: &str, max_chars: usize) -> Option<String> {
    if max_chars == 0 {
        return None;
    }
    let cleaned: String = input
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    let count = trimmed.chars().count();
    if count <= max_chars {
        return Some(trimmed.to_string());
    }
    if max_chars >= 4 {
        let mut out: String = trimmed.chars().take(max_chars - 1).collect();
        out.push('…');
        Some(out)
    } else {
        Some(trimmed.chars().take(max_chars).collect())
    }
}

fn extract_app_name(exe: Option<&Path>) -> Option<String> {
    let bundle = exe?
        .ancestors()
        .filter(|path| path.extension().is_some_and(|ext| ext == "app"))
        .last()?;
    let stem = bundle.file_stem()?.to_string_lossy();
    sanitize_text(&stem, 120)
}

fn format_status(status: ProcessStatus) -> &'static str {
    match status {
        ProcessStatus::Run => "Running",
        ProcessStatus::Sleep => "Sleeping",
        ProcessStatus::Idle => "Idle",
        ProcessStatus::Stop | ProcessStatus::Tracing => "Stopped",
        ProcessStatus::Zombie | ProcessStatus::Dead => "Zombie",
        ProcessStatus::Wakekill | ProcessStatus::Waking => "Waking",
        ProcessStatus::Parked => "Parked",
        ProcessStatus::LockBlocked | ProcessStatus::UninterruptibleDiskSleep => "Waiting",
        ProcessStatus::Unknown(_) => "Unknown",
    }
}

fn is_sensitive_key(raw: &str) -> bool {
    let key = raw.trim_start_matches('-').to_ascii_lowercase();
    matches!(
        key.as_str(),
        "password"
            | "passwd"
            | "passphrase"
            | "token"
            | "secret"
            | "api-key"
            | "apikey"
            | "api_key"
            | "access-key"
            | "access_key"
            | "secret-key"
            | "secret_key"
            | "private-key"
            | "private_key"
            | "auth"
            | "authorization"
            | "bearer"
            | "cookie"
            | "credential"
            | "credentials"
            | "dsn"
            | "connection-string"
            | "connection_string"
    ) || key.ends_with("_password")
        || key.ends_with("_passwd")
        || key.ends_with("_token")
        || key.ends_with("_secret")
        || key.ends_with("_key")
        || key.ends_with("-password")
        || key.ends_with("-token")
        || key.ends_with("-secret")
}

fn redact_url_userinfo(arg: &str) -> String {
    let Some(scheme_pos) = arg.find("://") else {
        return arg.to_string();
    };
    let rest = &arg[scheme_pos + 3..];
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if let Some(at_pos) = authority.rfind('@') {
        let mut out = String::with_capacity(arg.len());
        out.push_str(&arg[..scheme_pos + 3]);
        out.push_str("[REDACTED]");
        out.push_str(&rest[at_pos..]);
        out
    } else {
        arg.to_string()
    }
}

fn redact_command(args: &[OsString]) -> Option<String> {
    if args.is_empty() {
        return None;
    }
    let mut parts = Vec::with_capacity(args.len().min(64));
    let mut redact_next = false;
    for raw in args.iter().take(64) {
        let arg = raw.to_string_lossy();
        if redact_next {
            parts.push(String::from("[REDACTED]"));
            redact_next = false;
            continue;
        }
        if let Some((key, _val)) = arg.split_once('=')
            && is_sensitive_key(key)
        {
            parts.push(format!("{key}=[REDACTED]"));
            continue;
        }
        if arg.starts_with("--") && is_sensitive_key(&arg) {
            parts.push(arg.into_owned());
            redact_next = true;
            continue;
        }
        parts.push(redact_url_userinfo(&arg));
    }
    sanitize_text(&parts.join(" "), 260)
}

#[cfg(unix)]
fn lookup_username(uid: u32) -> Option<String> {
    use std::ffi::{CStr, c_char};
    use std::mem::MaybeUninit;
    use std::ptr;

    let mut pwd = MaybeUninit::<libc::passwd>::uninit();
    let initial = unsafe { libc::sysconf(libc::_SC_GETPW_R_SIZE_MAX) };
    let mut buf_len = usize::try_from(initial)
        .ok()
        .filter(|&n| n > 0)
        .unwrap_or(1024)
        .min(16_384);
    let mut result: *mut libc::passwd = ptr::null_mut();
    let mut buf = vec![0u8; buf_len];
    loop {
        let rc = unsafe {
            libc::getpwuid_r(
                uid as libc::uid_t,
                pwd.as_mut_ptr(),
                buf.as_mut_ptr().cast::<c_char>(),
                buf.len(),
                &mut result,
            )
        };
        if rc == libc::ERANGE && buf_len < 65_536 {
            buf_len *= 2;
            buf.resize(buf_len, 0);
            continue;
        }
        if rc != 0 || result.is_null() {
            return None;
        }
        let pwd = unsafe { pwd.assume_init() };
        if pwd.pw_name.is_null() {
            return None;
        }
        let name = unsafe { CStr::from_ptr(pwd.pw_name) }.to_string_lossy();
        return sanitize_text(&name, 64);
    }
}

impl Tasks {
    pub fn for_remote() -> Self {
        let tasks = Self::new();
        #[cfg(target_os = "macos")]
        let tasks = {
            let mut tasks = tasks;
            tasks.resources.keep_warm();
            tasks
        };
        tasks
    }

    pub fn new() -> Self {
        let mut system = System::new();
        system.refresh_memory();
        let total_memory = system.total_memory();
        Self {
            system,
            own_pid: Pid::from_u32(process::id()),
            can_signal: can_signal(),
            total_memory,
            io: ProcessIo::default(),
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            resources: Default::default(),
            #[cfg(target_os = "windows")]
            gpu: Default::default(),
            #[cfg(unix)]
            users: HashMap::new(),
            #[cfg(windows)]
            accounts: HashMap::new(),
        }
    }

    pub fn snapshot(&mut self) -> Vec<TaskProcess> {
        if self.total_memory == 0 {
            self.system.refresh_memory();
            self.total_memory = self.system.total_memory();
        }
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            refresh_kind()
                .with_cpu()
                .with_memory()
                .with_cmd(UpdateKind::OnlyIfNotSet),
        );
        let can_signal = self.can_signal;
        let own_pid = self.own_pid;
        let total_memory = self.total_memory;

        let mut sorted_entries: Vec<(TaskProcess, Option<Owner>)> = self
            .system
            .processes()
            .values()
            .filter(|process| (1..=i32::MAX as u32).contains(&process.pid().as_u32()))
            .map(|process| {
                let pid = process.pid().as_u32();
                let identity = can_quit_in(&self.system, own_pid, can_signal, process)
                    .then(|| platform::identity(pid))
                    .flatten();
                let name = sanitize_text(&process.name().to_string_lossy(), 80)
                    .unwrap_or_else(|| format!("Process {pid}"));
                let cpu = process.cpu_usage();
                let memory = process.memory().min(MAX_JS_SAFE_INT);
                let virtual_memory = process.virtual_memory().min(MAX_JS_SAFE_INT);
                let memory_percent = (total_memory > 0).then(|| {
                    let pct = ((memory as f64 / total_memory as f64) * 1000.0).round() / 10.0;
                    (pct as f32).clamp(0.0, 100.0)
                });
                let exe_path = process.exe();
                let app_name = extract_app_name(exe_path);
                let exe = exe_path.and_then(|path| sanitize_text(&path.to_string_lossy(), 240));
                let command = redact_command(process.cmd());
                let owner = process.user_id().and_then(owner_of);
                let entry = TaskProcess {
                    pid,
                    can_quit: identity.is_some(),
                    started: identity.unwrap_or_else(|| process.start_time()).to_string(),
                    name,
                    cpu: if cpu.is_finite() { cpu.max(0.) } else { 0. },
                    memory,
                    app_name,
                    status: Some(format_status(process.status())),
                    user: None,
                    parent_pid: process
                        .parent()
                        .map(|p| p.as_u32())
                        .filter(|&p| p <= i32::MAX as u32),
                    memory_percent,
                    virtual_memory: Some(virtual_memory),
                    gpu_percent: None,
                    network_received_per_sec: None,
                    network_sent_per_sec: None,
                    disk_read: None,
                    disk_written: None,
                    total_disk_read: None,
                    total_disk_written: None,
                    run_time: Some(process.run_time().min(MAX_JS_SAFE_INT)),
                    exe,
                    command,
                };
                (entry, owner)
            })
            .collect();

        sorted_entries.sort_unstable_by(|(a, _), (b, _)| {
            b.cpu
                .total_cmp(&a.cpu)
                .then(b.memory.cmp(&a.memory))
                .then(a.pid.cmp(&b.pid))
        });
        sorted_entries.truncate(200);

        let identities: Vec<_> = sorted_entries
            .iter()
            .filter_map(|(entry, _)| {
                let start = if entry.can_quit {
                    entry.started.parse().ok()
                } else {
                    platform::identity(entry.pid)
                }?;
                Some((entry.pid, start))
            })
            .collect();
        self.io.sample(&identities);
        let identities_by_pid: HashMap<_, _> = identities.iter().copied().collect();
        #[cfg(target_os = "linux")]
        let resources = self.resources.sample(&identities);
        #[cfg(target_os = "macos")]
        let resources = self.resources.read(&identities);
        #[cfg(target_os = "windows")]
        let gpu = self.gpu.read();

        sorted_entries
            .into_iter()
            .map(|(mut entry, owner)| {
                if let Some(io) = identities_by_pid
                    .get(&entry.pid)
                    .and_then(|&started| self.io.get(entry.pid, started))
                {
                    entry.total_disk_read = Some(io.totals.0.min(MAX_JS_SAFE_INT));
                    entry.total_disk_written = Some(io.totals.1.min(MAX_JS_SAFE_INT));
                    if let Some((read, written)) = io.delta {
                        entry.disk_read = Some(read.min(MAX_JS_SAFE_INT));
                        entry.disk_written = Some(written.min(MAX_JS_SAFE_INT));
                    }
                }
                #[cfg(any(target_os = "linux", target_os = "macos"))]
                if let Some(reading) = resources.get(&entry.pid) {
                    entry.gpu_percent = reading.gpu_percent;
                    entry.network_received_per_sec = reading
                        .network_received_per_sec
                        .map(|value| value.min(MAX_JS_SAFE_INT));
                    entry.network_sent_per_sec = reading
                        .network_sent_per_sec
                        .map(|value| value.min(MAX_JS_SAFE_INT));
                }
                #[cfg(target_os = "windows")]
                if let (Some(gpu), Some(process)) =
                    (&gpu, self.system.process(Pid::from_u32(entry.pid)))
                {
                    entry.gpu_percent = gpu.usage(entry.pid, process.start_time()).map(f64::from);
                }
                entry.user = owner.and_then(|owner| self.owner_name(owner));
                entry
            })
            .collect()
    }

    /// The name of the account that owns a process, cached so a process list resolves every
    /// owner once. An owner without a known name is reported by its raw identifier.
    #[cfg(unix)]
    fn owner_name(&mut self, uid: Owner) -> Option<String> {
        if let Some(known) = self.users.get(&uid) {
            return Some(known.clone());
        }
        let name = lookup_username(uid).unwrap_or_else(|| uid.to_string());
        if self.users.len() < MAX_CACHED_USERS {
            self.users.insert(uid, name.clone());
        }
        Some(name)
    }

    /// The `DOMAIN\name` of the account that owns a process, cached so a process list resolves
    /// every owner once. An owner without a known account is reported by its security identifier.
    #[cfg(windows)]
    fn owner_name(&mut self, sid: Owner) -> Option<String> {
        if let Some(known) = self.accounts.get(&sid) {
            return Some(known.clone());
        }
        let name = crate::windows::account::account_name(&sid)
            .and_then(|name| sanitize_text(&name, 64))
            .unwrap_or_else(|| sid.clone());
        if self.accounts.len() < MAX_CACHED_USERS {
            self.accounts.insert(sid, name.clone());
        }
        Some(name)
    }

    /// Force quits the reported process after authorizing the command again.
    ///
    /// Refused commands report `unavailable`, the same outcome as a process that is gone.
    pub fn force_quit(
        &self,
        task: TaskCommand,
        reported: &[TaskProcess],
        authority: &Authority,
    ) -> TaskResult {
        let status = match authority.authorize(
            Capability::ProcessKill,
            Some(EngineKind::Processes),
            task.expires_at,
        ) {
            Ok(()) => self.execute(&task, reported),
            Err(denial) => {
                eprintln!("Force quit {} refused: {denial}.", task.id);
                "unavailable"
            }
        };
        TaskResult {
            id: task.id,
            status,
        }
    }
    fn execute(&self, task: &TaskCommand, reported: &[TaskProcess]) -> &'static str {
        if !reported
            .iter()
            .any(|entry| entry.pid == task.pid && entry.started == task.started && entry.can_quit)
        {
            return "unavailable";
        }
        let Ok(expected) = task.started.parse::<u64>() else {
            return "unavailable";
        };
        if platform::identity(task.pid) != Some(expected) {
            return "unavailable";
        }
        let pid = Pid::from_u32(task.pid);
        let mut fresh = System::new();
        fresh.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, refresh_kind());
        if fresh.process(pid).is_some_and(|process| {
            can_quit_in(&self.system, self.own_pid, self.can_signal, process)
        }) {
            platform::force_quit(task.pid, expected)
        } else {
            "unavailable"
        }
    }
}

fn can_quit_in(system: &System, own_pid: Pid, can_signal: bool, target: &Process) -> bool {
    if !can_signal {
        return false;
    }
    let Some(ours) = system.process(own_pid) else {
        return false;
    };
    let Some(uid) = ours.user_id() else {
        return false;
    };
    #[cfg(unix)]
    if target.effective_user_id() != Some(uid) {
        return false;
    }
    if target.pid().as_u32() <= 1 || target.user_id() != Some(uid) {
        return false;
    }
    if std::iter::successors(Some(own_pid), |pid| {
        system.process(*pid).and_then(Process::parent)
    })
    .take(128)
    .any(|pid| target.pid() == pid)
    {
        return false;
    }
    let Some(exe) = target.exe().filter(|path| path.is_absolute()) else {
        return false;
    };
    !protected_executable(exe)
}

/// The start identity of a process, the value the Task Manager reports as `started`.
pub(crate) fn process_identity(pid: u32) -> Option<u64> {
    platform::identity(pid)
}

/// Whether this account may signal its own processes. Elevated accounts are refused by design.
pub(crate) fn can_signal() -> bool {
    #[cfg(unix)]
    return unsafe { libc::getuid() != 0 && libc::geteuid() == libc::getuid() };
    #[cfg(windows)]
    return platform::unelevated();
    #[cfg(not(any(unix, windows)))]
    return false;
}

fn protected_executable(exe: &Path) -> bool {
    if env::current_exe().is_ok_and(|own| {
        own == exe
            || own
                .ancestors()
                .find(|path| path.extension().is_some_and(|ext| ext == "app"))
                .is_some_and(|bundle| exe.starts_with(bundle))
    }) {
        return true;
    }
    #[cfg(target_os = "macos")]
    return exe.starts_with("/System") || exe.starts_with("/usr/libexec");
    #[cfg(target_os = "windows")]
    return {
        let path = exe.to_string_lossy().to_ascii_lowercase();
        let system_root = env::var("SystemRoot").unwrap_or_else(|_| String::from(r"C:\Windows"));
        let system_root = system_root.to_ascii_lowercase();
        path.trim_start_matches(r"\\?\")
            .strip_prefix(&system_root)
            .is_some_and(|remainder| remainder.starts_with('\\'))
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    return false;
}

#[cfg(target_os = "linux")]
mod platform {
    use std::{
        fs,
        os::fd::{AsRawFd, FromRawFd, OwnedFd},
    };

    pub fn identity(pid: u32) -> Option<u64> {
        // The process name can contain spaces and parentheses. Fields after the
        // final parenthesis begin with process state, which is field 3.
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        stat.rsplit_once(')')?
            .1
            .split_ascii_whitespace()
            .nth(19)?
            .parse()
            .ok()
    }

    pub fn io_totals(pid: u32, expected: u64) -> Option<(u64, u64)> {
        let counters = fs::read_to_string(format!("/proc/{pid}/io")).ok()?;
        (identity(pid)? == expected).then_some(())?;
        let read = counters
            .lines()
            .find_map(|line| line.strip_prefix("read_bytes:"))?
            .trim()
            .parse()
            .ok()?;
        let written = counters
            .lines()
            .find_map(|line| line.strip_prefix("write_bytes:"))?
            .trim()
            .parse()
            .ok()?;
        Some((read, written))
    }

    pub fn force_quit(pid: u32, expected: u64) -> &'static str {
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0u32) };
        if fd < 0 {
            return "failed";
        }
        let fd = unsafe { OwnedFd::from_raw_fd(fd as i32) };
        if identity(pid) != Some(expected) {
            return "unavailable";
        }
        let result = unsafe {
            libc::syscall(
                libc::SYS_pidfd_send_signal,
                fd.as_raw_fd(),
                libc::SIGKILL,
                std::ptr::null::<libc::siginfo_t>(),
                0u32,
            )
        };
        if result == 0 { "stopped" } else { "failed" }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    pub fn identity(pid: u32) -> Option<u64> {
        let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
        let written = unsafe {
            libc::proc_pidinfo(
                pid as i32,
                libc::PROC_PIDTBSDINFO,
                0,
                info.as_mut_ptr().cast(),
                size,
            )
        };
        if written != size {
            return None;
        }
        let info = unsafe { info.assume_init() };
        info.pbi_start_tvsec
            .checked_mul(1_000_000)?
            .checked_add(info.pbi_start_tvusec)
    }

    pub fn io_totals(pid: u32, expected: u64) -> Option<(u64, u64)> {
        let mut usage = std::mem::MaybeUninit::<libc::rusage_info_v2>::uninit();
        let result = unsafe {
            libc::proc_pid_rusage(pid as i32, libc::RUSAGE_INFO_V2, usage.as_mut_ptr().cast())
        };
        if result != 0 || identity(pid)? != expected {
            return None;
        }
        let usage = unsafe { usage.assume_init() };
        Some((usage.ri_diskio_bytesread, usage.ri_diskio_byteswritten))
    }

    pub fn force_quit(pid: u32, expected: u64) -> &'static str {
        if identity(pid) != Some(expected) {
            return "unavailable";
        }
        if unsafe { libc::kill(pid as i32, libc::SIGKILL) } == 0 {
            "stopped"
        } else {
            "failed"
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE},
        Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation},
        System::Threading::{
            GetCurrentProcess, GetProcessIoCounters, GetProcessTimes, IO_COUNTERS, OpenProcess,
            OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
            TerminateProcess,
        },
    };

    struct Handle(HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }
    pub fn unelevated() -> bool {
        let mut token = std::ptr::null_mut();
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return false;
        }
        let token = Handle(token);
        let mut elevation = TOKEN_ELEVATION::default();
        let mut written = 0;
        let result = unsafe {
            GetTokenInformation(
                token.0,
                TokenElevation,
                (&mut elevation as *mut TOKEN_ELEVATION).cast(),
                std::mem::size_of::<TOKEN_ELEVATION>() as u32,
                &mut written,
            )
        };
        result != 0 && elevation.TokenIsElevated == 0
    }

    fn open(pid: u32, access: u32) -> Option<Handle> {
        let handle = unsafe { OpenProcess(access, 0, pid) };
        (!handle.is_null()).then(|| Handle(handle))
    }
    fn started(handle: &Handle) -> Option<u64> {
        let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
        (unsafe { GetProcessTimes(handle.0, &mut created, &mut exited, &mut kernel, &mut user) }
            != 0)
            .then_some((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
    }
    pub fn identity(pid: u32) -> Option<u64> {
        started(&open(pid, PROCESS_QUERY_LIMITED_INFORMATION)?)
    }
    pub fn io_totals(pid: u32, expected: u64) -> Option<(u64, u64)> {
        let handle = open(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
        if started(&handle)? != expected {
            return None;
        }
        let mut counters = IO_COUNTERS::default();
        (unsafe { GetProcessIoCounters(handle.0, &mut counters) } != 0)
            .then_some((counters.ReadTransferCount, counters.WriteTransferCount))
    }
    pub fn force_quit(pid: u32, expected: u64) -> &'static str {
        let Some(handle) = open(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE) else {
            return "failed";
        };
        if started(&handle) != Some(expected) {
            return "unavailable";
        }
        if unsafe { TerminateProcess(handle.0, 1) } != 0 {
            "stopped"
        } else {
            "failed"
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
mod platform {
    pub fn identity(_: u32) -> Option<u64> {
        None
    }
    pub fn io_totals(_: u32, _: u64) -> Option<(u64, u64)> {
        None
    }
    pub fn force_quit(_: u32, _: u64) -> &'static str {
        "unavailable"
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use super::*;
    use crate::{
        engines::{EngineState, FixedReachability},
        policy::{self, EntryPoint, Flags, Freshness},
    };
    #[cfg(target_os = "linux")]
    use std::fs;

    #[test]
    fn rejects_unreported_and_changed_processes_and_can_stop_a_reported_child() {
        let executable = if cfg!(target_os = "macos") {
            "/bin/sleep"
        } else {
            "/usr/bin/sleep"
        };
        let Ok(mut child) = std::process::Command::new(executable).arg("30").spawn() else {
            return;
        };
        let mut manager = Tasks::new();
        let check = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            manager.snapshot();
            let started = platform::identity(child.id()).unwrap().to_string();
            let make_command = |started| TaskCommand {
                id: String::from("test"),
                pid: child.id(),
                started,
                expires_at: None,
            };
            let entry = TaskProcess {
                pid: child.id(),
                started: started.clone(),
                name: String::from("sleep"),
                cpu: 0.0,
                memory: 0,
                can_quit: true,
                app_name: None,
                status: Some("Sleeping"),
                user: None,
                parent_pid: None,
                memory_percent: None,
                virtual_memory: None,
                gpu_percent: None,
                network_received_per_sec: None,
                network_sent_per_sec: None,
                disk_read: None,
                disk_written: None,
                total_disk_read: None,
                total_disk_written: None,
                run_time: None,
                exe: None,
                command: None,
            };
            let (_dir, policy) =
                policy::testing::handle(EntryPoint::DesktopLocal, Flags::default());
            let reachability = FixedReachability(EngineState::Available);
            let authority = Authority {
                policy: &policy,
                reachability: &reachability,
                freshness: Freshness {
                    state_age: Duration::ZERO,
                    max_state_age: Duration::from_secs(5),
                },
            };
            assert_eq!(
                manager
                    .force_quit(make_command(started.clone()), &[], &authority)
                    .status,
                "unavailable"
            );
            assert_eq!(
                manager
                    .force_quit(
                        make_command(String::from("0")),
                        std::slice::from_ref(&entry),
                        &authority
                    )
                    .status,
                "unavailable"
            );
            if manager.can_signal {
                assert_eq!(
                    manager
                        .force_quit(make_command(started), &[entry], &authority)
                        .status,
                    "stopped"
                );
            }
        }));
        let _ = child.kill();
        let _ = child.wait();
        if let Err(failure) = check {
            std::panic::resume_unwind(failure);
        }
    }

    fn refused_status(
        flags: Flags,
        expires_at: Option<OffsetDateTime>,
        config: Option<&str>,
    ) -> bool {
        let executable = if cfg!(target_os = "macos") {
            "/bin/sleep"
        } else {
            "/usr/bin/sleep"
        };
        let Ok(mut child) = std::process::Command::new(executable).arg("30").spawn() else {
            return true;
        };
        let (dir, policy) = policy::testing::handle(EntryPoint::DesktopLocal, flags);
        if let Some(config) = config {
            std::fs::write(dir.path().join(crate::config::CONFIG_FILE), config).unwrap();
        }
        let mut manager = Tasks::new();
        manager.snapshot();
        let started = platform::identity(child.id()).unwrap().to_string();
        let reported = TaskProcess {
            pid: child.id(),
            started: started.clone(),
            name: String::from("sleep"),
            cpu: 0.0,
            memory: 0,
            can_quit: true,
            app_name: None,
            status: Some("Sleeping"),
            user: None,
            parent_pid: None,
            memory_percent: None,
            virtual_memory: None,
            gpu_percent: None,
            network_received_per_sec: None,
            network_sent_per_sec: None,
            disk_read: None,
            disk_written: None,
            total_disk_read: None,
            total_disk_written: None,
            run_time: None,
            exe: None,
            command: None,
        };
        let reachability = FixedReachability(EngineState::Available);
        let authority = Authority {
            policy: &policy,
            reachability: &reachability,
            freshness: Freshness {
                state_age: Duration::ZERO,
                max_state_age: Duration::from_secs(5),
            },
        };
        let command = TaskCommand {
            id: String::from("test"),
            pid: child.id(),
            started,
            expires_at,
        };
        let status = manager.force_quit(command, &[reported], &authority).status;
        let survived = child.try_wait().unwrap().is_none();
        let _ = child.kill();
        let _ = child.wait();
        status == "unavailable" && survived
    }

    #[test]
    fn force_quit_is_refused_in_read_only_mode_after_revocation_and_when_expired() {
        let read_only = Flags {
            read_only: true,
            ..Flags::default()
        };
        assert!(refused_status(read_only, None, None));
        assert!(refused_status(
            Flags::default(),
            None,
            Some("allow_process_kill = false\n")
        ));
        assert!(refused_status(
            Flags::default(),
            Some(OffsetDateTime::now_utc() - Duration::from_secs(1)),
            None
        ));
        assert!(refused_status(
            Flags::default(),
            None,
            Some("not valid = = toml")
        ));
    }

    #[test]
    fn extracts_app_name_redacts_command_secrets_and_populates_snapshot_fields() {
        assert_eq!(
            extract_app_name(Some(Path::new(
                "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper"
            )))
            .as_deref(),
            Some("Visual Studio Code")
        );
        assert_eq!(extract_app_name(Some(Path::new("/usr/bin/sleep"))), None);

        let args = [
            OsString::from("/usr/bin/app"),
            OsString::from("--token=super-secret"),
            OsString::from("--password"),
            OsString::from("hunter2"),
            OsString::from("https://admin:pass@db.local/app"),
            OsString::from("--port"),
            OsString::from("8080"),
        ];
        assert_eq!(
            redact_command(&args).as_deref(),
            Some(
                "/usr/bin/app --token=[REDACTED] --password [REDACTED] https://[REDACTED]@db.local/app --port 8080"
            )
        );

        let mut manager = Tasks::new();
        let snapshot = manager.snapshot();
        assert!(!snapshot.is_empty());
        assert!(
            snapshot
                .iter()
                .any(|item| item.status.is_some() && item.run_time.is_some())
        );
    }

    #[cfg(target_os = "linux")]
    fn current_thread_id() -> Option<u32> {
        fs::read_link("/proc/thread-self")
            .ok()?
            .file_name()?
            .to_str()?
            .parse()
            .ok()
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn threads_are_never_listed_as_processes() {
        let (id_sender, id_receiver) = std::sync::mpsc::channel();
        let (stop_sender, stop_receiver) = std::sync::mpsc::channel::<()>();
        let worker = std::thread::spawn(move || {
            id_sender.send(current_thread_id()).unwrap();
            let _ = stop_receiver.recv();
        });
        let thread_id = id_receiver
            .recv()
            .unwrap()
            .expect("the thread id is readable");
        let snapshot = Tasks::new().snapshot();
        drop(stop_sender);
        worker.join().unwrap();
        assert_ne!(thread_id, process::id());
        assert!(snapshot.iter().any(|item| item.pid == process::id()));
        assert!(snapshot.iter().all(|item| item.pid != thread_id));
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    fn own_process(tasks: &Tasks) -> &Process {
        tasks
            .system
            .process(Pid::from_u32(process::id()))
            .expect("the test process is listed")
    }

    #[test]
    fn the_owner_of_a_process_is_the_text_of_its_security_identifier() {
        let mut tasks = Tasks::new();
        tasks.snapshot();
        let owner = own_process(&tasks)
            .user_id()
            .and_then(owner_of)
            .expect("the test process has an owner");
        assert!(owner.starts_with("S-1-"), "{owner}");
    }

    #[test]
    fn the_owner_of_a_process_is_listed_by_account_name() {
        let mut tasks = Tasks::new();
        let user = tasks
            .snapshot()
            .into_iter()
            .find(|item| item.pid == process::id())
            .and_then(|item| item.user)
            .expect("the test process is listed with an owner");
        assert!(user.contains('\\'), "{user}");
        assert!(!user.contains("Uid(") && !user.contains("Sid {"), "{user}");
    }

    #[test]
    fn an_owner_without_an_account_is_listed_by_its_security_identifier() {
        let mut tasks = Tasks::new();
        let sid = String::from("S-1-5-21-1-2-3-999999");
        assert_eq!(tasks.owner_name(sid.clone()), Some(sid));
    }
}
