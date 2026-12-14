use crate::{
    engine_access::Access,
    service_map::traffic::{
        macos::{Macos, count_lsof, count_netstat},
        model::{Attribution, Method, Source},
    },
};

const NETSTAT_OUTPUT: &str = include_str!("../../fixtures/netstat_tcp.txt");
const LSOF_OUTPUT: &str = include_str!("../../fixtures/lsof_tcp.txt");

#[test]
fn only_established_tcp_rows_are_counted_from_netstat() {
    assert_eq!(count_netstat(NETSTAT_OUTPUT), 6);
}

#[test]
fn text_without_connections_counts_nothing_from_netstat() {
    assert_eq!(count_netstat(""), 0);
    assert_eq!(
        count_netstat("Active Internet connections\nProto Recv-Q Send-Q\n"),
        0
    );
    assert_eq!(count_netstat("udp4 0 0 *.5353 *.* ESTABLISHED"), 0);
}

#[test]
fn lsof_counts_every_connection_once_and_skips_listeners() {
    assert_eq!(count_lsof(LSOF_OUTPUT), 5);
}

#[test]
fn text_without_connections_counts_nothing_from_lsof() {
    assert_eq!(count_lsof(""), 0);
    assert_eq!(count_lsof("p1\nf3\nn*:22\n"), 0);
}

#[test]
fn the_macos_source_cannot_attribute_connections_to_workloads() {
    let support = Macos::system().support();
    assert_eq!(support.method, Method::Netstat);
    assert_eq!(support.attribution, Attribution::Unsupported);
}

#[test]
fn missing_programs_are_unsupported() {
    let result = Macos::with_programs("/definitely/not/netstat", "/definitely/not/lsof").read(&[]);
    assert_eq!(result.unwrap_err(), Access::Unsupported);
}

#[cfg(unix)]
mod running {
    use super::*;
    use std::{fs, os::unix::fs::PermissionsExt, path::Path};

    const TWO_CONNECTIONS: &str = "printf 'tcp4 0 0 10.0.0.1.1 10.0.0.2.2 ESTABLISHED\\ntcp4 0 0 10.0.0.1.3 10.0.0.2.4 ESTABLISHED\\n'";
    const HIDDEN_TABLE: &str = "exit 0";
    const THREE_CONNECTIONS: &str = "printf 'p1\\nf1\\nn10.0.0.1:1->10.0.0.2:2\\nf2\\nn10.0.0.1:3->10.0.0.2:4\\nf3\\nn10.0.0.1:5->10.0.0.2:6\\n'";
    const NOTHING_FOUND: &str = "exit 1";
    const FAILING: &str = "exit 3";

    fn script(directory: &Path, name: &str, body: &str) -> String {
        let path = directory.join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path.to_str().unwrap().to_owned()
    }

    fn read(
        netstat: &str,
        lsof: &str,
    ) -> Result<crate::service_map::traffic::model::Reading, Access> {
        let directory = tempfile::tempdir().unwrap();
        Macos::with_programs(
            script(directory.path(), "netstat", netstat),
            script(directory.path(), "lsof", lsof),
        )
        .read(&[])
    }

    #[test]
    fn netstat_is_preferred_when_it_shows_connections() {
        let reading = read(TWO_CONNECTIONS, THREE_CONNECTIONS).unwrap();
        assert_eq!(reading.host_connections, 2);
        assert_eq!(reading.method, Some(Method::Netstat));
        assert!(reading.workloads.is_empty());
    }

    #[test]
    fn lsof_answers_when_netstat_shows_an_empty_table() {
        let reading = read(HIDDEN_TABLE, THREE_CONNECTIONS).unwrap();
        assert_eq!(reading.host_connections, 3);
        assert_eq!(reading.method, Some(Method::Lsof));
    }

    #[test]
    fn lsof_answers_when_netstat_fails() {
        let reading = read(FAILING, THREE_CONNECTIONS).unwrap();
        assert_eq!(reading.host_connections, 3);
        assert_eq!(reading.method, Some(Method::Lsof));
    }

    #[test]
    fn no_connections_anywhere_is_zero_not_unknown() {
        let reading = read(HIDDEN_TABLE, NOTHING_FOUND).unwrap();
        assert_eq!(reading.host_connections, 0);
        assert_eq!(reading.method, Some(Method::Lsof));
    }

    #[test]
    fn an_empty_table_stays_zero_when_lsof_fails() {
        let reading = read(HIDDEN_TABLE, FAILING).unwrap();
        assert_eq!(reading.host_connections, 0);
        assert_eq!(reading.method, Some(Method::Netstat));
    }

    #[test]
    fn failing_programs_are_unknown_never_zero() {
        assert_eq!(read(FAILING, FAILING).unwrap_err(), Access::Unknown);
    }
}
