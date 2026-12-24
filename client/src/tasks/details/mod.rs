//! On-demand per-process detail inspection.
//!
//! Every field returns either `{ "ok": true, "value": ... }` or `{ "ok": false, "reason": ... }`
//! where `reason` is `"permission"`, `"unsupported"`, or `"gone"`. An empty value is never used to
//! mask a permission failure or unsupported platform.
//!
//! Privacy invariants (Decision D7):
//! - Command lines always pass through [`crate::tasks::redact_command`].
//! - Environment variables are never read.
//! - Open file paths are collected and returned only for [`DetailMode::Local`].
//! - Remote ports are returned only when `networkInventory` is allowed (`include_ports: true`).

use super::{platform, redact_command, sanitize_text};
use serde::{Serialize, Serializer};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

#[cfg(any(target_os = "linux", test))]
mod linux;
#[cfg(any(target_os = "macos", test))]
mod macos;
#[cfg(any(target_os = "windows", test))]
mod windows;

#[cfg(test)]
mod tests;

/// Maximum open file paths returned locally.
#[allow(dead_code)]
pub(crate) const MAX_OPEN_FILE_PATHS: usize = 50;
/// Maximum port/connection entries returned in one details response.
pub(crate) const MAX_PORT_ENTRIES: usize = 200;
/// Maximum length of a sanitized executable path or command line.
pub(crate) const MAX_TEXT_CHARS: usize = 1024;
/// Maximum length of a sanitized open file path.
#[allow(dead_code)]
pub(crate) const MAX_PATH_CHARS: usize = 512;

/// Controls which privacy-sensitive fields are included in an inspection result.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DetailMode {
    /// Local desktop collector: includes open file paths (up to 50) and ports.
    Local,
    /// Remote control channel: open file count only (never paths); ports gated by `networkInventory`.
    Remote { include_ports: bool },
}

impl DetailMode {
    pub(crate) const fn include_paths(self) -> bool {
        matches!(self, Self::Local)
    }

    pub(crate) const fn include_ports(self) -> bool {
        match self {
            Self::Local => true,
            Self::Remote { include_ports } => include_ports,
        }
    }
}

/// Reason a detail field could not be read.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum DetailReason {
    Permission,
    Unsupported,
    Gone,
}

/// Tagged value-or-reason wrapper matching `processDetailField` in `shared/src/monitor-tasks.ts`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum DetailField<T> {
    Ok(T),
    Err(DetailReason),
}

impl<T> DetailField<T> {
    pub(crate) const fn ok(value: T) -> Self {
        Self::Ok(value)
    }

    pub(crate) const fn err(reason: DetailReason) -> Self {
        Self::Err(reason)
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(crate) fn value(&self) -> Option<&T> {
        match self {
            Self::Ok(value) => Some(value),
            Self::Err(_) => None,
        }
    }

    #[cfg(test)]
    pub(crate) fn reason(&self) -> Option<DetailReason> {
        match self {
            Self::Ok(_) => None,
            Self::Err(reason) => Some(*reason),
        }
    }
}

impl<T: Serialize> Serialize for DetailField<T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct OkEnvelope<'a, U> {
            ok: bool,
            value: &'a U,
        }
        #[derive(Serialize)]
        struct ErrEnvelope {
            ok: bool,
            reason: DetailReason,
        }
        match self {
            Self::Ok(value) => OkEnvelope { ok: true, value }.serialize(serializer),
            Self::Err(reason) => ErrEnvelope {
                ok: false,
                reason: *reason,
            }
            .serialize(serializer),
        }
    }
}

/// Open file descriptors / handles summary.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenFiles {
    pub(crate) count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) paths: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) paths_truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) paths_supported: Option<bool>,
}

/// Socket transport protocol.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PortProtocol {
    Tcp,
    Udp,
}

/// Socket address family.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AddressFamily {
    Ipv4,
    Ipv6,
}

/// One listening or connected socket belonging to a process.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PortEntry {
    pub(crate) protocol: PortProtocol,
    pub(crate) family: AddressFamily,
    pub(crate) local_address: String,
    pub(crate) local_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) remote_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) remote_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) state: Option<String>,
}

/// Socket summary for a process.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PortsInfo {
    pub(crate) connection_count: u64,
    pub(crate) ports: Vec<PortEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) truncated: Option<bool>,
}

/// Container runtime identifier matching `ProcessContainerSchema`.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ContainerRuntime {
    Docker,
    Containerd,
    Crio,
    Podman,
    Unknown,
}

/// Container attribution for a process.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContainerInfo {
    pub(crate) id: String,
    pub(crate) runtime: ContainerRuntime,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) target: Option<String>,
}

/// Host service manager identifier matching `ProcessServiceSchema`.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ServiceManager {
    Launchd,
    Systemd,
    WindowsServices,
}

/// Service attribution for a process.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServiceInfo {
    pub(crate) manager: ServiceManager,
    pub(crate) name: String,
}

