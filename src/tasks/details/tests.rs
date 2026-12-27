use super::*;
use crate::tasks::platform;
use serde_json::Value;
use std::collections::HashSet;

#[test]
fn detail_field_serializes_as_value_or_reason() {
    let ok = serde_json::to_value(DetailField::ok(42u64)).unwrap();
    assert_eq!(ok, serde_json::json!({ "ok": true, "value": 42 }));

    let perm = serde_json::to_value(DetailField::<u64>::err(DetailReason::Permission)).unwrap();
    assert_eq!(
        perm,
        serde_json::json!({ "ok": false, "reason": "permission" })
    );

    let unsup = serde_json::to_value(DetailField::<u64>::err(DetailReason::Unsupported)).unwrap();
    assert_eq!(
        unsup,
        serde_json::json!({ "ok": false, "reason": "unsupported" })
    );

    let gone = serde_json::to_value(DetailField::<u64>::err(DetailReason::Gone)).unwrap();
    assert_eq!(gone, serde_json::json!({ "ok": false, "reason": "gone" }));
}

#[test]
fn remote_mode_strips_open_file_paths_and_gates_ports() {
    let mut details = ProcessDetails {
        pid: 123,
        started: "456".into(),
        collected_at: "2026-12-24T00:00:00Z".into(),
        threads: DetailField::ok(4),
        open_files: DetailField::ok(OpenFiles {
            count: 2,
            paths: Some(vec!["/secret/file".into()]),
            paths_truncated: Some(false),
            paths_supported: Some(true),
        }),
        ports: DetailField::ok(PortsInfo {
            connection_count: 1,
            ports: vec![PortEntry {
                protocol: PortProtocol::Tcp,
                family: AddressFamily::Ipv4,
                local_address: "127.0.0.1".into(),
                local_port: 8080,
                remote_address: None,
                remote_port: None,
                state: Some("LISTEN".into()),
            }],
            truncated: None,
        }),
        container: DetailField::ok(None),
        service: DetailField::ok(None),
        exe: DetailField::ok("/usr/bin/app".into()),
        command: DetailField::ok("app --token=[REDACTED]".into()),
        priority: DetailField::ok(0),
    };

    details.apply_mode(DetailMode::Remote {
        include_ports: false,
    });
    let json: Value = serde_json::to_value(&details).unwrap();
    assert_eq!(json["openFiles"]["ok"], true);
    assert_eq!(json["openFiles"]["value"]["count"], 2);
    assert!(json["openFiles"]["value"].get("paths").is_none());
    assert!(json["openFiles"]["value"].get("pathsTruncated").is_none());
    assert_eq!(json["ports"]["ok"], false);
    assert_eq!(json["ports"]["reason"], "permission");
}

#[test]
fn mismatched_identity_returns_gone_for_every_field() {
    let pid = std::process::id();
    let Some(real_started) = platform::identity(pid) else {
        return;
    };
    let wrong_started = real_started.saturating_add(1);
    let details = inspect(pid, wrong_started, DetailMode::Local);
    assert_eq!(details.threads.reason(), Some(DetailReason::Gone));
    assert_eq!(details.open_files.reason(), Some(DetailReason::Gone));
    assert_eq!(details.ports.reason(), Some(DetailReason::Gone));
    assert_eq!(details.container.reason(), Some(DetailReason::Gone));
    assert_eq!(details.service.reason(), Some(DetailReason::Gone));
    assert_eq!(details.exe.reason(), Some(DetailReason::Gone));
    assert_eq!(details.command.reason(), Some(DetailReason::Gone));
    assert_eq!(details.priority.reason(), Some(DetailReason::Gone));
}

