//! Windows process detail inspection (`Toolhelp32`, handles, TCP/UDP tables, SCM).

use super::{
    AddressFamily, MAX_PORT_ENTRIES, PortEntry, PortProtocol, PortsInfo, ServiceInfo,
    ServiceManager,
};
#[cfg(target_os = "windows")]
use super::{
    DetailField, DetailMode, DetailReason, MAX_TEXT_CHARS, OpenFiles, ProcessDetails, now_rfc3339,
    read_redacted_command,
};
#[cfg(target_os = "windows")]
use crate::tasks::sanitize_text;
use std::net::{Ipv4Addr, Ipv6Addr};

const WORD: usize = 4;
const IPV4_BYTES: usize = 4;
const IPV6_BYTES: usize = 16;
const TCP4_ROW_BYTES: usize = 6 * WORD;
const TCP6_ROW_BYTES: usize = IPV6_BYTES + WORD + WORD + IPV6_BYTES + WORD + WORD + WORD + WORD;
const UDP4_ROW_BYTES: usize = 3 * WORD;
const UDP6_ROW_BYTES: usize = IPV6_BYTES + WORD + WORD + WORD;

fn read_u32_ne(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_ne_bytes(
        bytes.get(at..at + WORD)?.try_into().ok()?,
    ))
}

fn read_port_be(bytes: &[u8], at: usize) -> Option<u16> {
    let raw = bytes.get(at..at + 2)?;
    Some(u16::from_be_bytes([raw[0], raw[1]]))
}

fn read_ipv4(bytes: &[u8], at: usize) -> Option<String> {
    let octets: [u8; IPV4_BYTES] = bytes.get(at..at + IPV4_BYTES)?.try_into().ok()?;
    Some(Ipv4Addr::from(octets).to_string())
}

fn read_ipv6(bytes: &[u8], at: usize) -> Option<String> {
    let octets: [u8; IPV6_BYTES] = bytes.get(at..at + IPV6_BYTES)?.try_into().ok()?;
    Some(Ipv6Addr::from(octets).to_string())
}

fn tcp_state_name(state: u32) -> Option<String> {
    let label = match state {
        1 => "CLOSED",
        2 => "LISTEN",
        3 => "SYN_SENT",
        4 => "SYN_RECV",
        5 => "ESTABLISHED",
        6 => "FIN_WAIT_1",
        7 => "FIN_WAIT_2",
        8 => "CLOSE_WAIT",
        9 => "CLOSING",
        10 => "LAST_ACK",
        11 => "TIME_WAIT",
        12 => "DELETE_TCB",
        _ => return None,
    };
    Some(label.to_owned())
}

/// Parses a raw `MIB_TCPTABLE_OWNER_PID` buffer and returns rows owned by `target_pid`.
pub(super) fn parse_tcp4_table(bytes: &[u8], target_pid: u32) -> Vec<PortEntry> {
    let Some(count) = read_u32_ne(bytes, 0) else {
        return Vec::new();
    };
    let mut entries = Vec::new();
    let mut offset = WORD;
    for _ in 0..count as usize {
        let Some(row) = bytes.get(offset..offset + TCP4_ROW_BYTES) else {
            break;
        };
        offset += TCP4_ROW_BYTES;
        let Some(pid) = read_u32_ne(row, 5 * WORD) else {
            continue;
        };
        if pid != target_pid {
            continue;
        }
        let (
            Some(state),
            Some(local_address),
            Some(local_port),
            Some(remote_address),
            Some(remote_port),
        ) = (
            read_u32_ne(row, 0),
            read_ipv4(row, WORD),
            read_port_be(row, 2 * WORD),
            read_ipv4(row, 3 * WORD),
            read_port_be(row, 4 * WORD),
        )
        else {
            continue;
        };
        entries.push(PortEntry {
            protocol: PortProtocol::Tcp,
            family: AddressFamily::Ipv4,
            local_address,
            local_port,
            remote_address: (remote_port != 0).then_some(remote_address),
            remote_port: (remote_port != 0).then_some(remote_port),
            state: tcp_state_name(state),
        });
    }
    entries
}

