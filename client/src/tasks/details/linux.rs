//! Linux process detail inspection (`/proc/<pid>/*` and `/proc/net/*`).

use super::{
    AddressFamily, ContainerInfo, ContainerRuntime, MAX_PORT_ENTRIES, PortEntry, PortProtocol,
    PortsInfo, ServiceInfo, ServiceManager,
};
#[cfg(target_os = "linux")]
use super::{
    DetailMode, DetailReason, MAX_OPEN_FILE_PATHS, MAX_PATH_CHARS, MAX_TEXT_CHARS, OpenFiles,
    ProcessDetails, now_rfc3339,
};
use crate::host::memory_breakdown::drilldown;
#[cfg(target_os = "linux")]
use crate::tasks::{redact_command, sanitize_text};
use std::{
    collections::HashSet,
    net::{Ipv4Addr, Ipv6Addr},
};
#[cfg(target_os = "linux")]
use std::{ffi::OsString, fs, io, os::unix::ffi::OsStringExt};

/// Extracts the thread count (`Threads:`) from `/proc/<pid>/status`.
pub(super) fn parse_threads(status_text: &str) -> Option<u64> {
    status_text.lines().find_map(|line| {
        let value = line.strip_prefix("Threads:")?;
        value.trim().parse::<u64>().ok()
    })
}

/// Extracts the process nice value (field 19, index 16 after the final `)`) from `/proc/<pid>/stat`.
pub(super) fn parse_priority(stat_text: &str) -> Option<i32> {
    stat_text
        .rsplit_once(')')?
        .1
        .split_ascii_whitespace()
        .nth(16)?
        .parse::<i32>()
        .ok()
}

/// Resolves the container attribution from `/proc/<pid>/cgroup`, reusing `drilldown::container_group`.
pub(super) fn parse_container_from_cgroup(cgroup_text: &str) -> Option<ContainerInfo> {
    let group = drilldown::container_group(cgroup_text)?;
    let (runtime, target) = match group.runtime {
        drilldown::Runtime::Docker => {
            let short = &group.id[..group.id.len().min(12)];
            (
                ContainerRuntime::Docker,
                Some(format!("workload.docker.{short}")),
            )
        }
        drilldown::Runtime::Containerd => (ContainerRuntime::Containerd, None),
        drilldown::Runtime::Crio => (ContainerRuntime::Crio, None),
        drilldown::Runtime::Podman => (ContainerRuntime::Podman, None),
        drilldown::Runtime::Unknown => (ContainerRuntime::Unknown, None),
    };
    Some(ContainerInfo {
        id: group.id,
        runtime,
        target,
    })
}

/// Extracts the systemd `.service` unit name from `/proc/<pid>/cgroup`.
pub(super) fn parse_service_from_cgroup(cgroup_text: &str) -> Option<ServiceInfo> {
    cgroup_text.lines().find_map(|line| {
        let mut fields = line.splitn(3, ':');
        let (_hierarchy, controllers, path) = (fields.next()?, fields.next()?, fields.next()?);
        if !controllers.is_empty() && !controllers.split(',').any(|c| c == "name=systemd") {
            return None;
        }
        path.split('/')
            .rev()
            .find(|segment| segment.ends_with(".service") && segment.len() > ".service".len())
            .map(|name| ServiceInfo {
                manager: ServiceManager::Systemd,
                name: name.to_owned(),
            })
    })
}

/// Extracts a socket inode number from a `/proc/<pid>/fd/*` symlink target like `socket:[12345]`.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub(super) fn parse_socket_inode(link_target: &str) -> Option<u64> {
    link_target
        .strip_prefix("socket:[")?
        .strip_suffix(']')?
        .parse::<u64>()
        .ok()
}

fn parse_proc_net_ipv4(hex: &str) -> Option<String> {
    let raw = u32::from_str_radix(hex, 16).ok()?;
    Some(Ipv4Addr::from(raw.to_le_bytes()).to_string())
}

fn parse_proc_net_ipv6(hex: &str) -> Option<String> {
    if hex.len() != 32 {
        return None;
    }
    let mut octets = [0u8; 16];
    for chunk in 0..4 {
        let word = u32::from_str_radix(&hex[chunk * 8..(chunk + 1) * 8], 16).ok()?;
        octets[chunk * 4..(chunk + 1) * 4].copy_from_slice(&word.to_le_bytes());
    }
    Some(Ipv6Addr::from(octets).to_string())
}

