use crate::{
    engine_access::Access,
    service_map::traffic::{
        model::{Attribution, Method, Source},
        netstat::{Netstat, count_established},
    },
};

const OUTPUT: &str = include_str!("../../fixtures/netstat_tcp.txt");

#[test]
fn only_established_tcp_rows_are_counted() {
    assert_eq!(count_established(OUTPUT), 6);
}

#[test]
fn text_without_connections_counts_nothing() {
    assert_eq!(count_established(""), 0);
    assert_eq!(
        count_established("Active Internet connections\nProto Recv-Q Send-Q\n"),
        0
    );
    assert_eq!(count_established("udp4 0 0 *.5353 *.* ESTABLISHED"), 0);
}

#[test]
fn the_netstat_source_cannot_attribute_connections_to_workloads() {
    let support = Netstat::system().support();
    assert_eq!(support.method, Method::Netstat);
    assert_eq!(support.attribution, Attribution::Unsupported);
}

#[test]
fn a_missing_netstat_is_unsupported() {
    let result = Netstat::with_program("/definitely/not/netstat").read(&[]);
    assert_eq!(result.unwrap_err(), Access::Unsupported);
}

#[cfg(unix)]
mod running {
    use super::*;
    use std::{fs, os::unix::fs::PermissionsExt, path::Path};

    fn script(directory: &Path, body: &str) -> String {
        let path = directory.join("netstat");
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path.to_str().unwrap().to_owned()
    }

    #[test]
    fn the_output_of_the_program_is_counted_as_host_connections() {
        let directory = tempfile::tempdir().unwrap();
        let program = script(
            directory.path(),
            "printf 'tcp4 0 0 10.0.0.1.1 10.0.0.2.2 ESTABLISHED\\ntcp4 0 0 10.0.0.1.3 10.0.0.2.4 ESTABLISHED\\n'",
        );
        let reading = Netstat::with_program(program).read(&[]).unwrap();
        assert_eq!(reading.host_connections, 2);
        assert!(reading.workloads.is_empty());
    }

    #[test]
    fn a_failing_program_is_unknown_never_zero() {
        let directory = tempfile::tempdir().unwrap();
        let program = script(directory.path(), "exit 3");
        let result = Netstat::with_program(program).read(&[]);
        assert_eq!(result.unwrap_err(), Access::Unknown);
    }
}
