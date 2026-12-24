//! macOS process detail inspection (`proc_pidinfo`, `PROC_PIDLISTFDS`, sockets, `launchctl list`).

#[cfg(target_os = "macos")]
use super::{
    AddressFamily, DetailField, DetailMode, DetailReason, MAX_OPEN_FILE_PATHS, MAX_PATH_CHARS,
    MAX_PORT_ENTRIES, MAX_TEXT_CHARS, OpenFiles, PortEntry, PortProtocol, PortsInfo,
    ProcessDetails, now_rfc3339, read_redacted_command,
};
use super::{ServiceInfo, ServiceManager};
#[cfg(target_os = "macos")]
use crate::{platform::probe_detailed, tasks::sanitize_text};
#[cfg(target_os = "macos")]
use std::{
    io,
    mem::{MaybeUninit, size_of},
    net::{Ipv4Addr, Ipv6Addr},
    time::Duration,
};

#[cfg(target_os = "macos")]
const MAX_FDS: usize = 65_536;
#[cfg(target_os = "macos")]
const LAUNCHCTL_PATH: &str = "/bin/launchctl";
#[cfg(target_os = "macos")]
const LAUNCHCTL_TIMEOUT: Duration = Duration::from_secs(2);
#[cfg(target_os = "macos")]
const PROC_PIDFDVNODEPATHINFO: i32 = 2;
#[cfg(target_os = "macos")]
const PROC_PIDFDSOCKETINFO: i32 = 3;
#[cfg(target_os = "macos")]
const VNODE_FDINFOWITHPATH_SIZE: usize = 1200;
#[cfg(target_os = "macos")]
const VNODE_PATH_OFFSET: usize = 24 + 152;
#[cfg(target_os = "macos")]
const SOCKET_FDINFO_SIZE: usize = 792;
#[cfg(target_os = "macos")]
const PSI_OFFSET: usize = 24;
#[cfg(target_os = "macos")]
const SOI_FAMILY_OFFSET: usize = PSI_OFFSET + 160;
#[cfg(target_os = "macos")]
const SOI_KIND_OFFSET: usize = PSI_OFFSET + 232;
#[cfg(target_os = "macos")]
const SOI_PROTO_OFFSET: usize = PSI_OFFSET + 240;
#[cfg(target_os = "macos")]
const INSI_FPORT_OFFSET: usize = SOI_PROTO_OFFSET;
#[cfg(target_os = "macos")]
const INSI_LPORT_OFFSET: usize = SOI_PROTO_OFFSET + 4;
#[cfg(target_os = "macos")]
const INSI_FADDR_OFFSET: usize = SOI_PROTO_OFFSET + 32;
#[cfg(target_os = "macos")]
const INSI_LADDR_OFFSET: usize = SOI_PROTO_OFFSET + 48;
#[cfg(target_os = "macos")]
const TCPSI_STATE_OFFSET: usize = SOI_PROTO_OFFSET + 80;
#[cfg(target_os = "macos")]
const IN4IN6_ADDR4_OFFSET: usize = 12;
#[cfg(target_os = "macos")]
const SOCKINFO_IN: i32 = 1;
#[cfg(target_os = "macos")]
const SOCKINFO_TCP: i32 = 2;
#[cfg(target_os = "macos")]
const TSI_S_CLOSED: i32 = 0;
#[cfg(target_os = "macos")]
const TSI_S_LISTEN: i32 = 1;
#[cfg(target_os = "macos")]
const TSI_S_SYN_SENT: i32 = 2;
#[cfg(target_os = "macos")]
const TSI_S_SYN_RECEIVED: i32 = 3;
#[cfg(target_os = "macos")]
const TSI_S_ESTABLISHED: i32 = 4;
#[cfg(target_os = "macos")]
const TSI_S_CLOSE_WAIT: i32 = 5;
#[cfg(target_os = "macos")]
const TSI_S_FIN_WAIT_1: i32 = 6;
#[cfg(target_os = "macos")]
const TSI_S_CLOSING: i32 = 7;
#[cfg(target_os = "macos")]
const TSI_S_LAST_ACK: i32 = 8;
#[cfg(target_os = "macos")]
const TSI_S_FIN_WAIT_2: i32 = 9;
#[cfg(target_os = "macos")]
const TSI_S_TIME_WAIT: i32 = 10;

