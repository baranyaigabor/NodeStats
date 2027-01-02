use crate::{
    engines::EngineKind,
    policy::{Authority, Capability},
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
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
/// Safety cap on the number of processes returned by [`Tasks::snapshot`].
pub const MAX_PROCESSES: usize = 4096;
/// Maximum number of processes included in the legacy remote `sample.tasks.processes` field.
pub const LEGACY_TASK_LIMIT: usize = 200;
/// Maximum serialized byte size of the remote lean `sample.taskList` field before compression.
pub const TASK_LIST_MAX_BYTES: usize = 1_048_576;

pub(crate) mod details;
#[cfg(target_os = "linux")]
#[path = "tasks_linux.rs"]
mod linux_resources;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(all(test, not(target_os = "windows")))]
#[allow(dead_code)]
#[path = "windows/process_network.rs"]
mod windows_process_network_tests;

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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeanTaskProcess<'a> {
    pid: u32,
    started: &'a str,
    name: &'a str,
    cpu: f32,
    memory: u64,
    can_quit: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    app_name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    memory_percent: Option<f32>,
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
}

impl TaskProcess {
    /// Returns the lean projection used in remote `taskList` payloads, omitting `exe`, `command`,
    /// and `virtualMemory` (fetched on demand via process details).
    pub fn lean(&self) -> LeanTaskProcess<'_> {
        LeanTaskProcess {
            pid: self.pid,
            started: &self.started,
            name: &self.name,
            cpu: self.cpu,
            memory: self.memory,
            can_quit: self.can_quit,
            app_name: self.app_name.as_deref(),
            status: self.status,
            user: self.user.as_deref(),
            parent_pid: self.parent_pid,
            memory_percent: self.memory_percent,
            gpu_percent: self.gpu_percent,
            network_received_per_sec: self.network_received_per_sec,
            network_sent_per_sec: self.network_sent_per_sec,
            disk_read: self.disk_read,
            disk_written: self.disk_written,
            total_disk_read: self.total_disk_read,
            total_disk_written: self.total_disk_written,
            run_time: self.run_time,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskListPayload<'a> {
    pub processes: Vec<LeanTaskProcess<'a>>,
    pub totals: &'a TaskTotals,
    pub truncated: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskTotals {
    pub count: u32,
    pub running: u32,
    pub sleeping: u32,
    pub cpu: f64,
    pub memory: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSnapshot {
    pub processes: Vec<TaskProcess>,
    pub totals: TaskTotals,
    pub truncated: bool,
}

impl TaskSnapshot {
    pub fn empty() -> Self {
        Self {
            processes: Vec::new(),
            totals: TaskTotals::default(),
            truncated: false,
        }
    }

    /// Projects this snapshot into a lean remote `taskList` payload capped at `max_bytes` before
    /// compression, dropping the least busy rows from the end and setting `truncated: true`.
    pub fn lean_task_list(&self, max_bytes: usize) -> TaskListPayload<'_> {
        let mut processes: Vec<LeanTaskProcess<'_>> =
            self.processes.iter().map(TaskProcess::lean).collect();
        let full = TaskListPayload {
            processes,
            totals: &self.totals,
            truncated: self.truncated,
        };
        if serde_json::to_vec(&full)
            .map(|bytes| bytes.len())
            .is_ok_and(|len| len <= max_bytes)
        {
            return full;
        }
        processes = full.processes;
        let empty_truncated = TaskListPayload {
            processes: Vec::new(),
            totals: &self.totals,
            truncated: true,
        };
        let mut used = serde_json::to_vec(&empty_truncated)
            .map(|bytes| bytes.len())
            .unwrap_or(max_bytes.saturating_add(1));
        let mut keep = 0;
        for item in &processes {
            let Ok(encoded) = serde_json::to_vec(item) else {
                break;
            };
            let sep = usize::from(keep > 0);
            let next = used.saturating_add(sep).saturating_add(encoded.len());
            if next > max_bytes {
                break;
            }
            used = next;
            keep += 1;
        }
        processes.truncate(keep);
        TaskListPayload {
            processes,
            totals: &self.totals,
            truncated: true,
        }
    }
}

/// A process details inspection requested for one process.
#[derive(Deserialize)]
pub struct ProcessDetailsCommand {
    pub id: String,
    pub pid: u32,
    pub started: String,
}

/// Outcome of a local `processDetails` command.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessDetailsResult {
    pub id: String,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<details::ProcessDetails>,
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

/// Process action supported by `processAction` and `LocalCommand::ProcessAction`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProcessActionKind {
    Quit,
    ForceQuit,
    Suspend,
    Resume,
    SetPriority,
}

/// Whether a process action targets one process or the process together with its descendants.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProcessActionScope {
    #[default]
    Process,
    Tree,
}

/// Allowed priority levels (no high/realtime by design).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProcessPriority {
    Low,
    BelowNormal,
    Normal,
}

/// Request arguments for `processAction` / `LocalCommand::ProcessAction`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessActionCommand {
    pub id: String,
    pub pid: u32,
    pub started: String,
    pub action: ProcessActionKind,
    #[serde(default)]
    pub scope: ProcessActionScope,
    #[serde(default)]
    pub priority: Option<ProcessPriority>,
    #[serde(default, with = "time::serde::rfc3339::option")]
    pub expires_at: Option<OffsetDateTime>,
}

/// Per-member counts returned for `scope: "tree"` actions.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessActionCounts {
    pub done: u32,
    pub skipped: u32,
    pub failed: u32,
}

