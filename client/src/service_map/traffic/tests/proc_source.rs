use super::connection;
use crate::{
    engine_access::Access,
    service_map::traffic::{
        linux::{ProcSource, parse_owner, parse_table},
        model::{Attribution, Method, Owner, Sockets, Source, Wanted},
    },
};
use std::{
    fs,
    net::{Ipv4Addr, Ipv6Addr},
    os::unix::fs::PermissionsExt,
    path::Path,
};
use tempfile::TempDir;

const DOCKER_ID: &str = "e78bf2e2e3f76e5843e0e4d7361d6528b84168d987bbdd02f117a6bceb5d628f";
const POD_UID: &str = "7f3c9a52-1b2d-4c3e-9a41-5d6e7f809a1b";
const TABLE_HEADER: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";

fn word_v4(address: &str) -> String {
    let address: Ipv4Addr = address.parse().unwrap();
    format!("{:08X}", u32::from_ne_bytes(address.octets()))
}

fn word_v6(address: &str) -> String {
    let address: Ipv6Addr = address.parse().unwrap();
    address
        .octets()
        .chunks(4)
        .map(|chunk| format!("{:08X}", u32::from_ne_bytes(chunk.try_into().unwrap())))
        .collect()
}

fn row_v4(local: (&str, u16), remote: (&str, u16), state: &str) -> String {
    format!(
        "   0: {}:{:04X} {}:{:04X} {state} 00000000:00000000 00:00000000 00000000     0        0 12345 1 0000000000000000 100 0 0 10 0",
        word_v4(local.0),
        local.1,
        word_v4(remote.0),
        remote.1
    )
}

fn row_v6(local: (&str, u16), remote: (&str, u16), state: &str) -> String {
    format!(
        "   0: {}:{:04X} {}:{:04X} {state} 00000000:00000000 00:00000000 00000000     0        0 12345 1 0000000000000000 100 0 0 10 0",
        word_v6(local.0),
        local.1,
        word_v6(remote.0),
        remote.1
    )
}

fn table(rows: &[String]) -> String {
    std::iter::once(TABLE_HEADER.to_owned())
        .chain(rows.iter().cloned())
        .collect::<Vec<_>>()
        .join("\n")
}

fn parsed(text: &str, wide: bool) -> Sockets {
    let mut sockets = Sockets::default();
    parse_table(text, wide, &mut sockets, usize::MAX);
    sockets
}