/// Full on-demand details payload matching `ProcessDetailsSchema`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProcessDetails {
    pub(crate) pid: u32,
    pub(crate) started: String,
    pub(crate) collected_at: String,
    pub(crate) threads: DetailField<u64>,
    pub(crate) open_files: DetailField<OpenFiles>,
    pub(crate) ports: DetailField<PortsInfo>,
    pub(crate) container: DetailField<Option<ContainerInfo>>,
    pub(crate) service: DetailField<Option<ServiceInfo>>,
    pub(crate) exe: DetailField<String>,
    pub(crate) command: DetailField<String>,
    pub(crate) priority: DetailField<i32>,
}

impl ProcessDetails {
    /// Returns a payload marking every field as `gone` (process exited or identity changed).
    pub(crate) fn gone(pid: u32, expected_started: u64) -> Self {
        Self {
            pid,
            started: expected_started.to_string(),
            collected_at: now_rfc3339(),
            threads: DetailField::err(DetailReason::Gone),
            open_files: DetailField::err(DetailReason::Gone),
            ports: DetailField::err(DetailReason::Gone),
            container: DetailField::err(DetailReason::Gone),
            service: DetailField::err(DetailReason::Gone),
            exe: DetailField::err(DetailReason::Gone),
            command: DetailField::err(DetailReason::Gone),
            priority: DetailField::err(DetailReason::Gone),
        }
    }

    /// Strips any path fields when serializing for a remote caller (defense in depth).
    pub(crate) fn apply_mode(&mut self, mode: DetailMode) {
        if !mode.include_paths()
            && let DetailField::Ok(files) = &mut self.open_files
        {
            files.paths = None;
            files.paths_truncated = None;
            files.paths_supported = None;
        }
        if !mode.include_ports() {
            self.ports = DetailField::err(DetailReason::Permission);
        }
    }
}

fn now_rfc3339() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .unwrap_or_else(|_| String::from("1970-01-01T00:00:00Z"))
}

/// Reads the command line of a single process via `sysinfo` and redacts sensitive values.
/// Never reads environment variables.
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(super) fn read_redacted_command(pid: u32) -> DetailField<String> {
    let target_pid = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[target_pid]),
        false,
        ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always),
    );
    let Some(process) = system.process(target_pid) else {
        return DetailField::err(DetailReason::Gone);
    };
    match redact_command(process.cmd()) {
        Some(command) => match sanitize_text(&command, MAX_TEXT_CHARS) {
            Some(clean) => DetailField::ok(clean),
            None => DetailField::err(DetailReason::Permission),
        },
        None => DetailField::err(DetailReason::Permission),
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
#[allow(dead_code)]
pub(super) fn read_redacted_command(_pid: u32) -> DetailField<String> {
    DetailField::err(DetailReason::Unsupported)
}

/// Inspects a live process after verifying `(pid, expected_started)` both before and after.
pub(crate) fn inspect(pid: u32, expected_started: u64, mode: DetailMode) -> ProcessDetails {
    if !(1..=i32::MAX as u32).contains(&pid) || platform::identity(pid) != Some(expected_started) {
        return ProcessDetails::gone(pid, expected_started);
    }

    let mut details = inspect_platform(pid, expected_started, mode);
    details.apply_mode(mode);

    if platform::identity(pid) != Some(expected_started) {
        return ProcessDetails::gone(pid, expected_started);
    }
    details
}

#[cfg(target_os = "macos")]
fn inspect_platform(pid: u32, expected_started: u64, mode: DetailMode) -> ProcessDetails {
    macos::inspect(pid, expected_started, mode)
}

#[cfg(target_os = "linux")]
fn inspect_platform(pid: u32, expected_started: u64, mode: DetailMode) -> ProcessDetails {
    linux::inspect(pid, expected_started, mode)
}

#[cfg(target_os = "windows")]
fn inspect_platform(pid: u32, expected_started: u64, mode: DetailMode) -> ProcessDetails {
    windows::inspect(pid, expected_started, mode)
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn inspect_platform(pid: u32, expected_started: u64, _mode: DetailMode) -> ProcessDetails {
    ProcessDetails {
        pid,
        started: expected_started.to_string(),
        collected_at: now_rfc3339(),
        threads: DetailField::err(DetailReason::Unsupported),
        open_files: DetailField::err(DetailReason::Unsupported),
        ports: DetailField::err(DetailReason::Unsupported),
        container: DetailField::err(DetailReason::Unsupported),
        service: DetailField::err(DetailReason::Unsupported),
        exe: DetailField::err(DetailReason::Unsupported),
        command: DetailField::err(DetailReason::Unsupported),
        priority: DetailField::err(DetailReason::Unsupported),
    }
}

/// Ensures text sanitizing and redaction stay available to all submodules without unused warnings.
#[allow(dead_code)]
pub(super) fn sanitize_command_line(args: &[std::ffi::OsString]) -> Option<String> {
    redact_command(args).and_then(|value| sanitize_text(&value, MAX_TEXT_CHARS))
}

#[allow(dead_code)]
pub(super) fn _keep_imports_used() {
    let _ = (
        std::mem::size_of::<Pid>(),
        std::mem::size_of::<System>(),
        std::mem::size_of::<ProcessRefreshKind>(),
        std::mem::size_of::<ProcessesToUpdate<'_>>(),
        std::mem::size_of::<UpdateKind>(),
    );
}