/// Outcome of a `processAction` command.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessActionResult {
    pub id: String,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub counts: Option<ProcessActionCounts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Verified executable path returned by `LocalCommand::ProcessPath` for "Show in Finder / Explorer".
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessPathResult {
    pub id: String,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

const QUIT_WAIT_TIMEOUT: Duration = Duration::from_secs(5);
const QUIT_POLL_INTERVAL: Duration = Duration::from_millis(50);
const MAX_TREE_PASSES: usize = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SignalOutcome {
    /// Signal was accepted by the OS.
    Done,
    /// Process vanished, changed identity, or failed `can_quit_in`.
    Unavailable,
    /// Action refused by policy or protection rules (e.g. suspend on protected app, raising priority on Unix).
    Denied(&'static str),
    /// Action is not supported for this process or session (e.g. Windows session 0 / windowless app for `quit`).
    #[cfg_attr(any(target_os = "linux", target_os = "macos"), allow(dead_code))]
    NotSupported(&'static str),
    /// OS call failed for another reason.
    Failed(&'static str),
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
    #[cfg(target_os = "windows")]
    network: crate::windows::process_network::ProcessNetwork,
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
                #[cfg(target_os = "macos")]
                let totals = platform::io_totals_trusted(pid)?;
                #[cfg(not(target_os = "macos"))]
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

pub(super) fn sanitize_text(input: &str, max_chars: usize) -> Option<String> {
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

pub(crate) fn redact_command(args: &[OsString]) -> Option<String> {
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

fn summarize<'a>(processes: impl IntoIterator<Item = &'a TaskProcess>) -> TaskTotals {
    let mut count: u32 = 0;
    let mut running: u32 = 0;
    let mut sleeping: u32 = 0;
    let mut cpu: f64 = 0.0;
    let mut memory: u64 = 0;
    for entry in processes {
        count = count.saturating_add(1);
        match entry.status {
            Some("Running") => running = running.saturating_add(1),
            Some("Sleeping" | "Idle") => sleeping = sleeping.saturating_add(1),
            _ => {}
        }
        cpu += f64::from(entry.cpu);
        memory = memory.saturating_add(entry.memory);
    }
    TaskTotals {
        count,
        running,
        sleeping,
        cpu,
        memory: memory.min(MAX_JS_SAFE_INT),
    }
}

fn cap_processes(
    entries: &mut Vec<(TaskProcess, Option<Owner>, Option<u64>)>,
    limit: usize,
) -> (TaskTotals, bool) {
    let totals = summarize(entries.iter().map(|(entry, _, _)| entry));
    entries.sort_unstable_by(|(a, _, _), (b, _, _)| {
        b.cpu
            .total_cmp(&a.cpu)
            .then(b.memory.cmp(&a.memory))
            .then(a.pid.cmp(&b.pid))
    });
    let truncated = entries.len() > limit;
    entries.truncate(limit);
    (totals, truncated)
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
            #[cfg(target_os = "windows")]
            network: Default::default(),
            #[cfg(unix)]
            users: HashMap::new(),
            #[cfg(windows)]
            accounts: HashMap::new(),
        }
    }

    pub fn snapshot(&mut self) -> TaskSnapshot {
        self.snapshot_with_mode(true)
    }

    pub fn snapshot_background(&mut self) -> TaskSnapshot {
        self.snapshot_with_mode(false)
    }

    fn snapshot_with_mode(&mut self, interactive: bool) -> TaskSnapshot {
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

        let mut sorted_entries: Vec<(TaskProcess, Option<Owner>, Option<u64>)> = self
            .system
            .processes()
            .values()
            .filter(|process| (1..=i32::MAX as u32).contains(&process.pid().as_u32()))
            .map(|process| {
                let pid = process.pid().as_u32();
                let identity = platform::identity(pid);
                let can_quit =
                    identity.is_some() && can_quit_in(&self.system, own_pid, can_signal, process);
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
                    can_quit,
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
                (entry, owner, identity)
            })
            .collect();

        let (totals, truncated) = cap_processes(&mut sorted_entries, MAX_PROCESSES);

        let identities: Vec<_> = sorted_entries
            .iter()
            .filter_map(|(entry, _, identity)| Some((entry.pid, (*identity)?)))
            .collect();
        self.io.sample(&identities);
        let identities_by_pid: HashMap<_, _> = identities.iter().copied().collect();
        #[cfg(target_os = "linux")]
        let resources = self.resources.sample(&identities);
        #[cfg(target_os = "macos")]
        let resources = if interactive {
            self.resources.read(&identities)
        } else {
            self.resources.read_background(&identities)
        };
        #[cfg(target_os = "windows")]
        let gpu = self.gpu.read();
        #[cfg(target_os = "windows")]
        let network = self.network.read(&identities);

        let processes = sorted_entries
            .into_iter()
            .map(|(mut entry, owner, _)| {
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
                {
                    if let (Some(gpu), Some(process)) =
                        (&gpu, self.system.process(Pid::from_u32(entry.pid)))
                    {
                        entry.gpu_percent =
                            gpu.usage(entry.pid, process.start_time()).map(f64::from);
                    }
                    if let (Some(network), Some(&started)) =
                        (&network, identities_by_pid.get(&entry.pid))
                        && let Some(rate) = network.rate(entry.pid, started)
                    {
                        entry.network_received_per_sec =
                            Some(rate.received_per_sec.min(MAX_JS_SAFE_INT));
                        entry.network_sent_per_sec = Some(rate.sent_per_sec.min(MAX_JS_SAFE_INT));
                    }
                }
                entry.user = owner.and_then(|owner| self.owner_name(owner));
                entry
            })
            .collect();

        TaskSnapshot {
            processes,
            totals,
            truncated,
        }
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

    /// Force quits the process identified by `(pid, started)` after authorizing the command again.
    ///
    /// Resolves the target directly against the live operating system process instead of a
    /// previously captured or truncated list. Refused commands report `unavailable`, the same
    /// outcome as a process that is gone or whose identity changed.
    pub fn force_quit(&self, task: TaskCommand, authority: &Authority) -> TaskResult {
        let status = match authority.authorize(
            Capability::ProcessKill,
            Some(EngineKind::Processes),
            task.expires_at,
        ) {
            Ok(()) => self.execute(&task),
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

    fn execute(&self, task: &TaskCommand) -> &'static str {
        if !(2..=i32::MAX as u32).contains(&task.pid) {
            return "unavailable";
        }
        let Ok(expected) = task.started.parse::<u64>() else {
            return "unavailable";
        };
        if platform::identity(task.pid) != Some(expected) {
            return "unavailable";
        }
        if resolve_for_quit(task.pid, self.own_pid, self.can_signal) {
            platform::force_quit(task.pid, expected)
        } else {
            "unavailable"
        }
    }

    /// Inspects a live process by `(pid, started)` using `redact_command` and never reading env vars.
    pub fn process_details(
        &self,
        command: ProcessDetailsCommand,
        mode: details::DetailMode,
    ) -> ProcessDetailsResult {
        match inspect_process_details(command.pid, &command.started, mode) {
            Some(details) => ProcessDetailsResult {
                id: command.id,
                status: "ok",
                details: Some(details),
            },
            None => ProcessDetailsResult {
                id: command.id,
                status: "unavailable",
                details: None,
            },
        }
    }

    /// Resolves and verifies the live absolute executable path of `(pid, started)`.
    /// Used by the desktop "Show the file" action so the renderer never supplies a path.
    pub fn process_path(&self, task: TaskCommand) -> ProcessPathResult {
        let Some(expected) = parse_target_identity(task.pid, &task.started, 1) else {
            return ProcessPathResult {
                id: task.id,
                status: "unavailable",
                path: None,
            };
        };
        if platform::identity(task.pid) != Some(expected) {
            return ProcessPathResult {
                id: task.id,
                status: "unavailable",
                path: None,
            };
        }
        let target_pid = Pid::from_u32(task.pid);
        let mut fresh = System::new();
        fresh.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[target_pid]),
            false,
            ProcessRefreshKind::nothing().with_exe(UpdateKind::Always),
        );
        if platform::identity(task.pid) != Some(expected) {
            return ProcessPathResult {
                id: task.id,
                status: "unavailable",
                path: None,
            };
        }
        let path = fresh
            .process(target_pid)
            .and_then(Process::exe)
            .filter(|exe| exe.is_absolute() && exe.exists())
            .map(|exe| exe.to_string_lossy().into_owned());
        match path {
            Some(path) => ProcessPathResult {
                id: task.id,
                status: "ok",
                path: Some(path),
            },
            None => ProcessPathResult {
                id: task.id,
                status: "unavailable",
                path: None,
            },
        }
    }

    /// Executes a `processAction` (`quit`, `forceQuit`, `suspend`, `resume`, `setPriority`) on
    /// either a single process or its descendant tree, after re-authorizing against `authority`.
    pub fn process_action(
        &self,
        command: ProcessActionCommand,
        authority: &Authority,
    ) -> ProcessActionResult {
        if let Err(denial) = authority.authorize(
            Capability::ProcessKill,
            Some(EngineKind::Processes),
            command.expires_at,
        ) {
            eprintln!("Process action {} refused: {denial}.", command.id);
            return ProcessActionResult {
                id: command.id,
                status: "denied",
                counts: None,
                reason: Some(denial.to_string()),
            };
        }
        if command.action == ProcessActionKind::SetPriority && command.priority.is_none() {
            return ProcessActionResult {
                id: command.id,
                status: "failed",
                counts: None,
                reason: Some(String::from("Priority level is required.")),
            };
        }
        if command.action != ProcessActionKind::SetPriority && command.priority.is_some() {
            return ProcessActionResult {
                id: command.id,
                status: "failed",
                counts: None,
                reason: Some(String::from("Priority is only valid for setPriority.")),
            };
        }
        let Some(expected) = parse_target_identity(command.pid, &command.started, 2) else {
            return ProcessActionResult {
                id: command.id,
                status: "unavailable",
                counts: None,
                reason: Some(String::from("The process is gone, changed or invalid.")),
            };
        };
        if platform::identity(command.pid) != Some(expected) {
            return ProcessActionResult {
                id: command.id,
                status: "unavailable",
                counts: None,
                reason: Some(String::from("The process exited or its PID was reused.")),
            };
        }
        match command.scope {
            ProcessActionScope::Process => self.execute_single_action(&command, expected),
            ProcessActionScope::Tree => self.execute_tree_action(&command, expected),
        }
    }

    fn execute_single_action(
        &self,
        command: &ProcessActionCommand,
        expected: u64,
    ) -> ProcessActionResult {
        let outcome = self.signal_verified(command.pid, expected, command.action, command.priority);
        match outcome {
            SignalOutcome::Done => {
                if command.action == ProcessActionKind::Quit {
                    if wait_for_exit(&[(command.pid, expected)], QUIT_WAIT_TIMEOUT) {
                        ProcessActionResult {
                            id: command.id.clone(),
                            status: "exited",
                            counts: None,
                            reason: None,
                        }
                    } else {
                        ProcessActionResult {
                            id: command.id.clone(),
                            status: "stillRunning",
                            counts: None,
                            reason: Some(String::from(
                                "The process is still running and may be asking to save unsaved work.",
                            )),
                        }
                    }
                } else {
                    ProcessActionResult {
                        id: command.id.clone(),
                        status: "done",
                        counts: None,
                        reason: None,
                    }
                }
            }
            SignalOutcome::Unavailable => ProcessActionResult {
                id: command.id.clone(),
                status: "unavailable",
                counts: None,
                reason: Some(String::from(
                    "The process is gone, changed or may not be modified.",
                )),
            },
            SignalOutcome::Denied(reason) => ProcessActionResult {
                id: command.id.clone(),
                status: "denied",
                counts: None,
                reason: Some(String::from(reason)),
            },
            SignalOutcome::NotSupported(reason) => ProcessActionResult {
                id: command.id.clone(),
                status: "notSupported",
                counts: None,
                reason: Some(String::from(reason)),
            },
            SignalOutcome::Failed(reason) => ProcessActionResult {
                id: command.id.clone(),
                status: "failed",
                counts: None,
                reason: Some(String::from(reason)),
            },
        }
    }

    fn execute_tree_action(
        &self,
        command: &ProcessActionCommand,
        root_started: u64,
    ) -> ProcessActionResult {
        let root_check =
            check_action_target(command.pid, self.own_pid, self.can_signal, command.action);
        if let Err(reason) = root_check {
            return match reason {
                TargetRejection::Unavailable => ProcessActionResult {
                    id: command.id.clone(),
                    status: "unavailable",
                    counts: Some(ProcessActionCounts {
                        done: 0,
                        skipped: 1,
                        failed: 0,
                    }),
                    reason: Some(String::from(
                        "The target process is gone, changed or may not be modified.",
                    )),
                },
                TargetRejection::Denied(message) => ProcessActionResult {
                    id: command.id.clone(),
                    status: "denied",
                    counts: Some(ProcessActionCounts {
                        done: 0,
                        skipped: 1,
                        failed: 0,
                    }),
                    reason: Some(String::from(message)),
                },
            };
        }

        // Collect all descendants before sending the first signal, because children lose their
        // parent PID once the parent exits.
        let mut system = System::new();
        let initial_descendants =
            snapshot_and_collect_descendants(&mut system, command.pid, root_started);
        let mut seen: HashSet<u32> = HashSet::new();
        let mut counts = ProcessActionCounts::default();
        let mut quit_targets: Vec<(u32, u64)> = Vec::new();
        let mut last_reason: Option<String> = None;

        for pass in 0..MAX_TREE_PASSES {
            let batch: Vec<(u32, u64)> = if pass == 0 {
                let mut list = Vec::with_capacity(1 + initial_descendants.len());
                list.push((command.pid, root_started));
                list.extend(initial_descendants.iter().copied());
                list
            } else {
                let newly_found =
                    snapshot_and_collect_descendants(&mut system, command.pid, root_started);
                let fresh: Vec<(u32, u64)> = newly_found
                    .into_iter()
                    .filter(|(pid, _)| !seen.contains(pid))
                    .collect();
                if fresh.is_empty() {
                    break;
                }
                fresh
            };

            let mut acted_this_pass = false;
            for (pid, started) in batch {
                if !seen.insert(pid) {
                    continue;
                }
                acted_this_pass = true;
                match self.signal_verified(pid, started, command.action, command.priority) {
                    SignalOutcome::Done => {
                        counts.done = counts.done.saturating_add(1);
                        if command.action == ProcessActionKind::Quit {
                            quit_targets.push((pid, started));
                        }
                    }
                    SignalOutcome::Unavailable | SignalOutcome::Denied(_) => {
                        counts.skipped = counts.skipped.saturating_add(1);
                    }
                    SignalOutcome::NotSupported(reason) => {
                        counts.failed = counts.failed.saturating_add(1);
                        last_reason.get_or_insert_with(|| String::from(reason));
                    }
                    SignalOutcome::Failed(reason) => {
                        counts.failed = counts.failed.saturating_add(1);
                        last_reason.get_or_insert_with(|| String::from(reason));
                    }
                }
            }
            if !acted_this_pass {
                break;
            }
        }

        if command.action == ProcessActionKind::Quit && !quit_targets.is_empty() {
            if wait_for_exit(&quit_targets, QUIT_WAIT_TIMEOUT) {
                return ProcessActionResult {
                    id: command.id.clone(),
                    status: "exited",
                    counts: Some(counts),
                    reason: last_reason,
                };
            }
            return ProcessActionResult {
                id: command.id.clone(),
                status: "stillRunning",
                counts: Some(counts),
                reason: Some(String::from(
                    "Some processes are still running and may be asking to save unsaved work.",
                )),
            };
        }

        let status = if counts.done > 0 {
            "done"
        } else if counts.failed > 0 {
            "failed"
        } else {
            "unavailable"
        };
        ProcessActionResult {
            id: command.id.clone(),
            status,
            counts: Some(counts),
            reason: last_reason,
        }
    }

    fn signal_verified(
        &self,
        pid: u32,
        expected: u64,
        action: ProcessActionKind,
        priority: Option<ProcessPriority>,
    ) -> SignalOutcome {
        if !(2..=i32::MAX as u32).contains(&pid) {
            return SignalOutcome::Unavailable;
        }
        if platform::identity(pid) != Some(expected) {
            return SignalOutcome::Unavailable;
        }
        if let Err(rejection) = check_action_target(pid, self.own_pid, self.can_signal, action) {
            return match rejection {
                TargetRejection::Unavailable => SignalOutcome::Unavailable,
                TargetRejection::Denied(reason) => SignalOutcome::Denied(reason),
            };
        }
        if platform::identity(pid) != Some(expected) {
            return SignalOutcome::Unavailable;
        }
        match action {
            ProcessActionKind::Quit => platform::quit(pid, expected),
            ProcessActionKind::ForceQuit => match platform::force_quit(pid, expected) {
                "stopped" => SignalOutcome::Done,
                "unavailable" => SignalOutcome::Unavailable,
                _ => SignalOutcome::Failed("The operating system refused to stop the process."),
            },
            ProcessActionKind::Suspend => platform::suspend(pid, expected),
            ProcessActionKind::Resume => platform::resume(pid, expected),
            ProcessActionKind::SetPriority => match priority {
                Some(level) => platform::set_priority(pid, expected, level),
                None => SignalOutcome::Failed("Priority level is required."),
            },
        }
    }
}

enum TargetRejection {
    Unavailable,
    Denied(&'static str),
}

fn parse_target_identity(pid: u32, started: &str, min_pid: u32) -> Option<u64> {
    if !(min_pid..=i32::MAX as u32).contains(&pid) {
        return None;
    }
    started.parse::<u64>().ok()
}

fn check_action_target(
    pid: u32,
    own_pid: Pid,
    can_signal: bool,
    action: ProcessActionKind,
) -> Result<(), TargetRejection> {
    let target_pid = Pid::from_u32(pid);
    if target_pid == own_pid {
        return if action == ProcessActionKind::Suspend {
            Err(TargetRejection::Denied(
                "Suspending NodeStats or protected system processes is not allowed.",
            ))
        } else {
            Err(TargetRejection::Unavailable)
        };
    }
    let mut fresh = System::new();
    fresh.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[target_pid, own_pid]),
        false,
        refresh_kind(),
    );
    let mut cursor = fresh.process(own_pid).and_then(Process::parent);
    for _ in 0..128 {
        let Some(parent_pid) = cursor else {
            break;
        };
        if parent_pid.as_u32() == 0 {
            break;
        }
        if parent_pid == target_pid {
            return if action == ProcessActionKind::Suspend {
                Err(TargetRejection::Denied(
                    "Suspending NodeStats or protected system processes is not allowed.",
                ))
            } else {
                Err(TargetRejection::Unavailable)
            };
        }
        if fresh.process(parent_pid).is_some() {
            break;
        }
        fresh.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[parent_pid]),
            false,
            refresh_kind(),
        );
        cursor = fresh.process(parent_pid).and_then(Process::parent);
    }
    let Some(process) = fresh.process(target_pid) else {
        return Err(TargetRejection::Unavailable);
    };
    if action == ProcessActionKind::Suspend
        && let Some(exe) = process.exe().filter(|path| path.is_absolute())
        && (protected_executable(exe) || is_desktop_app_executable(exe))
    {
        return Err(TargetRejection::Denied(
            "Suspending NodeStats or protected system processes is not allowed.",
        ));
    }
    if can_quit_in(&fresh, own_pid, can_signal, process) {
        Ok(())
    } else {
        Err(TargetRejection::Unavailable)
    }
}

fn is_desktop_app_executable(exe: &Path) -> bool {
    if exe.ancestors().any(|path| {
        path.extension().is_some_and(|ext| ext == "app")
            && path
                .file_stem()
                .is_some_and(|stem| stem.to_string_lossy().eq_ignore_ascii_case("nodestats"))
    }) {
        return true;
    }
    exe.file_name().is_some_and(|name| {
        let lower = name.to_string_lossy().to_ascii_lowercase();
        matches!(
            lower.as_str(),
            "nodestats" | "nodestats.exe" | "nodestats-desktop" | "nodestats-desktop.exe"
        )
    })
}

fn snapshot_and_collect_descendants(
    system: &mut System,
    root_pid: u32,
    root_started: u64,
) -> Vec<(u32, u64)> {
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, refresh_kind());
    let mut children_by_parent: HashMap<u32, Vec<(u32, u64, u64)>> = HashMap::new();
    for proc_info in system.processes().values() {
        let pid = proc_info.pid().as_u32();
        if !(2..=i32::MAX as u32).contains(&pid) {
            continue;
        }
        let Some(parent_pid) = proc_info.parent().map(Pid::as_u32) else {
            continue;
        };
        if parent_pid < 2 {
            continue;
        }
        if let Some(identity) = platform::identity(pid) {
            children_by_parent.entry(parent_pid).or_default().push((
                pid,
                identity,
                proc_info.start_time(),
            ));
        }
    }
    let root_start_time = system
        .process(Pid::from_u32(root_pid))
        .map(Process::start_time)
        .unwrap_or(0);
    let mut visited: HashSet<u32> = HashSet::new();
    visited.insert(root_pid);
    let mut queue: Vec<(u32, u64, u64)> = vec![(root_pid, root_started, root_start_time)];
    let mut ordered: Vec<(u32, u64)> = Vec::new();
    while let Some((parent_pid, parent_identity, parent_start_time)) = queue.pop() {
        let Some(children) = children_by_parent.get(&parent_pid) else {
            continue;
        };
        for &(child_pid, child_identity, child_start_time) in children {
            if !visited.insert(child_pid) {
                continue;
            }
            // Ignore processes that started before their reported parent (reused parent PID).
            if child_identity < parent_identity && child_start_time < parent_start_time {
                continue;
            }
            ordered.push((child_pid, child_identity));
            queue.push((child_pid, child_identity, child_start_time));
        }
    }
    ordered
}