fn write(root: &Path, relative: &str, text: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn process(root: &Path, pid: u32, cgroup: &str, v4: &[String], v6: &[String]) {
    write(root, &format!("{pid}/cgroup"), cgroup);
    write(root, &format!("{pid}/net/tcp"), &table(v4));
    write(root, &format!("{pid}/net/tcp6"), &table(v6));
}

fn container_owner(id: &str) -> Owner {
    Owner::Container(id.to_owned())
}

fn wanted(node: &str, owner: Owner) -> Wanted {
    Wanted {
        node: node.to_owned(),
        owner,
    }
}

#[test]
fn a_docker_container_is_found_in_the_systemd_and_cgroupfs_layouts() {
    let systemd = format!("0::/system.slice/docker-{DOCKER_ID}.scope\n");
    let cgroupfs = format!("0::/docker/{DOCKER_ID}\n");
    let legacy = format!("12:memory:/docker/{DOCKER_ID}\n11:cpu:/docker/{DOCKER_ID}\n");
    for text in [systemd, cgroupfs, legacy] {
        assert_eq!(
            parse_owner(&text),
            Some(Owner::Container(DOCKER_ID.to_owned()))
        );
    }
}

#[test]
fn a_pod_is_found_in_the_systemd_and_cgroupfs_layouts() {
    let underscored = POD_UID.replace('-', "_");
    let systemd = format!(
        "0::/kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod{underscored}.slice/cri-containerd-{DOCKER_ID}.scope\n"
    );
    let cgroupfs = format!("0::/kubepods/besteffort/pod{POD_UID}/{DOCKER_ID}\n");
    for text in [systemd, cgroupfs] {
        assert_eq!(parse_owner(&text), Some(Owner::Pod(POD_UID.to_owned())));
    }
}

#[test]
fn processes_of_no_workload_have_no_owner() {
    for text in [
        "0::/user.slice/user-1000.slice/session-3.scope\n",
        "0::/system.slice/ssh.service\n",
        "0::/\n",
        "",
        "0::/system.slice/docker-tooshort.scope\n",
        "0::/system.slice/libpod-0123.scope\n",
        "0::/kubepods.slice/kubepods-podnotauuid.slice\n",
    ] {
        assert_eq!(parse_owner(text), None, "{text}");
    }
}

#[test]
fn only_established_and_listening_rows_are_read() {
    let text = table(&[
        row_v4(("10.0.0.2", 40000), ("10.0.0.9", 80), "01"),
        row_v4(("0.0.0.0", 8080), ("0.0.0.0", 0), "0A"),
        row_v4(("10.0.0.2", 40001), ("10.0.0.9", 80), "06"),
        row_v4(("10.0.0.2", 40002), ("10.0.0.9", 80), "08"),
    ]);
    let sockets = parsed(&text, false);
    assert_eq!(
        sockets.established,
        vec![connection("10.0.0.2:40000", "10.0.0.9:80")]
    );
    assert_eq!(
        sockets.listening.into_iter().collect::<Vec<_>>(),
        vec![8080]
    );
}

#[test]
fn the_ipv6_table_reads_native_and_mapped_addresses() {
    let text = table(&[
        row_v6(("fd00::2", 40000), ("fd00::9", 443), "01"),
        row_v6(("::ffff:10.0.0.2", 40001), ("::ffff:10.0.0.9", 80), "01"),
        row_v6(("::", 9000), ("::", 0), "0A"),
    ]);
    let sockets = parsed(&text, true);
    assert_eq!(
        sockets.established,
        vec![
            connection("[fd00::2]:40000", "[fd00::9]:443"),
            connection("10.0.0.2:40001", "10.0.0.9:80"),
        ]
    );
    assert!(sockets.listening.contains(&9000));
}

#[test]
fn a_malformed_row_never_hides_the_rows_around_it() {
    let text = table(&[
        "garbage".to_owned(),
        "   1: 0100007F:ZZZZ 0100007F:0050 01".to_owned(),
        "   2: 0100007 0100007F:0050 01".to_owned(),
        row_v4(("10.0.0.2", 40000), ("10.0.0.9", 80), "01"),
    ]);
    assert_eq!(parsed(&text, false).established.len(), 1);
    assert_eq!(parsed("", false), Sockets::default());
    assert_eq!(parsed(TABLE_HEADER, false), Sockets::default());
}

#[test]
fn the_connection_limit_stops_the_read_and_says_so() {
    let rows: Vec<String> = (0..5)
        .map(|port| row_v4(("10.0.0.2", 40000 + port), ("10.0.0.9", 80), "01"))
        .collect();
    let mut sockets = Sockets::default();
    assert!(parse_table(&table(&rows), false, &mut sockets, 3));
    assert_eq!(sockets.established.len(), 3);
    assert!(!parse_table(
        &table(&rows[..2]),
        false,
        &mut Sockets::default(),
        3
    ));
}

#[cfg(target_endian = "little")]
#[test]
fn a_table_captured_from_a_real_host_is_decoded() {
    let sockets = parsed(include_str!("../../fixtures/proc_net_tcp.txt"), false);
    assert!(sockets.listening.contains(&0xAB07));
    for port in ["46647", "39251", "38759"] {
        assert!(sockets.established.contains(&connection(
            &format!("172.23.0.3:{port}"),
            "172.23.0.2:9000"
        )));
    }
    assert_eq!(sockets.established.len(), 3);
}

#[cfg(target_endian = "little")]
#[test]
fn a_dual_stack_table_captured_from_a_real_host_maps_ipv4_peers() {
    let sockets = parsed(include_str!("../../fixtures/proc_net_tcp6.txt"), true);
    assert!(sockets.listening.contains(&9000));
    assert!(
        sockets
            .established
            .contains(&connection("172.23.0.2:9000", "172.23.0.3:46647"))
    );
    assert_eq!(sockets.established.len(), 3);
}

fn tree() -> TempDir {
    let root = tempfile::tempdir().unwrap();
    process(
        root.path(),
        100,
        &format!("0::/system.slice/docker-{DOCKER_ID}.scope\n"),
        &[
            row_v4(("10.0.0.2", 40000), ("10.0.0.9", 80), "01"),
            row_v4(("0.0.0.0", 8080), ("0.0.0.0", 0), "0A"),
        ],
        &[row_v6(("fd00::2", 40001), ("fd00::9", 443), "01")],
    );
    process(
        root.path(),
        200,
        &format!("0::/kubepods/burstable/pod{POD_UID}/{DOCKER_ID}\n"),
        &[row_v4(("10.244.0.5", 50000), ("10.96.0.10", 80), "01")],
        &[],
    );
    process(
        root.path(),
        300,
        "0::/user.slice/user-1000.slice/session-1.scope\n",
        &[row_v4(("192.168.1.5", 22), ("192.168.1.9", 50000), "01")],
        &[],
    );
    write(root.path(), "self/cgroup", "0::/\n");
    root
}

#[test]
fn the_sockets_of_every_workload_come_from_one_process_each() {
    let root = tree();
    let reading = ProcSource::at(root.path())
        .read(&[
            wanted(
                "docker/local/_/container/web",
                container_owner(&DOCKER_ID[..12]),
            ),
            wanted(
                "kubernetes/local/shop/pod/api",
                Owner::Pod(POD_UID.to_owned()),
            ),
        ])
        .unwrap();
    assert_eq!(reading.workloads.len(), 1 + 1);
    let web = reading
        .workloads
        .iter()
        .find(|workload| workload.node.ends_with("container/web"))
        .unwrap();
    assert_eq!(web.sockets.established.len(), 2);
    assert!(web.sockets.listening.contains(&8080));
    assert_eq!(reading.unobserved, 0);
    assert_eq!(reading.host_connections, 0);
    assert!(!reading.truncated);
}

#[test]
fn a_workload_without_a_process_is_counted_as_unobserved() {
    let root = tree();
    let reading = ProcSource::at(root.path())
        .read(&[
            wanted(
                "docker/local/_/container/gone",
                container_owner("ffffffffffff"),
            ),
            wanted(
                "docker/local/_/container/web",
                container_owner(&DOCKER_ID[..12]),
            ),
        ])
        .unwrap();
    assert_eq!(reading.workloads.len(), 1);
    assert_eq!(reading.unobserved, 1);
}

#[test]
fn nothing_wanted_reads_nothing() {
    let reading = ProcSource::at("/definitely/not/a/proc").read(&[]).unwrap();
    assert!(reading.workloads.is_empty());
    assert_eq!(reading.unobserved, 0);
}

#[test]
fn a_missing_proc_tree_is_unsupported() {
    let result = ProcSource::at("/definitely/not/a/proc").read(&[wanted(
        "docker/local/_/container/web",
        container_owner(&DOCKER_ID[..12]),
    )]);
    assert_eq!(result.unwrap_err(), Access::Unsupported);
}

#[test]
fn tables_the_agent_may_not_read_are_denied_never_empty() {
    let root = tree();
    let table = root.path().join("100/net/tcp");
    fs::set_permissions(&table, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::File::open(&table).is_ok() {
        return;
    }
    let result = ProcSource::at(root.path()).read(&[wanted(
        "docker/local/_/container/web",
        container_owner(&DOCKER_ID[..12]),
    )]);
    assert_eq!(result.unwrap_err(), Access::Denied);
}

#[test]
fn a_partial_denial_keeps_what_could_be_read() {
    let root = tree();
    let table = root.path().join("100/net/tcp");
    fs::set_permissions(&table, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::File::open(&table).is_ok() {
        return;
    }
    let reading = ProcSource::at(root.path())
        .read(&[
            wanted(
                "docker/local/_/container/web",
                container_owner(&DOCKER_ID[..12]),
            ),
            wanted(
                "kubernetes/local/shop/pod/api",
                Owner::Pod(POD_UID.to_owned()),
            ),
        ])
        .unwrap();
    assert_eq!(reading.workloads.len(), 1);
    assert_eq!(reading.unobserved, 1);
}

#[test]
fn the_source_attributes_on_linux_by_reading_proc() {
    let support = ProcSource::system().support();
    assert_eq!(support.method, Method::ProcNetTcp);
    assert_eq!(support.attribution, Attribution::Supported);
}
