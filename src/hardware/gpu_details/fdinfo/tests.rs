use super::*;

const AMD: &str = "pos:\t0\nflags:\t02100002\nmnt_id:\t26\nino:\t123\ndrm-driver:\tamdgpu\ndrm-client-id:\t7\ndrm-pdev:\t0000:03:00.0\npasid:\t32770\ndrm-memory-vram:\t1024 KiB\ndrm-memory-gtt: \t2 MiB\ndrm-memory-cpu:\t0 KiB\ndrm-engine-gfx:\t1000 ns\n";
const AMD_OTHER_CLIENT: &str = "drm-driver:\tamdgpu\ndrm-client-id:\t8\ndrm-pdev:\t0000:03:00.0\ndrm-memory-vram:\t1 MiB\ndrm-memory-gtt:\t0 KiB\n";
const INTEL: &str = "drm-driver:\ti915\ndrm-client-id:\t5\ndrm-pdev:\t0000:00:02.0\ndrm-total-system0:\t10 MiB\ndrm-total-local0:\t0 KiB\n";
const XE: &str = "drm-driver:\txe\ndrm-client-id:\t9\ndrm-pdev:\t0000:04:00.0\ndrm-total-vram0:\t12 MiB\ndrm-total-gtt:\t2 MiB\n";
const OLD_DRIVER: &str = "drm-driver:\tvc4\ndrm-client-id:\t1\n";
const NOT_DRM: &str = "pos:\t0\nflags:\t0100000\nmnt_id:\t14\n";

struct Proc {
    dir: tempfile::TempDir,
}

impl Proc {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
        }
    }

    fn fd(&self, pid: u32, fd: u32, text: &str) {
        let dir = self.dir.path().join(pid.to_string()).join("fdinfo");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(fd.to_string()), text).unwrap();
    }

    fn scan(&self, limits: Limits) -> Reading {
        scan(self.dir.path(), limits)
    }
}

fn limits() -> Limits {
    Limits {
        budget: Duration::from_secs(5),
        ..Limits::STANDARD
    }
}

#[test]
fn an_amd_client_reports_dedicated_and_shared_memory() {
    let entry = parse(AMD).unwrap();
    assert_eq!(entry.driver.as_deref(), Some("amdgpu"));
    assert_eq!(entry.pdev.as_deref(), Some("0000:03:00.0"));
    assert_eq!(entry.client, Some(7));
    assert_eq!(entry.dedicated_bytes, Some(1024 * 1024));
    assert_eq!(entry.shared_bytes, Some(2 * 1024 * 1024));
}

#[test]
fn intel_and_xe_keys_are_understood() {
    let intel = parse(INTEL).unwrap();
    assert_eq!(intel.dedicated_bytes, Some(0));
    assert_eq!(intel.shared_bytes, Some(10 * 1024 * 1024));
    let xe = parse(XE).unwrap();
    assert_eq!(xe.dedicated_bytes, Some(12 * 1024 * 1024));
    assert_eq!(xe.shared_bytes, Some(2 * 1024 * 1024));
}

#[test]
fn a_file_that_is_not_drm_is_ignored() {
    assert_eq!(parse(NOT_DRM), None);
    assert_eq!(parse(""), None);
}

#[test]
fn units_are_converted_and_unknown_units_are_rejected() {
    assert_eq!(bytes("12 MiB"), Some(12 * 1024 * 1024));
    assert_eq!(bytes("3 GiB"), Some(3 * 1024 * 1024 * 1024));
    assert_eq!(bytes("5"), Some(5));
    assert_eq!(bytes("7 B"), Some(7));
    assert_eq!(bytes("4 TiB"), None);
    assert_eq!(bytes("x"), None);
    assert_eq!(bytes(""), None);
    assert_eq!(bytes("99999999999999999999 GiB"), None);
    assert_eq!(bytes("18446744073709551615 GiB"), None);
}

#[test]
fn descriptors_of_one_client_are_counted_once_and_other_clients_add_up() {
    let proc = Proc::new();
    proc.fd(100, 5, AMD);
    proc.fd(100, 6, AMD);
    proc.fd(100, 7, AMD_OTHER_CLIENT);
    let reading = proc.scan(limits());
    let [process] = reading.processes.as_slice() else {
        panic!("one process expected");
    };
    assert_eq!(process.pid, 100);
    assert_eq!(process.adapter_id, "pci:0000:03:00.0");
    assert_eq!(process.dedicated_bytes, Some(2 * 1024 * 1024));
    assert_eq!(process.shared_bytes, Some(2 * 1024 * 1024));
    assert_eq!(process.memory_status, SourceStatus::Ok);
    assert_eq!(process.sources, ["fdinfo"]);
    assert_eq!(reading.state, SourceState::ok());
}