#[test]
fn linux_parsers_extract_threads_priority_container_service_and_ports() {
    assert_eq!(
        linux::parse_threads("Name:\tnginx\nThreads:\t12\n"),
        Some(12)
    );
    assert_eq!(linux::parse_threads("Name:\tnginx\n"), None);

    // Comm contains spaces and parentheses; nice (field 19, index 16 after ')') is -5.
    let stat = "42 (weird (proc)) S 1 42 42 0 -1 4194304 0 0 0 0 0 0 0 0 15 -5 4 0 12345 1024 10";
    assert_eq!(linux::parse_priority(stat), Some(-5));

    let docker_id = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let cgroup = format!(
        "0::/system.slice/docker-{docker_id}.scope\n1:name=systemd:/system.slice/docker.service\n"
    );
    let container = linux::parse_container_from_cgroup(&cgroup).unwrap();
    assert_eq!(container.runtime, ContainerRuntime::Docker);
    assert_eq!(container.id, docker_id);
    assert_eq!(
        container.target.as_deref(),
        Some("workload.docker.0123456789ab")
    );

    let service = linux::parse_service_from_cgroup("0::/system.slice/ssh.service\n").unwrap();
    assert_eq!(service.manager, ServiceManager::Systemd);
    assert_eq!(service.name, "ssh.service");
    assert!(linux::parse_service_from_cgroup("0::/user.slice/session-1.scope\n").is_none());

    assert_eq!(linux::parse_socket_inode("socket:[98765]"), Some(98765));
    assert_eq!(linux::parse_socket_inode("/dev/null"), None);

    let tcp = concat!(
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n",
        "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 98765 1 0\n",
        "   1: 0100007F:0050 0200007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 11111 1 0\n",
    );
    let inodes = HashSet::from([98765u64]);
    let ports = linux::collect_ports_from_proc_net(&inodes, tcp, "", "", "");
    assert_eq!(ports.connection_count, 1);
    assert_eq!(ports.ports[0].local_address, "127.0.0.1");
    assert_eq!(ports.ports[0].local_port, 8080);
    assert_eq!(ports.ports[0].remote_port, None);
    assert_eq!(ports.ports[0].state.as_deref(), Some("LISTEN"));
}

#[test]
fn macos_launchctl_parser_matches_exact_pid() {
    let text = concat!(
        "PID\tStatus\tLabel\n",
        "-\t0\tcom.example.idle\n",
        "4242\t0\tcom.example.worker\n",
        "42420\t0\tcom.example.other\n",
    );
    let service = macos::parse_launchctl_service(text, 4242).unwrap();
    assert_eq!(service.manager, ServiceManager::Launchd);
    assert_eq!(service.name, "com.example.worker");
    assert!(macos::parse_launchctl_service(text, 9999).is_none());
}