/// Parses `launchctl list` tab-separated output (`PID\tStatus\tLabel`) and returns the job label
/// owning `target_pid`, if any.
pub(super) fn parse_launchctl_service(text: &str, target_pid: u32) -> Option<ServiceInfo> {
    if target_pid == 0 {
        return None;
    }
    text.lines().find_map(|line| {
        let mut columns = line.split('\t');
        let pid_text = columns.next()?.trim();
        let _status = columns.next()?;
        let label = columns.next()?.trim();
        if columns.next().is_some() || label.is_empty() {
            return None;
        }
        let pid = pid_text.parse::<u32>().ok()?;
        (pid == target_pid).then(|| ServiceInfo {
            manager: ServiceManager::Launchd,
            name: label.to_owned(),
        })
    })
}

#[cfg(target_os = "macos")]
fn errno_reason() -> DetailReason {
    match io::Error::last_os_error().raw_os_error() {
        Some(libc::ESRCH) => DetailReason::Gone,
        Some(libc::EPERM | libc::EACCES) => DetailReason::Permission,
        _ => DetailReason::Permission,
    }
}

#[cfg(target_os = "macos")]
fn read_threads(pid: u32) -> DetailField<u64> {
    let mut info = MaybeUninit::<libc::proc_taskinfo>::uninit();
    let size = size_of::<libc::proc_taskinfo>() as i32;
    let written = unsafe {
        libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDTASKINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if written != size {
        return DetailField::err(errno_reason());
    }
    let info = unsafe { info.assume_init() };
    DetailField::ok(info.pti_threadnum.max(0) as u64)
}

#[cfg(target_os = "macos")]
fn list_fds(pid: u32) -> Result<Vec<libc::proc_fdinfo>, DetailReason> {
    let entry_size = size_of::<libc::proc_fdinfo>();
    let needed = unsafe {
        libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDLISTFDS,
            0,
            std::ptr::null_mut(),
            0,
        )
    };
    if needed <= 0 {
        return Err(errno_reason());
    }
    let estimated = (needed as usize / entry_size)
        .saturating_add(16)
        .min(MAX_FDS);
    let mut fds = vec![
        libc::proc_fdinfo {
            proc_fd: 0,
            proc_fdtype: 0,
        };
        estimated
    ];
    let bytes = (fds.len() * entry_size) as i32;
    let written = unsafe {
        libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDLISTFDS,
            0,
            fds.as_mut_ptr().cast(),
            bytes,
        )
    };
    if written <= 0 {
        return Err(errno_reason());
    }
    let count = (written as usize / entry_size).min(fds.len());
    fds.truncate(count);
    Ok(fds)
}

#[cfg(target_os = "macos")]
fn read_open_files_and_ports(
    pid: u32,
    include_paths: bool,
    include_ports: bool,
) -> (DetailField<OpenFiles>, DetailField<PortsInfo>) {
    let fds = match list_fds(pid) {
        Ok(fds) => fds,
        Err(reason) => {
            let ports = if include_ports {
                DetailField::err(reason)
            } else {
                DetailField::err(DetailReason::Permission)
            };
            return (DetailField::err(reason), ports);
        }
    };

    let count = fds.len() as u64;
    let open_files = if include_paths {
        let mut paths = Vec::new();
        let mut paths_truncated = false;
        for fd in &fds {
            if fd.proc_fdtype != libc::PROX_FDTYPE_VNODE as u32 {
                continue;
            }
            if paths.len() >= MAX_OPEN_FILE_PATHS {
                paths_truncated = true;
                break;
            }
            if let Some(path) = read_vnode_path(pid, fd.proc_fd) {
                paths.push(path);
            }
        }
        DetailField::ok(OpenFiles {
            count,
            paths: Some(paths),
            paths_truncated: Some(paths_truncated),
            paths_supported: Some(true),
        })
    } else {
        DetailField::ok(OpenFiles {
            count,
            paths: None,
            paths_truncated: None,
            paths_supported: None,
        })
    };

    let ports = if include_ports {
        DetailField::ok(read_ports_from_fds(pid, &fds))
    } else {
        DetailField::err(DetailReason::Permission)
    };

    (open_files, ports)
}