/// Parses a raw `MIB_TCP6TABLE_OWNER_PID` buffer and returns rows owned by `target_pid`.
pub(super) fn parse_tcp6_table(bytes: &[u8], target_pid: u32) -> Vec<PortEntry> {
    let Some(count) = read_u32_ne(bytes, 0) else {
        return Vec::new();
    };
    let mut entries = Vec::new();
    let mut offset = WORD;
    for _ in 0..count as usize {
        let Some(row) = bytes.get(offset..offset + TCP6_ROW_BYTES) else {
            break;
        };
        offset += TCP6_ROW_BYTES;
        let Some(pid) = read_u32_ne(row, TCP6_ROW_BYTES - WORD) else {
            continue;
        };
        if pid != target_pid {
            continue;
        }
        let remote_base = IPV6_BYTES + 2 * WORD;
        let (
            Some(local_address),
            Some(local_port),
            Some(remote_address),
            Some(remote_port),
            Some(state),
        ) = (
            read_ipv6(row, 0),
            read_port_be(row, IPV6_BYTES + WORD),
            read_ipv6(row, remote_base),
            read_port_be(row, remote_base + IPV6_BYTES + WORD),
            read_u32_ne(row, TCP6_ROW_BYTES - 2 * WORD),
        )
        else {
            continue;
        };
        entries.push(PortEntry {
            protocol: PortProtocol::Tcp,
            family: AddressFamily::Ipv6,
            local_address,
            local_port,
            remote_address: (remote_port != 0).then_some(remote_address),
            remote_port: (remote_port != 0).then_some(remote_port),
            state: tcp_state_name(state),
        });
    }
    entries
}

/// Parses a raw `MIB_UDPTABLE_OWNER_PID` buffer and returns rows owned by `target_pid`.
pub(super) fn parse_udp4_table(bytes: &[u8], target_pid: u32) -> Vec<PortEntry> {
    let Some(count) = read_u32_ne(bytes, 0) else {
        return Vec::new();
    };
    let mut entries = Vec::new();
    let mut offset = WORD;
    for _ in 0..count as usize {
        let Some(row) = bytes.get(offset..offset + UDP4_ROW_BYTES) else {
            break;
        };
        offset += UDP4_ROW_BYTES;
        let Some(pid) = read_u32_ne(row, 2 * WORD) else {
            continue;
        };
        if pid != target_pid {
            continue;
        }
        let (Some(local_address), Some(local_port)) = (read_ipv4(row, 0), read_port_be(row, WORD))
        else {
            continue;
        };
        entries.push(PortEntry {
            protocol: PortProtocol::Udp,
            family: AddressFamily::Ipv4,
            local_address,
            local_port,
            remote_address: None,
            remote_port: None,
            state: None,
        });
    }
    entries
}

/// Parses a raw `MIB_UDP6TABLE_OWNER_PID` buffer and returns rows owned by `target_pid`.
pub(super) fn parse_udp6_table(bytes: &[u8], target_pid: u32) -> Vec<PortEntry> {
    let Some(count) = read_u32_ne(bytes, 0) else {
        return Vec::new();
    };
    let mut entries = Vec::new();
    let mut offset = WORD;
    for _ in 0..count as usize {
        let Some(row) = bytes.get(offset..offset + UDP6_ROW_BYTES) else {
            break;
        };
        offset += UDP6_ROW_BYTES;
        let Some(pid) = read_u32_ne(row, IPV6_BYTES + 2 * WORD) else {
            continue;
        };
        if pid != target_pid {
            continue;
        }
        let (Some(local_address), Some(local_port)) =
            (read_ipv6(row, 0), read_port_be(row, IPV6_BYTES + WORD))
        else {
            continue;
        };
        entries.push(PortEntry {
            protocol: PortProtocol::Udp,
            family: AddressFamily::Ipv6,
            local_address,
            local_port,
            remote_address: None,
            remote_port: None,
            state: None,
        });
    }
    entries
}

/// Combines parsed TCP/UDP entries into a bounded [`PortsInfo`].
pub(super) fn summarize_ports(entries: Vec<PortEntry>) -> PortsInfo {
    let connection_count = entries.len() as u64;
    let truncated = entries.len() > MAX_PORT_ENTRIES;
    let mut ports = entries;
    ports.truncate(MAX_PORT_ENTRIES);
    PortsInfo {
        connection_count,
        ports,
        truncated: truncated.then_some(true),
    }
}