#[test]
fn windows_table_and_service_parsers_filter_by_pid() {
    // 1 TCPv4 row: state=LISTEN(2), local=127.0.0.1:8080, remote=0.0.0.0:0, pid=42
    let mut tcp4 = Vec::new();
    tcp4.extend_from_slice(&1u32.to_ne_bytes());
    tcp4.extend_from_slice(&2u32.to_ne_bytes());
    tcp4.extend_from_slice(&[127, 0, 0, 1]);
    tcp4.extend_from_slice(&8080u16.to_be_bytes());
    tcp4.extend_from_slice(&[0, 0]);
    tcp4.extend_from_slice(&[0, 0, 0, 0]);
    tcp4.extend_from_slice(&0u32.to_ne_bytes());
    tcp4.extend_from_slice(&42u32.to_ne_bytes());

    let parsed = windows::parse_tcp4_table(&tcp4, 42);
    assert_eq!(parsed.len(), 1);
    assert_eq!(parsed[0].local_address, "127.0.0.1");
    assert_eq!(parsed[0].local_port, 8080);
    assert_eq!(parsed[0].state.as_deref(), Some("LISTEN"));
    assert!(windows::parse_tcp4_table(&tcp4, 99).is_empty());

    // 1 UDPv4 row: local=0.0.0.0:5353, pid=42
    let mut udp4 = Vec::new();
    udp4.extend_from_slice(&1u32.to_ne_bytes());
    udp4.extend_from_slice(&[0, 0, 0, 0]);
    udp4.extend_from_slice(&5353u16.to_be_bytes());
    udp4.extend_from_slice(&[0, 0]);
    udp4.extend_from_slice(&42u32.to_ne_bytes());
    let udp_parsed = windows::parse_udp4_table(&udp4, 42);
    assert_eq!(udp_parsed.len(), 1);
    assert_eq!(udp_parsed[0].protocol, PortProtocol::Udp);
    assert_eq!(udp_parsed[0].local_port, 5353);

    let svc = windows::find_service_by_pid([(10, "A"), (42, "WinHttpAutoProxySvc")], 42).unwrap();
    assert_eq!(svc.manager, ServiceManager::WindowsServices);
    assert_eq!(svc.name, "WinHttpAutoProxySvc");

    // 1 TCPv6 row: ::1:8443 -> ::1:50000 ESTABLISHED(5), pid=42
    let mut tcp6 = Vec::new();
    tcp6.extend_from_slice(&1u32.to_ne_bytes());
    let mut lo6 = [0u8; 16];
    lo6[15] = 1;
    tcp6.extend_from_slice(&lo6);
    tcp6.extend_from_slice(&0u32.to_ne_bytes()); // local scope id
    tcp6.extend_from_slice(&8443u16.to_be_bytes());
    tcp6.extend_from_slice(&[0, 0]);
    tcp6.extend_from_slice(&lo6);
    tcp6.extend_from_slice(&0u32.to_ne_bytes()); // remote scope id
    tcp6.extend_from_slice(&50000u16.to_be_bytes());
    tcp6.extend_from_slice(&[0, 0]);
    tcp6.extend_from_slice(&5u32.to_ne_bytes()); // ESTABLISHED
    tcp6.extend_from_slice(&42u32.to_ne_bytes());
    let tcp6_parsed = windows::parse_tcp6_table(&tcp6, 42);
    assert_eq!(tcp6_parsed.len(), 1);
    assert_eq!(tcp6_parsed[0].family, AddressFamily::Ipv6);
    assert_eq!(tcp6_parsed[0].local_address, "::1");
    assert_eq!(tcp6_parsed[0].local_port, 8443);
    assert_eq!(tcp6_parsed[0].remote_port, Some(50000));
    assert_eq!(tcp6_parsed[0].state.as_deref(), Some("ESTABLISHED"));

    // 1 UDPv6 row: ::1:5353, pid=42
    let mut udp6 = Vec::new();
    udp6.extend_from_slice(&1u32.to_ne_bytes());
    udp6.extend_from_slice(&lo6);
    udp6.extend_from_slice(&0u32.to_ne_bytes()); // scope id
    udp6.extend_from_slice(&5353u16.to_be_bytes());
    udp6.extend_from_slice(&[0, 0]);
    udp6.extend_from_slice(&42u32.to_ne_bytes());
    let udp6_parsed = windows::parse_udp6_table(&udp6, 42);
    assert_eq!(udp6_parsed.len(), 1);
    assert_eq!(udp6_parsed[0].protocol, PortProtocol::Udp);
    assert_eq!(udp6_parsed[0].family, AddressFamily::Ipv6);
    assert_eq!(udp6_parsed[0].local_port, 5353);

    let udp4_parsed = udp_parsed;
    let summary = windows::summarize_ports(
        parsed
            .into_iter()
            .chain(udp4_parsed)
            .chain(tcp6_parsed)
            .chain(udp6_parsed)
            .collect(),
    );
    assert_eq!(summary.connection_count, 4);
    assert_eq!(summary.ports.len(), 4);
    assert_eq!(summary.truncated, None);
}

#[cfg(target_os = "macos")]
#[test]
fn macos_live_self_process_inspection_returns_real_values_and_respects_remote_privacy() {
    let pid = std::process::id();
    let started = platform::identity(pid).expect("self identity");

    let local = inspect(pid, started, DetailMode::Local);
    assert!(local.threads.value().is_some_and(|&n| n >= 1));
    let local_files = local.open_files.value().expect("self open files");
    assert!(local_files.count >= 1);
    assert!(local_files.paths.is_some());
    assert_eq!(local_files.paths_supported, Some(true));
    assert_eq!(local.container.reason(), Some(DetailReason::Unsupported));
    assert!(local.exe.value().is_some_and(|p| p.starts_with('/')));
    assert!(local.priority.value().is_some());

    let remote_no_ports = inspect(
        pid,
        started,
        DetailMode::Remote {
            include_ports: false,
        },
    );
    let remote_files = remote_no_ports
        .open_files
        .value()
        .expect("remote open files");
    assert!(
        remote_files.paths.is_none(),
        "remote must never send open file paths"
    );
    assert_eq!(
        remote_no_ports.ports.reason(),
        Some(DetailReason::Permission)
    );

    let remote_with_ports = inspect(
        pid,
        started,
        DetailMode::Remote {
            include_ports: true,
        },
    );
    assert!(remote_with_ports.ports.value().is_some());
}