#[cfg(target_os = "macos")]
fn read_vnode_path(pid: u32, fd: i32) -> Option<String> {
    let mut buf = [0u8; VNODE_FDINFOWITHPATH_SIZE];
    let written = unsafe {
        libc::proc_pidfdinfo(
            pid as i32,
            fd,
            PROC_PIDFDVNODEPATHINFO,
            buf.as_mut_ptr().cast(),
            VNODE_FDINFOWITHPATH_SIZE as i32,
        )
    };
    if written != VNODE_FDINFOWITHPATH_SIZE as i32 {
        return None;
    }
    let tail = &buf[VNODE_PATH_OFFSET..];
    let end = tail.iter().position(|&b| b == 0).unwrap_or(tail.len());
    let text = String::from_utf8_lossy(&tail[..end]);
    sanitize_text(&text, MAX_PATH_CHARS)
}

#[cfg(target_os = "macos")]
fn read_i32_ne(buf: &[u8], offset: usize) -> Option<i32> {
    Some(i32::from_ne_bytes(
        buf.get(offset..offset + 4)?.try_into().ok()?,
    ))
}

#[cfg(target_os = "macos")]
fn tcp_state_name(state: i32) -> Option<String> {
    let label = match state {
        TSI_S_CLOSED => "CLOSED",
        TSI_S_LISTEN => "LISTEN",
        TSI_S_SYN_SENT => "SYN_SENT",
        TSI_S_SYN_RECEIVED => "SYN_RECV",
        TSI_S_ESTABLISHED => "ESTABLISHED",
        TSI_S_CLOSE_WAIT => "CLOSE_WAIT",
        TSI_S_FIN_WAIT_1 => "FIN_WAIT_1",
        TSI_S_CLOSING => "CLOSING",
        TSI_S_LAST_ACK => "LAST_ACK",
        TSI_S_FIN_WAIT_2 => "FIN_WAIT_2",
        TSI_S_TIME_WAIT => "TIME_WAIT",
        _ => return None,
    };
    Some(label.to_owned())
}

