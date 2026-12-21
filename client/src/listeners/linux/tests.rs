use super::*;
use std::{cell::RefCell, collections::VecDeque, os::unix::fs::symlink, path::PathBuf};
use tempfile::TempDir;

const TCP_HEADER: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
const SSH: &str = "   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1001 1 0000000000000000 100 0 0 10 0\n";
const LOOPBACK_WEB: &str = "   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1002 1 0000000000000000 100 0 0 10 0\n";
const ESTABLISHED: &str = "   2: 0100007F:1F90 0100007F:D2C4 01 00000000:00000000 00:00000000 00000000  1000        0 1003 1 0000000000000000 20 4 30 10 -1\n";
const MALFORMED: &str = "   3: nonsense\n";
const OWN_NAMESPACE: &str = "net:[4026531840]";
const OTHER_NAMESPACE: &str = "net:[4026532999]";

fn table(rows: &[&str]) -> String {
    format!("{TCP_HEADER}{}", rows.concat())
}

#[test]
fn ipv4_listeners_keep_wildcard_and_loopback_and_skip_other_states_and_noise() {
    let rows = parse_table(
        &table(&[SSH, LOOPBACK_WEB, ESTABLISHED, MALFORMED]),
        Protocol::Tcp,
        Family::Ipv4,
    );
    let listeners: Vec<_> = rows.iter().map(|row| &row.listener).collect();
    assert_eq!(listeners.len(), 2);
    assert_eq!(listeners[0].address, "0.0.0.0");
    assert_eq!(listeners[0].port, 22);
    assert!(listeners[0].wildcard);
    assert_eq!(listeners[1].address, "127.0.0.1");
    assert_eq!(listeners[1].port, 8080);
    assert!(!listeners[1].wildcard);
    assert_eq!(rows[0].inode, 1001);
    assert_eq!(rows[1].inode, 1002);
}

#[test]
fn ipv6_wildcard_loopback_mapped_and_scoped_forms_parse_as_ipv6_entries() {
    let wildcard = "   0: 00000000000000000000000000000000:0016 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2001 1 0\n";
    let loopback = "   1: 00000000000000000000000001000000:0277 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2002 1 0\n";
    let mapped = "   2: 0000000000000000FFFF00000100007F:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2003 1 0\n";
    let rows = parse_table(
        &table(&[wildcard, loopback, mapped]),
        Protocol::Tcp,
        Family::Ipv6,
    );
    let addresses: Vec<_> = rows
        .iter()
        .map(|row| (row.listener.address.as_str(), row.listener.wildcard))
        .collect();
    assert_eq!(
        addresses,
        [("::", true), ("::1", false), ("::ffff:127.0.0.1", false)]
    );
    assert!(rows.iter().all(|row| row.listener.family == Family::Ipv6));
}

#[test]
fn only_unconnected_bound_udp_sockets_count_as_listeners() {
    let bound = "  10: 00000000:14E9 00000000:0000 07 00000000:00000000 00:00000000 00000000   108        0 3001 2 0000000000000000 0\n";
    let connected = "  11: 0100007F:9C40 0100007F:0035 01 00000000:00000000 00:00000000 00000000  1000        0 3002 2 0000000000000000 0\n";
    let unbound = "  12: 00000000:0000 00000000:0000 07 00000000:00000000 00:00000000 00000000  1000        0 3003 2 0000000000000000 0\n";
    let rows = parse_table(
        &table(&[bound, connected, unbound]),
        Protocol::Udp,
        Family::Ipv4,
    );
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].listener.port, 5353);
    assert_eq!(rows[0].listener.protocol, Protocol::Udp);
}

struct Proc {
    dir: TempDir,
}

impl Proc {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("net")).unwrap();
        fs::create_dir_all(dir.path().join("self/ns")).unwrap();
        symlink(OWN_NAMESPACE, dir.path().join("self/ns/net")).unwrap();
        let proc = Self { dir };
        proc.tables(&table(&[SSH, LOOPBACK_WEB]));
        proc
    }

    fn root(&self) -> PathBuf {
        self.dir.path().to_path_buf()
    }

    fn tables(&self, tcp: &str) {
        fs::write(self.dir.path().join("net/tcp"), tcp).unwrap();
        for file in ["net/tcp6", "net/udp", "net/udp6"] {
            fs::write(self.dir.path().join(file), TCP_HEADER).unwrap();
        }
    }

    fn process(&self, pid: u32, name: &str, inodes: &[u64], namespace: &str) {
        let base = self.dir.path().join(pid.to_string());
        fs::create_dir_all(base.join("fd")).unwrap();
        fs::create_dir_all(base.join("ns")).unwrap();
        fs::write(base.join("comm"), format!("{name}\n")).unwrap();
        symlink(namespace, base.join("ns/net")).unwrap();
        for (index, inode) in inodes.iter().enumerate() {
            symlink(
                format!("socket:[{inode}]"),
                base.join(format!("fd/{}", index + 3)),
            )
            .unwrap();
        }
        symlink("pipe:[1]", base.join("fd/99")).unwrap();
    }
}

fn steady(identities: &'static [(u32, u64)]) -> impl Fn(u32) -> Option<u64> {
    move |pid| {
        identities
            .iter()
            .find(|(candidate, _)| *candidate == pid)
            .map(|(_, identity)| *identity)
    }
}