fn parse_addr_port(token: &str, family: AddressFamily) -> Option<(String, u16)> {
    let (addr_hex, port_hex) = token.split_once(':')?;
    let port = u16::from_str_radix(port_hex, 16).ok()?;
    let addr = match family {
        AddressFamily::Ipv4 => parse_proc_net_ipv4(addr_hex)?,
        AddressFamily::Ipv6 => parse_proc_net_ipv6(addr_hex)?,
    };
    Some((addr, port))
}

fn tcp_state_name(code: &str) -> Option<String> {
    let label = match code {
        "01" => "ESTABLISHED",
        "02" => "SYN_SENT",
        "03" => "SYN_RECV",
        "04" => "FIN_WAIT_1",
        "05" => "FIN_WAIT_2",
        "06" => "TIME_WAIT",
        "07" => "CLOSED",
        "08" => "CLOSE_WAIT",
        "09" => "LAST_ACK",
        "0A" | "0a" => "LISTEN",
        "0B" | "0b" => "CLOSING",
        _ => return None,
    };
    Some(label.to_owned())
}

/// Parses one row of `/proc/net/{tcp,tcp6,udp,udp6}` into `(inode, PortEntry)`.
pub(super) fn parse_proc_net_line(
    line: &str,
    protocol: PortProtocol,
    family: AddressFamily,
) -> Option<(u64, PortEntry)> {
    let fields: Vec<&str> = line.split_ascii_whitespace().collect();
    if fields.len() < 10 || fields[0] == "sl" {
        return None;
    }
    let (local_address, local_port) = parse_addr_port(fields[1], family)?;
    let (remote_address, remote_port) = parse_addr_port(fields[2], family)?;
    let state = match protocol {
        PortProtocol::Tcp => tcp_state_name(fields[3]),
        PortProtocol::Udp => None,
    };
    let inode = fields[9].parse::<u64>().ok()?;
    Some((
        inode,
        PortEntry {
            protocol,
            family,
            local_address,
            local_port,
            remote_address: (remote_port != 0).then_some(remote_address),
            remote_port: (remote_port != 0).then_some(remote_port),
            state,
        },
    ))
}

/// Matches a process's socket inodes against `/proc/net/{tcp,tcp6,udp,udp6}` contents.
pub(super) fn collect_ports_from_proc_net(
    socket_inodes: &HashSet<u64>,
    tcp: &str,
    tcp6: &str,
    udp: &str,
    udp6: &str,
) -> PortsInfo {
    let mut connection_count: u64 = 0;
    let mut ports = Vec::new();
    let mut truncated = false;

    for (text, protocol, family) in [
        (tcp, PortProtocol::Tcp, AddressFamily::Ipv4),
        (tcp6, PortProtocol::Tcp, AddressFamily::Ipv6),
        (udp, PortProtocol::Udp, AddressFamily::Ipv4),
        (udp6, PortProtocol::Udp, AddressFamily::Ipv6),
    ] {
        for line in text.lines() {
            let Some((inode, entry)) = parse_proc_net_line(line, protocol, family) else {
                continue;
            };
            if !socket_inodes.contains(&inode) {
                continue;
            }
            connection_count = connection_count.saturating_add(1);
            if ports.len() < MAX_PORT_ENTRIES {
                ports.push(entry);
            } else {
                truncated = true;
            }
        }
    }

    PortsInfo {
        connection_count,
        ports,
        truncated: truncated.then_some(true),
    }
}

#[cfg(target_os = "linux")]
fn io_reason(error: &io::Error) -> DetailReason {
    match error.kind() {
        io::ErrorKind::NotFound => DetailReason::Gone,
        io::ErrorKind::PermissionDenied => DetailReason::Permission,
        _ => DetailReason::Permission,
    }
}