#[cfg(target_os = "macos")]
fn format_in_addr(family: i32, buf: &[u8], offset: usize) -> Option<(AddressFamily, String)> {
    if family == libc::AF_INET {
        let start = offset + IN4IN6_ADDR4_OFFSET;
        let bytes: [u8; 4] = buf.get(start..start + 4)?.try_into().ok()?;
        Some((AddressFamily::Ipv4, Ipv4Addr::from(bytes).to_string()))
    } else if family == libc::AF_INET6 {
        let bytes: [u8; 16] = buf.get(offset..offset + 16)?.try_into().ok()?;
        Some((AddressFamily::Ipv6, Ipv6Addr::from(bytes).to_string()))
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
fn read_ports_from_fds(pid: u32, fds: &[libc::proc_fdinfo]) -> PortsInfo {
    let mut connection_count: u64 = 0;
    let mut ports = Vec::new();
    let mut truncated = false;

    for fd in fds {
        if fd.proc_fdtype != libc::PROX_FDTYPE_SOCKET as u32 {
            continue;
        }
        let mut buf = [0u8; SOCKET_FDINFO_SIZE];
        let written = unsafe {
            libc::proc_pidfdinfo(
                pid as i32,
                fd.proc_fd,
                PROC_PIDFDSOCKETINFO,
                buf.as_mut_ptr().cast(),
                SOCKET_FDINFO_SIZE as i32,
            )
        };
        if written != SOCKET_FDINFO_SIZE as i32 {
            continue;
        }
        let (Some(soi_family), Some(soi_kind)) = (
            read_i32_ne(&buf, SOI_FAMILY_OFFSET),
            read_i32_ne(&buf, SOI_KIND_OFFSET),
        ) else {
            continue;
        };
        if soi_family != libc::AF_INET && soi_family != libc::AF_INET6 {
            continue;
        }
        let (protocol, state) = match soi_kind {
            SOCKINFO_TCP => (
                PortProtocol::Tcp,
                read_i32_ne(&buf, TCPSI_STATE_OFFSET).and_then(tcp_state_name),
            ),
            SOCKINFO_IN => (PortProtocol::Udp, None),
            _ => continue,
        };
        let Some((family, local_address)) = format_in_addr(soi_family, &buf, INSI_LADDR_OFFSET)
        else {
            continue;
        };
        let local_port = u16::from_be(read_i32_ne(&buf, INSI_LPORT_OFFSET).unwrap_or(0) as u16);
        let remote_port = u16::from_be(read_i32_ne(&buf, INSI_FPORT_OFFSET).unwrap_or(0) as u16);
        let remote_address = (remote_port != 0)
            .then(|| format_in_addr(soi_family, &buf, INSI_FADDR_OFFSET).map(|(_, addr)| addr))
            .flatten();
        let entry = PortEntry {
            protocol,
            family,
            local_address,
            local_port,
            remote_address,
            remote_port: (remote_port != 0).then_some(remote_port),
            state,
        };
        connection_count = connection_count.saturating_add(1);
        if ports.len() < MAX_PORT_ENTRIES {
            ports.push(entry);
        } else {
            truncated = true;
        }
    }

    PortsInfo {
        connection_count,
        ports,
        truncated: truncated.then_some(true),
    }
}

#[cfg(target_os = "macos")]
fn read_service(pid: u32) -> DetailField<Option<ServiceInfo>> {
    match probe_detailed(
        LAUNCHCTL_PATH,
        &["list"],
        LAUNCHCTL_TIMEOUT,
        false,
        |status| status == 0,
    ) {
        Ok(probed) => {
            let text = String::from_utf8_lossy(&probed.output);
            DetailField::ok(parse_launchctl_service(&text, pid))
        }
        Err(_) => DetailField::err(DetailReason::Permission),
    }
}

#[cfg(target_os = "macos")]
fn read_exe(pid: u32) -> DetailField<String> {
    let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let len = unsafe { libc::proc_pidpath(pid as i32, buf.as_mut_ptr().cast(), buf.len() as u32) };
    if len <= 0 {
        return DetailField::err(errno_reason());
    }
    let slice = &buf[..len as usize];
    let text = String::from_utf8_lossy(slice);
    match sanitize_text(&text, MAX_TEXT_CHARS) {
        Some(path) => DetailField::ok(path),
        None => DetailField::err(DetailReason::Permission),
    }
}

#[cfg(target_os = "macos")]
fn read_priority(pid: u32) -> DetailField<i32> {
    unsafe { *libc::__error() = 0 };
    let prio = unsafe { libc::getpriority(libc::PRIO_PROCESS, pid as libc::id_t) };
    let err = unsafe { *libc::__error() };
    if prio == -1 && err != 0 {
        return DetailField::err(match err {
            libc::ESRCH => DetailReason::Gone,
            _ => DetailReason::Permission,
        });
    }
    DetailField::ok(prio)
}

#[cfg(target_os = "macos")]
pub(super) fn inspect(pid: u32, expected_started: u64, mode: DetailMode) -> ProcessDetails {
    let threads = read_threads(pid);
    let (open_files, ports) =
        read_open_files_and_ports(pid, mode.include_paths(), mode.include_ports());
    let container = DetailField::err(DetailReason::Unsupported);
    let service = read_service(pid);
    let exe = read_exe(pid);
    let command = read_redacted_command(pid);
    let priority = read_priority(pid);

    ProcessDetails {
        pid,
        started: expected_started.to_string(),
        collected_at: now_rfc3339(),
        threads,
        open_files,
        ports,
        container,
        service,
        exe,
        command,
        priority,
    }
}