fn find(collected: &Collected, port: u16) -> &Listener {
    collected
        .listeners
        .iter()
        .find(|listener| listener.port == port)
        .unwrap()
}

#[test]
fn owners_come_from_the_descriptor_scan_with_their_start_identity() {
    let proc = Proc::new();
    proc.process(700, "sshd", &[1001], OWN_NAMESPACE);
    proc.process(800, "python3", &[1002], OWN_NAMESPACE);
    let collected = collect(&proc.root(), &steady(&[(700, 5_000), (800, 9_000)])).unwrap();
    let ssh = find(&collected, 22);
    assert_eq!(ssh.owners, [Owner::new(700, 5_000, "sshd")]);
    assert_eq!(
        find(&collected, 8080).owners,
        [Owner::new(800, 9_000, "python3")]
    );
    assert!(collected.reasons.is_empty());
}

#[test]
fn a_socket_shared_by_several_processes_lists_every_owner() {
    let proc = Proc::new();
    proc.process(700, "nginx", &[1001], OWN_NAMESPACE);
    proc.process(701, "nginx", &[1001], OWN_NAMESPACE);
    let collected = collect(&proc.root(), &steady(&[(700, 10), (701, 11)])).unwrap();
    let mut pids: Vec<_> = find(&collected, 22)
        .owners
        .iter()
        .map(|owner| owner.pid)
        .collect();
    pids.sort_unstable();
    assert_eq!(pids, [700, 701]);
}

#[test]
fn a_pid_reused_while_its_descriptors_are_read_is_never_attributed() {
    let proc = Proc::new();
    proc.process(700, "newcomer", &[1001], OWN_NAMESPACE);
    let reads: RefCell<VecDeque<Option<u64>>> =
        RefCell::new(VecDeque::from([Some(5_000), Some(6_000)]));
    let identity = |pid: u32| {
        assert_eq!(pid, 700);
        reads.borrow_mut().pop_front().flatten()
    };
    let collected = collect(&proc.root(), &identity).unwrap();
    assert!(find(&collected, 22).owners.is_empty());
    assert!(reads.borrow().is_empty());
}

#[test]
fn a_process_that_vanished_before_the_scan_owns_nothing() {
    let proc = Proc::new();
    proc.process(700, "gone", &[1001], OWN_NAMESPACE);
    let collected = collect(&proc.root(), &|_| None).unwrap();
    assert!(find(&collected, 22).owners.is_empty());
    assert!(collected.reasons.is_empty());
}

#[test]
fn an_unreadable_process_leaves_its_socket_without_an_owner_and_marks_the_picture_partial() {
    use std::os::unix::fs::PermissionsExt;
    let proc = Proc::new();
    proc.process(700, "root-daemon", &[1001], OWN_NAMESPACE);
    let fd_dir = proc.root().join("700/fd");
    fs::set_permissions(&fd_dir, fs::Permissions::from_mode(0o000)).unwrap();
    let readable = fs::read_dir(&fd_dir).is_ok();
    let collected = collect(&proc.root(), &steady(&[(700, 5_000)])).unwrap();
    fs::set_permissions(&fd_dir, fs::Permissions::from_mode(0o755)).unwrap();
    if readable {
        eprintln!("permissions are not enforced for this user");
        return;
    }
    assert!(find(&collected, 22).owners.is_empty());
    assert!(collected.reasons.contains(&PartialReason::Permission));
    assert_eq!(collected.uninspectable, Some(1));
}

#[test]
fn a_process_in_another_network_namespace_is_flagged_as_partial() {
    let proc = Proc::new();
    proc.process(700, "sshd", &[1001], OWN_NAMESPACE);
    proc.process(900, "containerized", &[], OTHER_NAMESPACE);
    let collected = collect(&proc.root(), &steady(&[(700, 5_000), (900, 7_000)])).unwrap();
    assert!(collected.reasons.contains(&PartialReason::OtherNamespace));
    assert_eq!(collected.uninspectable, Some(0));
    assert_eq!(find(&collected, 22).owners.len(), 1);
}

#[test]
fn a_missing_ipv4_table_is_unsupported_and_a_missing_ipv6_table_is_ignored() {
    let proc = Proc::new();
    fs::remove_file(proc.root().join("net/tcp6")).unwrap();
    assert!(collect(&proc.root(), &|_| None).is_ok());
    fs::remove_file(proc.root().join("net/tcp")).unwrap();
    assert_eq!(
        collect(&proc.root(), &|_| None).unwrap_err(),
        Unavailable(SourceStatus::Unsupported)
    );
}

#[cfg(target_os = "linux")]
#[test]
fn the_real_proc_lists_a_socket_this_test_listens_on() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let collected = collect(Path::new("/proc"), &crate::tasks::process_identity).unwrap();
    let found = collected
        .listeners
        .iter()
        .find(|entry| entry.port == port && entry.protocol == Protocol::Tcp)
        .expect("the bound socket must be listed");
    assert_eq!(found.address, "127.0.0.1");
    let own_pid = std::process::id();
    assert!(found.owners.iter().any(|owner| owner.pid == own_pid));
}