fn wait_for_exit(targets: &[(u32, u64)], timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        let any_alive = targets
            .iter()
            .any(|&(pid, started)| platform::identity(pid) == Some(started));
        if !any_alive {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(
            QUIT_POLL_INTERVAL.min(deadline.saturating_duration_since(Instant::now())),
        );
    }
}

fn resolve_for_quit(pid: u32, own_pid: Pid, can_signal: bool) -> bool {
    let target_pid = Pid::from_u32(pid);
    if target_pid == own_pid {
        return false;
    }
    let mut fresh = System::new();
    fresh.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[target_pid, own_pid]),
        false,
        refresh_kind(),
    );
    let mut cursor = fresh.process(own_pid).and_then(Process::parent);
    for _ in 0..128 {
        let Some(parent_pid) = cursor else {
            break;
        };
        if parent_pid.as_u32() == 0 {
            break;
        }
        if parent_pid == target_pid {
            return false;
        }
        if fresh.process(parent_pid).is_some() {
            break;
        }
        fresh.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[parent_pid]),
            false,
            refresh_kind(),
        );
        cursor = fresh.process(parent_pid).and_then(Process::parent);
    }
    fresh
        .process(target_pid)
        .is_some_and(|process| can_quit_in(&fresh, own_pid, can_signal, process))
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
/// Inspects a live process by `(pid, started)` using `redact_command` and never reading env vars.
pub(crate) fn inspect_process_details(
    pid: u32,
    started: &str,
    mode: details::DetailMode,
) -> Option<details::ProcessDetails> {
    let expected = parse_target_identity(pid, started, 1)?;
    Some(details::inspect(pid, expected, mode))
}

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
    use super::{ProcessPriority, SignalOutcome};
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

    fn send_pidfd_signal(pid: u32, expected: u64, signal: libc::c_int) -> SignalOutcome {
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0u32) };
        if fd < 0 {
            return SignalOutcome::Unavailable;
        }
        let fd = unsafe { OwnedFd::from_raw_fd(fd as i32) };
        if identity(pid) != Some(expected) {
            return SignalOutcome::Unavailable;
        }
        let result = unsafe {
            libc::syscall(
                libc::SYS_pidfd_send_signal,
                fd.as_raw_fd(),
                signal,
                std::ptr::null::<libc::siginfo_t>(),
                0u32,
            )
        };
        if result == 0 {
            SignalOutcome::Done
        } else {
            let err = std::io::Error::last_os_error();
            if matches!(err.raw_os_error(), Some(libc::EPERM | libc::EACCES)) {
                SignalOutcome::Denied(
                    "The operating system denied permission to signal this process.",
                )
            } else {
                SignalOutcome::Failed("The operating system refused to signal this process.")
            }
        }
    }

    pub fn force_quit(pid: u32, expected: u64) -> &'static str {
        match send_pidfd_signal(pid, expected, libc::SIGKILL) {
            SignalOutcome::Done => "stopped",
            SignalOutcome::Unavailable => "unavailable",
            _ => "failed",
        }
    }

    pub fn quit(pid: u32, expected: u64) -> SignalOutcome {
        send_pidfd_signal(pid, expected, libc::SIGTERM)
    }

    pub fn suspend(pid: u32, expected: u64) -> SignalOutcome {
        send_pidfd_signal(pid, expected, libc::SIGSTOP)
    }

    pub fn resume(pid: u32, expected: u64) -> SignalOutcome {
        send_pidfd_signal(pid, expected, libc::SIGCONT)
    }

    pub fn set_priority(pid: u32, expected: u64, level: ProcessPriority) -> SignalOutcome {
        if identity(pid) != Some(expected) {
            return SignalOutcome::Unavailable;
        }
        let nice = match level {
            ProcessPriority::Low => 19,
            ProcessPriority::BelowNormal => 10,
            ProcessPriority::Normal => 0,
        };
        let rc = unsafe { libc::setpriority(libc::PRIO_PROCESS, pid as libc::id_t, nice) };
        if rc == 0 {
            return SignalOutcome::Done;
        }
        let err = std::io::Error::last_os_error();
        if matches!(err.raw_os_error(), Some(libc::EACCES | libc::EPERM)) {
            SignalOutcome::Denied(
                "Permission denied. Normal users on Unix cannot raise process priority back up.",
            )
        } else if err.raw_os_error() == Some(libc::ESRCH) {
            SignalOutcome::Unavailable
        } else {
            SignalOutcome::Failed("The operating system refused to change process priority.")
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{ProcessPriority, SignalOutcome, macos};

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

    pub fn io_totals_trusted(pid: u32) -> Option<(u64, u64)> {
        let mut usage = std::mem::MaybeUninit::<libc::rusage_info_v2>::uninit();
        let result = unsafe {
            libc::proc_pid_rusage(pid as i32, libc::RUSAGE_INFO_V2, usage.as_mut_ptr().cast())
        };
        if result != 0 {
            return None;
        }
        let usage = unsafe { usage.assume_init() };
        Some((usage.ri_diskio_bytesread, usage.ri_diskio_byteswritten))
    }

    #[allow(dead_code)]
    pub fn io_totals(pid: u32, expected: u64) -> Option<(u64, u64)> {
        let totals = io_totals_trusted(pid)?;
        (identity(pid)? == expected).then_some(totals)
    }

    fn send_signal(pid: u32, expected: u64, signal: libc::c_int) -> SignalOutcome {
        if identity(pid) != Some(expected) {
            return SignalOutcome::Unavailable;
        }
        if unsafe { libc::kill(pid as i32, signal) } == 0 {
            SignalOutcome::Done
        } else {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ESRCH) {
                SignalOutcome::Unavailable
            } else if matches!(err.raw_os_error(), Some(libc::EPERM | libc::EACCES)) {
                SignalOutcome::Denied(
                    "The operating system denied permission to signal this process.",
                )
            } else {
                SignalOutcome::Failed("The operating system refused to signal this process.")
            }
        }
    }

    pub fn force_quit(pid: u32, expected: u64) -> &'static str {
        match send_signal(pid, expected, libc::SIGKILL) {
            SignalOutcome::Done => "stopped",
            SignalOutcome::Unavailable => "unavailable",
            _ => "failed",
        }
    }

    pub fn quit(pid: u32, expected: u64) -> SignalOutcome {
        match macos::request_app_terminate(pid, expected) {
            macos::AppTerminateOutcome::Requested => SignalOutcome::Done,
            macos::AppTerminateOutcome::Unavailable => SignalOutcome::Unavailable,
            macos::AppTerminateOutcome::NotGuiApp => send_signal(pid, expected, libc::SIGTERM),
        }
    }

    pub fn suspend(pid: u32, expected: u64) -> SignalOutcome {
        send_signal(pid, expected, libc::SIGSTOP)
    }

    pub fn resume(pid: u32, expected: u64) -> SignalOutcome {
        send_signal(pid, expected, libc::SIGCONT)
    }

    pub fn set_priority(pid: u32, expected: u64, level: ProcessPriority) -> SignalOutcome {
        if identity(pid) != Some(expected) {
            return SignalOutcome::Unavailable;
        }
        let nice = match level {
            ProcessPriority::Low => 19,
            ProcessPriority::BelowNormal => 10,
            ProcessPriority::Normal => 0,
        };
        let rc = unsafe { libc::setpriority(libc::PRIO_PROCESS, pid as libc::id_t, nice) };
        if rc == 0 {
            return SignalOutcome::Done;
        }
        let err = std::io::Error::last_os_error();
        if matches!(err.raw_os_error(), Some(libc::EACCES | libc::EPERM)) {
            SignalOutcome::Denied(
                "Permission denied. Normal users on Unix cannot raise process priority back up.",
            )
        } else if err.raw_os_error() == Some(libc::ESRCH) {
            SignalOutcome::Unavailable
        } else {
            SignalOutcome::Failed("The operating system refused to change process priority.")
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::{ProcessPriority, SignalOutcome};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE},
        Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation},
        System::Threading::{
            BELOW_NORMAL_PRIORITY_CLASS, GetCurrentProcess, GetCurrentProcessId,
            GetProcessIoCounters, GetProcessTimes, IDLE_PRIORITY_CLASS, IO_COUNTERS,
            NORMAL_PRIORITY_CLASS, OpenProcess, OpenProcessToken,
            PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION, PROCESS_SUSPEND_RESUME,
            PROCESS_TERMINATE, SetPriorityClass, TerminateProcess,
        },
    };

    const WM_CLOSE: u32 = 0x0010;
    type WndEnumProc = unsafe extern "system" fn(isize, isize) -> i32;
    type NtProcessFn = unsafe extern "system" fn(HANDLE) -> i32;

    #[link(name = "user32")]
    unsafe extern "system" {
        fn EnumWindows(callback: WndEnumProc, lparam: isize) -> i32;
        fn GetWindowThreadProcessId(hwnd: isize, process_id: *mut u32) -> u32;
        fn IsWindowVisible(hwnd: isize) -> i32;
        fn PostMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetModuleHandleW(module_name: *const u16) -> isize;
        fn GetProcAddress(module: isize, proc_name: *const u8) -> *const core::ffi::c_void;
        fn ProcessIdToSessionId(process_id: u32, session_id: *mut u32) -> i32;
    }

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

    struct CloseState {
        pid: u32,
        posted: u32,
    }

    unsafe extern "system" fn close_window_cb(hwnd: isize, lparam: isize) -> i32 {
        let state = unsafe { &mut *(lparam as *mut CloseState) };
        let mut wpid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, &mut wpid) };
        if wpid == state.pid
            && unsafe { IsWindowVisible(hwnd) } != 0
            && unsafe { PostMessageW(hwnd, WM_CLOSE, 0, 0) } != 0
        {
            state.posted = state.posted.saturating_add(1);
        }
        1
    }

    pub fn quit(pid: u32, expected: u64) -> SignalOutcome {
        if identity(pid) != Some(expected) {
            return SignalOutcome::Unavailable;
        }
        let mut session_id = u32::MAX;
        if unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session_id) } != 0
            && session_id == 0
        {
            return SignalOutcome::NotSupported(
                "Graceful quit is not supported from a Windows service in session 0.",
            );
        }
        let mut state = CloseState { pid, posted: 0 };
        unsafe { EnumWindows(close_window_cb, (&mut state as *mut CloseState) as isize) };
        if state.posted == 0 {
            SignalOutcome::NotSupported(
                "This process has no visible top-level window to receive a close request.",
            )
        } else {
            SignalOutcome::Done
        }
    }

    fn nt_process_action(pid: u32, expected: u64, symbol: &[u8]) -> SignalOutcome {
        let Some(handle) = open(
            pid,
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SUSPEND_RESUME,
        ) else {
            return SignalOutcome::Unavailable;
        };
        if started(&handle) != Some(expected) {
            return SignalOutcome::Unavailable;
        }
        let module_name: Vec<u16> = "ntdll.dll\0".encode_utf16().collect();
        let ntdll = unsafe { GetModuleHandleW(module_name.as_ptr()) };
        if ntdll == 0 {
            return SignalOutcome::NotSupported("ntdll.dll is unavailable on this host.");
        }
        let proc = unsafe { GetProcAddress(ntdll, symbol.as_ptr()) };
        if proc.is_null() {
            return SignalOutcome::NotSupported("Process suspend/resume API is unavailable.");
        }
        let func: NtProcessFn = unsafe { std::mem::transmute(proc) };
        let status = unsafe { func(handle.0) };
        if status == 0 {
            SignalOutcome::Done
        } else {
            SignalOutcome::Failed("Windows refused to suspend or resume this process.")
        }
    }

    pub fn suspend(pid: u32, expected: u64) -> SignalOutcome {
        nt_process_action(pid, expected, b"NtSuspendProcess\0")
    }

    pub fn resume(pid: u32, expected: u64) -> SignalOutcome {
        nt_process_action(pid, expected, b"NtResumeProcess\0")
    }

    pub fn set_priority(pid: u32, expected: u64, level: ProcessPriority) -> SignalOutcome {
        let Some(handle) = open(
            pid,
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION,
        ) else {
            return SignalOutcome::Unavailable;
        };
        if started(&handle) != Some(expected) {
            return SignalOutcome::Unavailable;
        }
        let class = match level {
            ProcessPriority::Low => IDLE_PRIORITY_CLASS,
            ProcessPriority::BelowNormal => BELOW_NORMAL_PRIORITY_CLASS,
            ProcessPriority::Normal => NORMAL_PRIORITY_CLASS,
        };
        if unsafe { SetPriorityClass(handle.0, class) } != 0 {
            SignalOutcome::Done
        } else {
            SignalOutcome::Failed("Windows refused to change process priority.")
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
mod platform {
    use super::{ProcessPriority, SignalOutcome};

    pub fn identity(_: u32) -> Option<u64> {
        None
    }
    pub fn io_totals(_: u32, _: u64) -> Option<(u64, u64)> {
        None
    }
    pub fn force_quit(_: u32, _: u64) -> &'static str {
        "unavailable"
    }
    pub fn quit(_: u32, _: u64) -> SignalOutcome {
        SignalOutcome::NotSupported("Graceful quit is not supported on this platform.")
    }
    pub fn suspend(_: u32, _: u64) -> SignalOutcome {
        SignalOutcome::NotSupported("Suspend is not supported on this platform.")
    }
    pub fn resume(_: u32, _: u64) -> SignalOutcome {
        SignalOutcome::NotSupported("Resume is not supported on this platform.")
    }
    pub fn set_priority(_: u32, _: u64, _: ProcessPriority) -> SignalOutcome {
        SignalOutcome::NotSupported("Setting priority is not supported on this platform.")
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
    use std::sync::Arc;

    fn synthetic_entry(pid: u32, cpu: f32, memory: u64, status: &'static str) -> TaskProcess {
        TaskProcess {
            pid,
            started: String::from("1"),
            name: format!("proc-{pid}"),
            cpu,
            memory,
            can_quit: false,
            app_name: None,
            status: Some(status),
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
        }
    }

    #[test]
    fn totals_are_computed_before_capping_and_truncation_is_reported() {
        let mut over_legacy: Vec<_> = (1..=250u32)
            .map(|pid| {
                let status = if pid % 5 == 0 {
                    "Running"
                } else if pid % 5 == 1 {
                    "Idle"
                } else if pid % 5 == 2 {
                    "Waiting"
                } else {
                    "Sleeping"
                };
                (
                    synthetic_entry(pid, pid as f32 * 0.1, 1000, status),
                    None,
                    None,
                )
            })
            .collect();
        let (totals, truncated) = cap_processes(&mut over_legacy, MAX_PROCESSES);
        assert!(!truncated);
        assert_eq!(over_legacy.len(), 250);
        assert_eq!(totals.count, 250);
        assert_eq!(totals.running, 50);
        assert_eq!(totals.sleeping, 150); // Sleeping (100) + Idle (50)
        assert_eq!(totals.memory, 250_000);
        assert!((totals.cpu - (250.0 * 251.0 / 2.0) * 0.1).abs() < 1e-3);
        assert_eq!(over_legacy[0].0.pid, 250);
        assert_eq!(over_legacy[249].0.pid, 1);

        let mut over_cap: Vec<_> = (1..=(MAX_PROCESSES as u32 + 50))
            .map(|pid| (synthetic_entry(pid, 1.0, 10, "Sleeping"), None, None))
            .collect();
        let (cap_totals, cap_truncated) = cap_processes(&mut over_cap, MAX_PROCESSES);
        assert!(cap_truncated);
        assert_eq!(over_cap.len(), MAX_PROCESSES);
        assert_eq!(cap_totals.count, MAX_PROCESSES as u32 + 50);
        assert_eq!(cap_totals.sleeping, MAX_PROCESSES as u32 + 50);
        assert_eq!(cap_totals.memory, (MAX_PROCESSES as u64 + 50) * 10);
    }

    #[test]
    fn lean_task_list_omits_detail_fields_and_caps_bytes_dropping_least_busy() {
        let processes: Vec<TaskProcess> = (0..50u32)
            .map(|i| {
                let mut entry = synthetic_entry(i + 1, (50 - i) as f32, 1024, "Running");
                entry.app_name = Some(String::from("ExampleApp"));
                entry.user = Some(String::from("alice"));
                entry.virtual_memory = Some(123_456);
                entry.exe = Some(String::from(
                    "/Applications/Example.app/Contents/MacOS/Example",
                ));
                entry.command = Some(String::from("/Applications/Example.app --secret=nope"));
                entry
            })
            .collect();
        let snapshot = TaskSnapshot {
            processes,
            totals: TaskTotals {
                count: 50,
                running: 50,
                sleeping: 0,
                cpu: 1275.0,
                memory: 51_200,
            },
            truncated: false,
        };

        let full = snapshot.lean_task_list(TASK_LIST_MAX_BYTES);
        assert!(!full.truncated);
        assert_eq!(full.processes.len(), 50);
        let full_value = serde_json::to_value(&full).unwrap();
        let first = &full_value["processes"][0];
        assert_eq!(first["pid"], 1);
        assert!(first.get("exe").is_none());
        assert!(first.get("command").is_none());
        assert!(first.get("virtualMemory").is_none());
        assert_eq!(full_value["totals"]["count"], 50);

        let one_row_bytes = serde_json::to_vec(&snapshot.processes[0].lean())
            .unwrap()
            .len();
        let cap = 220 + one_row_bytes * 5;
        let capped = snapshot.lean_task_list(cap);
        let capped_bytes = serde_json::to_vec(&capped).unwrap();
        assert!(capped.truncated);
        assert!(capped_bytes.len() <= cap);
        assert!(capped.processes.len() < 50);
        assert!(!capped.processes.is_empty());
        // Busiest rows stay first; least busy rows at the end are dropped.
        assert_eq!(capped.processes[0].pid, 1);
        assert_eq!(capped.totals.count, 50);
    }

    #[test]
    fn resolves_live_targets_by_identity_and_refuses_changed_or_protected_processes() {
        let executable = if cfg!(target_os = "macos") {
            "/bin/sleep"
        } else {
            "/usr/bin/sleep"
        };
        let Ok(mut child) = std::process::Command::new(executable).arg("30").spawn() else {
            return;
        };
        let manager = Tasks::new();
        let check = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let started = platform::identity(child.id()).unwrap().to_string();
            let make_command = |pid, started| TaskCommand {
                id: String::from("test"),
                pid,
                started,
                expires_at: None,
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
                    .force_quit(make_command(child.id(), String::from("0")), &authority)
                    .status,
                "unavailable"
            );
            assert_eq!(
                manager
                    .force_quit(
                        make_command(child.id(), String::from("not-a-number")),
                        &authority
                    )
                    .status,
                "unavailable"
            );
            assert_eq!(
                manager
                    .force_quit(make_command(1, String::from("1")), &authority)
                    .status,
                "unavailable"
            );
            let own_pid = process::id();
            let own_started = platform::identity(own_pid).unwrap().to_string();
            assert_eq!(
                manager
                    .force_quit(make_command(own_pid, own_started), &authority)
                    .status,
                "unavailable"
            );
            if manager.can_signal {
                // Works even when Tasks::snapshot() was never called.
                assert_eq!(
                    manager
                        .force_quit(make_command(child.id(), started), &authority)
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
        let manager = Tasks::new();
        let started = platform::identity(child.id()).unwrap().to_string();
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
        let status = manager.force_quit(command, &authority).status;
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
        assert!(!snapshot.processes.is_empty());
        if !snapshot.truncated {
            assert_eq!(snapshot.totals.count as usize, snapshot.processes.len());
        } else {
            assert_eq!(snapshot.processes.len(), MAX_PROCESSES);
            assert!(snapshot.totals.count as usize > MAX_PROCESSES);
        }
        assert!(
            snapshot
                .processes
                .iter()
                .any(|item| item.status.is_some() && item.run_time.is_some())
        );
        // Non-canQuit rows (such as our own process) still carry the kernel start identity.
        let own_pid = process::id();
        let own_identity = platform::identity(own_pid).unwrap().to_string();
        let own_row = snapshot
            .processes
            .iter()
            .find(|item| item.pid == own_pid)
            .expect("own process is listed");
        assert!(!own_row.can_quit);
        assert_eq!(own_row.started, own_identity);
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
        assert!(
            snapshot
                .processes
                .iter()
                .any(|item| item.pid == process::id())
        );
        assert!(snapshot.processes.iter().all(|item| item.pid != thread_id));
    }

    fn authority_for(
        flags: Flags,
        config: Option<&str>,
    ) -> (
        tempfile::TempDir,
        FixedReachability,
        Arc<policy::PolicyHandle>,
    ) {
        let (dir, policy) = policy::testing::handle(EntryPoint::DesktopLocal, flags);
        if let Some(config) = config {
            std::fs::write(dir.path().join(crate::config::CONFIG_FILE), config).unwrap();
        }
        (dir, FixedReachability(EngineState::Available), policy)
    }

    fn action_cmd(
        pid: u32,
        started: String,
        action: ProcessActionKind,
        scope: ProcessActionScope,
        priority: Option<ProcessPriority>,
    ) -> ProcessActionCommand {
        ProcessActionCommand {
            id: String::from("test-action"),
            pid,
            started,
            action,
            scope,
            priority,
            expires_at: None,
        }
    }

    #[test]
    fn reused_pid_and_policy_refusals_block_every_process_action() {
        let executable = if cfg!(target_os = "macos") {
            "/bin/sleep"
        } else {
            "/usr/bin/sleep"
        };
        let Ok(mut child) = std::process::Command::new(executable).arg("30").spawn() else {
            return;
        };
        let manager = Tasks::new();
        let started = platform::identity(child.id()).unwrap();
        let wrong = started.saturating_add(1).to_string();
        let (_dir, reachability, policy) = authority_for(Flags::default(), None);
        let auth = Authority {
            policy: &policy,
            reachability: &reachability,
            freshness: Freshness {
                state_age: Duration::ZERO,
                max_state_age: Duration::from_secs(5),
            },
        };

        for (action, priority) in [
            (ProcessActionKind::Quit, None),
            (ProcessActionKind::ForceQuit, None),
            (ProcessActionKind::Suspend, None),
            (ProcessActionKind::Resume, None),
            (ProcessActionKind::SetPriority, Some(ProcessPriority::Low)),
        ] {
            let res = manager.process_action(
                action_cmd(
                    child.id(),
                    wrong.clone(),
                    action,
                    ProcessActionScope::Process,
                    priority,
                ),
                &auth,
            );
            assert_eq!(res.status, "unavailable", "action={action:?}");
        }

        // Read-only mode refuses every action.
        let (_ro_dir, ro_reach, ro_policy) = authority_for(
            Flags {
                read_only: true,
                ..Flags::default()
            },
            None,
        );
        let ro_auth = Authority {
            policy: &ro_policy,
            reachability: &ro_reach,
            freshness: Freshness {
                state_age: Duration::ZERO,
                max_state_age: Duration::from_secs(5),
            },
        };
        for (action, priority) in [
            (ProcessActionKind::Quit, None),
            (ProcessActionKind::ForceQuit, None),
            (ProcessActionKind::Suspend, None),
            (ProcessActionKind::Resume, None),
            (ProcessActionKind::SetPriority, Some(ProcessPriority::Low)),
        ] {
            let res = manager.process_action(
                action_cmd(
                    child.id(),
                    started.to_string(),
                    action,
                    ProcessActionScope::Process,
                    priority,
                ),
                &ro_auth,
            );
            assert_eq!(res.status, "denied", "read-only action={action:?}");
        }

        // Revoked allow_process_kill refuses every action.
        let (_rk_dir, rk_reach, rk_policy) =
            authority_for(Flags::default(), Some("allow_process_kill = false\n"));
        let rk_auth = Authority {
            policy: &rk_policy,
            reachability: &rk_reach,
            freshness: Freshness {
                state_age: Duration::ZERO,
                max_state_age: Duration::from_secs(5),
            },
        };
        for (action, priority) in [
            (ProcessActionKind::Quit, None),
            (ProcessActionKind::ForceQuit, None),
            (ProcessActionKind::Suspend, None),
            (ProcessActionKind::Resume, None),
            (ProcessActionKind::SetPriority, Some(ProcessPriority::Low)),
        ] {
            let res = manager.process_action(
                action_cmd(
                    child.id(),
                    started.to_string(),
                    action,
                    ProcessActionScope::Process,
                    priority,
                ),
                &rk_auth,
            );
            assert_eq!(res.status, "denied", "revoked action={action:?}");
        }

        // Suspend is refused for our own process and protected executables.
        let own_pid = process::id();
        let own_started = platform::identity(own_pid).unwrap().to_string();
        assert_eq!(
            manager
                .process_action(
                    action_cmd(
                        own_pid,
                        own_started,
                        ProcessActionKind::Suspend,
                        ProcessActionScope::Process,
                        None,
                    ),
                    &auth,
                )
                .status,
            "denied"
        );
        assert!(is_desktop_app_executable(Path::new(
            "/Applications/NodeStats.app/Contents/MacOS/NodeStats"
        )));
        assert!(is_desktop_app_executable(Path::new(
            "/usr/local/bin/nodestats"
        )));
        assert!(!is_desktop_app_executable(Path::new("/bin/sleep")));

        // Verify process_path resolves verified live path and rejects wrong identity.
        let valid_path = manager.process_path(TaskCommand {
            id: String::from("p1"),
            pid: child.id(),
            started: started.to_string(),
            expires_at: None,
        });
        assert_eq!(valid_path.status, "ok");
        assert!(valid_path.path.is_some());
        let bad_path = manager.process_path(TaskCommand {
            id: String::from("p2"),
            pid: child.id(),
            started: wrong,
            expires_at: None,
        });
        assert_eq!(bad_path.status, "unavailable");
        assert!(bad_path.path.is_none());

        assert!(child.try_wait().unwrap().is_none());
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn tree_force_quit_stops_parent_child_and_grandchild_and_touches_nothing_else() {
        let manager = Tasks::new();
        if !manager.can_signal {
            return;
        }
        let sleep_bin = if cfg!(target_os = "macos") {
            "/bin/sleep"
        } else {
            "/usr/bin/sleep"
        };
        let Ok(mut bystander) = std::process::Command::new(sleep_bin).arg("30").spawn() else {
            return;
        };
        let tmp = tempfile::tempdir().unwrap();
        let pid_file = tmp.path().join("pids.txt");
        let script = format!(
            "sh -c '{sleep_bin} 30 & g=$!; echo \"$!\" >> \"{path}\"; wait' & c=$!; echo \"$c\" >> \"{path}\"; wait",
            path = pid_file.display()
        );
        let Ok(mut parent) = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(&script)
            .spawn()
        else {
            let _ = bystander.kill();
            let _ = bystander.wait();
            return;
        };

        let mut descendant_pids: Vec<u32> = Vec::new();
        for _ in 0..40 {
            if let Ok(content) = std::fs::read_to_string(&pid_file) {
                descendant_pids = content
                    .lines()
                    .filter_map(|line| line.trim().parse::<u32>().ok())
                    .collect();
                if descendant_pids.len() >= 2 {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(
            descendant_pids.len() >= 2,
            "expected child and grandchild PIDs, got {descendant_pids:?}"
        );

        let parent_started = platform::identity(parent.id()).unwrap().to_string();
        let (_dir, reachability, policy) = authority_for(Flags::default(), None);
        let auth = Authority {
            policy: &policy,
            reachability: &reachability,
            freshness: Freshness {
                state_age: Duration::ZERO,
                max_state_age: Duration::from_secs(5),
            },
        };
        let res = manager.process_action(
            action_cmd(
                parent.id(),
                parent_started,
                ProcessActionKind::ForceQuit,
                ProcessActionScope::Tree,
                None,
            ),
            &auth,
        );
        let _ = parent.wait();
        assert_eq!(res.status, "done", "{res:?}");
        let counts = res.counts.expect("tree action reports counts");
        assert!(
            counts.done >= 3,
            "expected parent + child + grandchild, got {counts:?}"
        );

        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let any_alive = descendant_pids
                .iter()
                .any(|&pid| platform::identity(pid).is_some());
            if !any_alive || Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        for pid in descendant_pids {
            assert!(
                platform::identity(pid).is_none(),
                "descendant PID {pid} should have exited"
            );
        }
        // Bystander was not part of the tree and must stay alive.
        assert!(bystander.try_wait().unwrap().is_none());
        let _ = bystander.kill();
        let _ = bystander.wait();
    }

    #[test]
    fn quit_suspend_resume_and_priority_work_on_real_child() {
        let manager = Tasks::new();
        if !manager.can_signal {
            return;
        }
        let sleep_bin = if cfg!(target_os = "macos") {
            "/bin/sleep"
        } else {
            "/usr/bin/sleep"
        };
        let Ok(mut child) = std::process::Command::new(sleep_bin).arg("30").spawn() else {
            return;
        };
        let started = platform::identity(child.id()).unwrap().to_string();
        let (_dir, reachability, policy) = authority_for(Flags::default(), None);
        let auth = Authority {
            policy: &policy,
            reachability: &reachability,
            freshness: Freshness {
                state_age: Duration::ZERO,
                max_state_age: Duration::from_secs(5),
            },
        };

        assert_eq!(
            manager
                .process_action(
                    action_cmd(
                        child.id(),
                        started.clone(),
                        ProcessActionKind::Suspend,
                        ProcessActionScope::Process,
                        None,
                    ),
                    &auth,
                )
                .status,
            "done"
        );
        assert_eq!(
            manager
                .process_action(
                    action_cmd(
                        child.id(),
                        started.clone(),
                        ProcessActionKind::Resume,
                        ProcessActionScope::Process,
                        None,
                    ),
                    &auth,
                )
                .status,
            "done"
        );

        let lower = manager.process_action(
            action_cmd(
                child.id(),
                started.clone(),
                ProcessActionKind::SetPriority,
                ProcessActionScope::Process,
                Some(ProcessPriority::Low),
            ),
            &auth,
        );
        assert_eq!(lower.status, "done", "{lower:?}");

        let raise = manager.process_action(
            action_cmd(
                child.id(),
                started.clone(),
                ProcessActionKind::SetPriority,
                ProcessActionScope::Process,
                Some(ProcessPriority::Normal),
            ),
            &auth,
        );
        assert_eq!(
            raise.status, "denied",
            "non-root raise should be denied: {raise:?}"
        );
        assert!(
            raise
                .reason
                .as_deref()
                .is_some_and(|r| r.to_ascii_lowercase().contains("raise")),
            "{raise:?}"
        );

        let quit = manager.process_action(
            action_cmd(
                child.id(),
                started,
                ProcessActionKind::Quit,
                ProcessActionScope::Process,
                None,
            ),
            &auth,
        );
        let _ = child.wait();
        assert_eq!(quit.status, "exited", "{quit:?}");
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
            .processes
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