#[test]
fn processes_on_several_adapters_and_without_drm_are_separated() {
    let proc = Proc::new();
    proc.fd(10, 3, AMD);
    proc.fd(10, 4, INTEL);
    proc.fd(11, 3, NOT_DRM);
    proc.fd(12, 3, XE);
    let reading = proc.scan(limits());
    let keys: Vec<_> = reading
        .processes
        .iter()
        .map(|process| (process.pid, process.adapter_id.as_str()))
        .collect();
    assert_eq!(
        keys,
        [
            (12, "pci:0000:04:00.0"),
            (10, "pci:0000:00:02.0"),
            (10, "pci:0000:03:00.0"),
        ]
    );
}

#[test]
fn a_driver_without_memory_keys_is_listed_without_a_made_up_zero() {
    let proc = Proc::new();
    proc.fd(7, 3, OLD_DRIVER);
    let process = &proc.scan(limits()).processes[0];
    assert_eq!(process.adapter_id, "unknown");
    assert_eq!(process.dedicated_bytes, None);
    assert_eq!(process.shared_bytes, None);
    assert_eq!(process.memory_status, SourceStatus::Unsupported);
}

#[test]
fn entries_that_are_not_processes_and_vanished_processes_are_skipped() {
    let proc = Proc::new();
    proc.fd(10, 3, AMD);
    fs::create_dir_all(proc.dir.path().join("self")).unwrap();
    fs::create_dir_all(proc.dir.path().join("20")).unwrap();
    fs::write(proc.dir.path().join("cpuinfo"), "x").unwrap();
    let reading = proc.scan(limits());
    assert_eq!(reading.processes.len(), 1);
    assert_eq!(
        reading.state,
        SourceState::ok(),
        "a vanished process is not a refusal"
    );
}

#[test]
fn the_scan_is_cut_at_the_process_limit_and_the_report_at_its_own() {
    let proc = Proc::new();
    for pid in 1..=6 {
        proc.fd(pid, 3, AMD);
    }
    let cut = proc.scan(Limits {
        processes: 2,
        ..limits()
    });
    assert_eq!(cut.processes.len(), 2);
    assert_eq!(cut.state.status, SourceStatus::Ok);
    assert!(cut.state.reason.unwrap().contains("stopped after 2"));
    let trimmed = proc.scan(Limits {
        reported: 3,
        ..limits()
    });
    assert_eq!(trimmed.processes.len(), 3);
}

#[test]
fn the_heaviest_process_comes_first() {
    let proc = Proc::new();
    proc.fd(
        1,
        3,
        "drm-driver: x\ndrm-pdev: 0000:03:00.0\ndrm-memory-vram: 1 MiB\n",
    );
    proc.fd(
        2,
        3,
        "drm-driver: x\ndrm-pdev: 0000:03:00.0\ndrm-memory-vram: 9 MiB\n",
    );
    let pids: Vec<_> = proc
        .scan(limits())
        .processes
        .iter()
        .map(|p| p.pid)
        .collect();
    assert_eq!(pids, [2, 1]);
}

#[test]
fn a_missing_process_list_is_unsupported() {
    let reading = scan(Path::new("/definitely/not/a/proc"), limits());
    assert_eq!(reading.state.status, SourceStatus::Unsupported);
    assert!(reading.processes.is_empty());
}

#[cfg(unix)]
mod permissions {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn refuse(proc: &Proc, pid: u32) -> bool {
        let dir = proc.dir.path().join(pid.to_string()).join("fdinfo");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o000)).unwrap();
        fs::read_dir(&dir).is_err()
    }

    fn restore(proc: &Proc, pid: u32) {
        let dir = proc.dir.path().join(pid.to_string()).join("fdinfo");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn processes_of_other_accounts_are_counted_as_refused_and_the_rest_is_reported() {
        let proc = Proc::new();
        proc.fd(10, 3, AMD);
        proc.fd(11, 3, AMD);
        if !refuse(&proc, 11) {
            return;
        }
        let reading = proc.scan(limits());
        restore(&proc, 11);
        assert_eq!(reading.processes.len(), 1);
        assert_eq!(reading.state.status, SourceStatus::Ok);
        assert!(
            reading
                .state
                .reason
                .unwrap()
                .contains("1 processes are not readable")
        );
    }

    #[test]
    fn when_nothing_is_readable_the_source_is_denied() {
        let proc = Proc::new();
        proc.fd(10, 3, AMD);
        if !refuse(&proc, 10) {
            return;
        }
        let reading = proc.scan(limits());
        restore(&proc, 10);
        assert_eq!(reading.state.status, SourceStatus::Denied);
        assert!(reading.processes.is_empty());
    }
}