/// Picks the Windows service name owning `target_pid` from `(pid, service_name)` pairs.
pub(super) fn find_service_by_pid<'a>(
    entries: impl IntoIterator<Item = (u32, &'a str)>,
    target_pid: u32,
) -> Option<ServiceInfo> {
    if target_pid == 0 {
        return None;
    }
    entries.into_iter().find_map(|(pid, name)| {
        let trimmed = name.trim();
        (pid == target_pid && !trimmed.is_empty()).then(|| ServiceInfo {
            manager: ServiceManager::WindowsServices,
            name: trimmed.to_owned(),
        })
    })
}

#[cfg(target_os = "windows")]
mod native {
    use super::*;
    use std::ffi::c_void;
    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, ERROR_ACCESS_DENIED, ERROR_INSUFFICIENT_BUFFER, ERROR_MORE_DATA, HANDLE,
            INVALID_HANDLE_VALUE, NO_ERROR,
        },
        NetworkManagement::IpHelper::{
            GetExtendedTcpTable, GetExtendedUdpTable, TCP_TABLE_OWNER_PID_ALL, UDP_TABLE_OWNER_PID,
        },
        System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    };

    const AF_INET: u32 = 2;
    const AF_INET6: u32 = 23;
    const TH32CS_SNAPTHREAD: u32 = 0x0000_0004;
    const SC_MANAGER_ENUMERATE_SERVICE: u32 = 0x0004;
    const SERVICE_WIN32: u32 = 0x0000_0030;
    const SERVICE_ACTIVE: u32 = 0x0000_0001;
    const SC_ENUM_PROCESS_INFO: u32 = 0;
    const MAX_TABLE_BYTES: u32 = 16 * 1024 * 1024;
    const MAX_TABLE_ATTEMPTS: usize = 5;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct ThreadEntry32 {
        dw_size: u32,
        cnt_usage: u32,
        th32_thread_id: u32,
        th32_owner_process_id: u32,
        tp_base_pri: i32,
        tp_delta_pri: i32,
        dw_flags: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct ServiceStatusProcess {
        dw_service_type: u32,
        dw_current_state: u32,
        dw_controls_accepted: u32,
        dw_win32_exit_code: u32,
        dw_service_specific_exit_code: u32,
        dw_check_point: u32,
        dw_wait_hint: u32,
        dw_process_id: u32,
        dw_service_flags: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct EnumServiceStatusProcessW {
        lp_service_name: *const u16,
        lp_display_name: *const u16,
        service_status_process: ServiceStatusProcess,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> HANDLE;
        fn Thread32First(h_snapshot: HANDLE, lpte: *mut ThreadEntry32) -> i32;
        fn Thread32Next(h_snapshot: HANDLE, lpte: *mut ThreadEntry32) -> i32;
        fn GetProcessHandleCount(h_process: HANDLE, pdw_handle_count: *mut u32) -> i32;
        fn GetPriorityClass(h_process: HANDLE) -> u32;
        fn QueryFullProcessImageNameW(
            h_process: HANDLE,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn GetLastError() -> u32;
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn OpenSCManagerW(
            lp_machine_name: *const u16,
            lp_database_name: *const u16,
            dw_desired_access: u32,
        ) -> *mut c_void;
        fn EnumServicesStatusExW(
            h_sc_manager: *mut c_void,
            info_level: u32,
            dw_service_type: u32,
            dw_service_state: u32,
            lp_services: *mut u8,
            cb_buf_size: u32,
            pcb_bytes_needed: *mut u32,
            lp_services_returned: *mut u32,
            lp_resume_handle: *mut u32,
            psz_group_name: *const u16,
        ) -> i32;
        fn CloseServiceHandle(h_sc_object: *mut c_void) -> i32;
    }

    struct Handle(HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    struct ScHandle(*mut c_void);
    impl Drop for ScHandle {
        fn drop(&mut self) {
            unsafe { CloseServiceHandle(self.0) };
        }
    }

    fn open_limited(pid: u32) -> Result<Handle, DetailReason> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            let err = unsafe { GetLastError() };
            return Err(if err == ERROR_ACCESS_DENIED {
                DetailReason::Permission
            } else {
                DetailReason::Gone
            });
        }
        Ok(Handle(handle))
    }

    fn read_threads(pid: u32) -> DetailField<u64> {
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
        if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
            return DetailField::err(DetailReason::Permission);
        }
        let snapshot = Handle(snapshot);
        let mut entry = ThreadEntry32 {
            dw_size: std::mem::size_of::<ThreadEntry32>() as u32,
            cnt_usage: 0,
            th32_thread_id: 0,
            th32_owner_process_id: 0,
            tp_base_pri: 0,
            tp_delta_pri: 0,
            dw_flags: 0,
        };
        let mut count: u64 = 0;
        let mut ok = unsafe { Thread32First(snapshot.0, &mut entry) };
        while ok != 0 {
            if entry.th32_owner_process_id == pid {
                count = count.saturating_add(1);
            }
            entry.dw_size = std::mem::size_of::<ThreadEntry32>() as u32;
            ok = unsafe { Thread32Next(snapshot.0, &mut entry) };
        }
        DetailField::ok(count)
    }

    fn read_open_files(
        handle: Result<&Handle, DetailReason>,
        include_paths: bool,
    ) -> DetailField<OpenFiles> {
        let handle = match handle {
            Ok(handle) => handle,
            Err(reason) => return DetailField::err(reason),
        };
        let mut count = 0u32;
        if unsafe { GetProcessHandleCount(handle.0, &mut count) } == 0 {
            return DetailField::err(DetailReason::Permission);
        }
        DetailField::ok(OpenFiles {
            count: u64::from(count),
            paths: None,
            paths_truncated: None,
            paths_supported: include_paths.then_some(false),
        })
    }

    fn read_ip_table(protocol: PortProtocol, family: u32) -> Result<Vec<u8>, DetailReason> {
        let mut size = 64 * 1024u32;
        for _ in 0..MAX_TABLE_ATTEMPTS {
            let mut buffer = vec![0u8; size as usize];
            let status = unsafe {
                match protocol {
                    PortProtocol::Tcp => GetExtendedTcpTable(
                        buffer.as_mut_ptr().cast(),
                        &mut size,
                        0,
                        family,
                        TCP_TABLE_OWNER_PID_ALL,
                        0,
                    ),
                    PortProtocol::Udp => GetExtendedUdpTable(
                        buffer.as_mut_ptr().cast(),
                        &mut size,
                        0,
                        family,
                        UDP_TABLE_OWNER_PID,
                        0,
                    ),
                }
            };
            if status == NO_ERROR {
                buffer.truncate(size as usize);
                return Ok(buffer);
            }
            if status != ERROR_INSUFFICIENT_BUFFER || size > MAX_TABLE_BYTES {
                return Err(DetailReason::Permission);
            }
        }
        Err(DetailReason::Permission)
    }

    fn read_ports(pid: u32) -> DetailField<PortsInfo> {
        let mut entries = Vec::new();
        let mut any_ok = false;

        if let Ok(buf) = read_ip_table(PortProtocol::Tcp, AF_INET) {
            any_ok = true;
            entries.extend(parse_tcp4_table(&buf, pid));
        }
        if let Ok(buf) = read_ip_table(PortProtocol::Tcp, AF_INET6) {
            any_ok = true;
            entries.extend(parse_tcp6_table(&buf, pid));
        }
        if let Ok(buf) = read_ip_table(PortProtocol::Udp, AF_INET) {
            any_ok = true;
            entries.extend(parse_udp4_table(&buf, pid));
        }
        if let Ok(buf) = read_ip_table(PortProtocol::Udp, AF_INET6) {
            any_ok = true;
            entries.extend(parse_udp6_table(&buf, pid));
        }

        if any_ok {
            DetailField::ok(summarize_ports(entries))
        } else {
            DetailField::err(DetailReason::Permission)
        }
    }

    fn wide_to_string(ptr: *const u16) -> Option<String> {
        if ptr.is_null() {
            return None;
        }
        let mut len = 0usize;
        while len < 512 && unsafe { *ptr.add(len) } != 0 {
            len += 1;
        }
        let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
        Some(String::from_utf16_lossy(slice))
    }

    fn read_service(pid: u32) -> DetailField<Option<ServiceInfo>> {
        let scm = unsafe {
            OpenSCManagerW(
                std::ptr::null(),
                std::ptr::null(),
                SC_MANAGER_ENUMERATE_SERVICE,
            )
        };
        if scm.is_null() {
            return DetailField::err(DetailReason::Permission);
        }
        let scm = ScHandle(scm);
        let mut bytes_needed = 0u32;
        let mut services_returned = 0u32;
        let mut resume_handle = 0u32;
        let ok = unsafe {
            EnumServicesStatusExW(
                scm.0,
                SC_ENUM_PROCESS_INFO,
                SERVICE_WIN32,
                SERVICE_ACTIVE,
                std::ptr::null_mut(),
                0,
                &mut bytes_needed,
                &mut services_returned,
                &mut resume_handle,
                std::ptr::null(),
            )
        };
        if ok == 0 && unsafe { GetLastError() } != ERROR_MORE_DATA {
            return DetailField::err(DetailReason::Permission);
        }
        if bytes_needed == 0 || bytes_needed > 16 * 1024 * 1024 {
            return DetailField::ok(None);
        }
        let mut buffer = vec![0u8; bytes_needed as usize];
        let mut returned = 0u32;
        resume_handle = 0;
        let ok = unsafe {
            EnumServicesStatusExW(
                scm.0,
                SC_ENUM_PROCESS_INFO,
                SERVICE_WIN32,
                SERVICE_ACTIVE,
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                &mut bytes_needed,
                &mut returned,
                &mut resume_handle,
                std::ptr::null(),
            )
        };
        if ok == 0 {
            return DetailField::err(DetailReason::Permission);
        }
        let rows = unsafe {
            std::slice::from_raw_parts(
                buffer.as_ptr().cast::<EnumServiceStatusProcessW>(),
                returned as usize,
            )
        };
        let mut found = Vec::with_capacity(rows.len());
        for row in rows {
            if let Some(name) = wide_to_string(row.lp_service_name) {
                found.push((row.service_status_process.dw_process_id, name));
            }
        }
        let service = find_service_by_pid(found.iter().map(|(p, n)| (*p, n.as_str())), pid);
        DetailField::ok(service)
    }

    fn read_exe(handle: Result<&Handle, DetailReason>) -> DetailField<String> {
        let handle = match handle {
            Ok(handle) => handle,
            Err(reason) => return DetailField::err(reason),
        };
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        if unsafe { QueryFullProcessImageNameW(handle.0, 0, buf.as_mut_ptr(), &mut size) } == 0 {
            return DetailField::err(DetailReason::Permission);
        }
        let text = String::from_utf16_lossy(&buf[..size as usize]);
        match sanitize_text(&text, MAX_TEXT_CHARS) {
            Some(path) => DetailField::ok(path),
            None => DetailField::err(DetailReason::Permission),
        }
    }

    fn read_priority(handle: Result<&Handle, DetailReason>) -> DetailField<i32> {
        let handle = match handle {
            Ok(handle) => handle,
            Err(reason) => return DetailField::err(reason),
        };
        let class = unsafe { GetPriorityClass(handle.0) };
        if class == 0 {
            return DetailField::err(DetailReason::Permission);
        }
        DetailField::ok(class as i32)
    }

    pub(in crate::tasks::details) fn inspect(
        pid: u32,
        expected_started: u64,
        mode: DetailMode,
    ) -> ProcessDetails {
        let opened = open_limited(pid);
        let handle = opened.as_ref().map_err(|&reason| reason);
        let threads = read_threads(pid);
        let open_files = read_open_files(handle, mode.include_paths());
        let ports = if mode.include_ports() {
            read_ports(pid)
        } else {
            DetailField::err(DetailReason::Permission)
        };
        let container = DetailField::err(DetailReason::Unsupported);
        let service = read_service(pid);
        let exe = read_exe(handle);
        let command = read_redacted_command(pid);
        let priority = read_priority(handle);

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
}

#[cfg(target_os = "windows")]
pub(super) use native::inspect;