#[cfg(target_os = "linux")]
fn read_open_files_and_ports(
    pid: u32,
    include_paths: bool,
    include_ports: bool,
) -> (super::DetailField<OpenFiles>, super::DetailField<PortsInfo>) {
    use super::DetailField;

    let dir = match fs::read_dir(format!("/proc/{pid}/fd")) {
        Ok(dir) => dir,
        Err(error) => {
            let reason = io_reason(&error);
            let ports = if include_ports {
                DetailField::err(reason)
            } else {
                DetailField::err(DetailReason::Permission)
            };
            return (DetailField::err(reason), ports);
        }
    };

    let mut count: u64 = 0;
    let mut paths = Vec::new();
    let mut paths_truncated = false;
    let mut socket_inodes = HashSet::new();

    for entry in dir.flatten() {
        count = count.saturating_add(1);
        let need_link = include_ports || (include_paths && paths.len() < MAX_OPEN_FILE_PATHS);
        if !need_link {
            if include_paths {
                paths_truncated = true;
            }
            continue;
        }
        let Ok(target) = fs::read_link(entry.path()) else {
            continue;
        };
        let target_text = target.to_string_lossy();
        if include_ports && let Some(inode) = parse_socket_inode(&target_text) {
            socket_inodes.insert(inode);
        }
        if include_paths {
            if paths.len() < MAX_OPEN_FILE_PATHS {
                if let Some(clean) = sanitize_text(&target_text, MAX_PATH_CHARS) {
                    paths.push(clean);
                }
            } else {
                paths_truncated = true;
            }
        }
    }

    let open_files = if include_paths {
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

    let ports = if !include_ports {
        DetailField::err(DetailReason::Permission)
    } else if socket_inodes.is_empty() {
        DetailField::ok(PortsInfo {
            connection_count: 0,
            ports: Vec::new(),
            truncated: None,
        })
    } else {
        let tcp = fs::read_to_string("/proc/net/tcp").unwrap_or_default();
        let tcp6 = fs::read_to_string("/proc/net/tcp6").unwrap_or_default();
        let udp = fs::read_to_string("/proc/net/udp").unwrap_or_default();
        let udp6 = fs::read_to_string("/proc/net/udp6").unwrap_or_default();
        DetailField::ok(collect_ports_from_proc_net(
            &socket_inodes,
            &tcp,
            &tcp6,
            &udp,
            &udp6,
        ))
    };

    (open_files, ports)
}

#[cfg(target_os = "linux")]
fn read_cmdline(pid: u32) -> super::DetailField<String> {
    use super::DetailField;

    let bytes = match fs::read(format!("/proc/{pid}/cmdline")) {
        Ok(bytes) => bytes,
        Err(error) => return DetailField::err(io_reason(&error)),
    };
    let args: Vec<OsString> = bytes
        .split(|&b| b == 0)
        .filter(|slice| !slice.is_empty())
        .map(|slice| OsString::from_vec(slice.to_vec()))
        .collect();
    match redact_command(&args).and_then(|value| sanitize_text(&value, MAX_TEXT_CHARS)) {
        Some(command) => DetailField::ok(command),
        None => DetailField::err(DetailReason::Permission),
    }
}

#[cfg(target_os = "linux")]
pub(super) fn inspect(pid: u32, expected_started: u64, mode: DetailMode) -> ProcessDetails {
    use super::DetailField;

    let threads = match fs::read_to_string(format!("/proc/{pid}/status")) {
        Ok(text) => parse_threads(&text)
            .map(DetailField::ok)
            .unwrap_or_else(|| DetailField::err(DetailReason::Permission)),
        Err(error) => DetailField::err(io_reason(&error)),
    };

    let (open_files, ports) =
        read_open_files_and_ports(pid, mode.include_paths(), mode.include_ports());

    let (container, service) = match fs::read_to_string(format!("/proc/{pid}/cgroup")) {
        Ok(text) => (
            DetailField::ok(parse_container_from_cgroup(&text)),
            DetailField::ok(parse_service_from_cgroup(&text)),
        ),
        Err(error) => {
            let reason = io_reason(&error);
            (DetailField::err(reason), DetailField::err(reason))
        }
    };

    let exe = match fs::read_link(format!("/proc/{pid}/exe")) {
        Ok(path) => sanitize_text(&path.to_string_lossy(), MAX_TEXT_CHARS)
            .map(DetailField::ok)
            .unwrap_or_else(|| DetailField::err(DetailReason::Permission)),
        Err(error) => DetailField::err(io_reason(&error)),
    };

    let command = read_cmdline(pid);

    let priority = match fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => parse_priority(&stat)
            .map(DetailField::ok)
            .unwrap_or_else(|| DetailField::err(DetailReason::Permission)),
        Err(error) => DetailField::err(io_reason(&error)),
    };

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
