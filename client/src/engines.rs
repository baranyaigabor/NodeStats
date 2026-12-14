//! Reachability of the engines that write capabilities act on.
//!
//! A capability the policy allows is only usable when the engine behind it can really be reached.
//! The states stay distinct: `unknown` means nothing was probed yet, `unavailable` means the engine
//! is absent or stopped, and `denied` means it exists but this account may not use it.

use crate::{
    scheduler::{Context, Provider, Reading},
    tasks,
    workloads::{docker_endpoint, local_kube_server, tool},
};
use serde::Serialize;
use std::path::PathBuf;

/// An engine a capability depends on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum EngineKind {
    Docker,
    Kubernetes,
    Processes,
}

impl EngineKind {
    /// The lower-case name used in logs.
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Docker => "docker",
            Self::Kubernetes => "kubernetes",
            Self::Processes => "processes",
        }
    }
}

/// How far an engine can be used by this agent.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum EngineState {
    Available,
    Unavailable,
    Denied,
    #[default]
    Unknown,
}

/// The reachability of every engine, in the shape of the `engines` object of the contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub(crate) struct Engines {
    pub docker: EngineState,
    pub kubernetes: EngineState,
    pub processes: EngineState,
}

impl Engines {
    /// The state of one engine.
    pub(crate) fn get(&self, kind: EngineKind) -> EngineState {
        match kind {
            EngineKind::Docker => self.docker,
            EngineKind::Kubernetes => self.kubernetes,
            EngineKind::Processes => self.processes,
        }
    }
}

/// Answers whether an engine can be reached right now.
pub(crate) trait Reachability {
    /// Probes `kind` and returns its current state.
    fn state(&self, kind: EngineKind) -> EngineState;
}

/// A fixed answer for every engine, for tests.
#[cfg(test)]
pub(crate) struct FixedReachability(pub EngineState);

#[cfg(test)]
impl Reachability for FixedReachability {
    fn state(&self, _: EngineKind) -> EngineState {
        self.0
    }
}

/// Probes the real engines of this machine.
pub(crate) struct SystemReachability;

impl Reachability for SystemReachability {
    fn state(&self, kind: EngineKind) -> EngineState {
        probe(kind)
    }
}

/// Probes one engine.
pub(crate) fn probe(kind: EngineKind) -> EngineState {
    match kind {
        EngineKind::Docker => docker_state(),
        EngineKind::Kubernetes => kubernetes_state(),
        EngineKind::Processes => processes_state(),
    }
}

/// The section name used in the sample.
pub(crate) const SECTION: &str = "engines";

/// Probes every engine on the medium tier, so a slow CLI only delays its own section.
pub(crate) struct EngineProbe;

impl Provider for EngineProbe {
    type Output = Engines;

    fn collect(&mut self, _context: &Context) -> Engines {
        probe_all()
    }
}

/// The engines of a reading. An engine that was never probed or aged out is `unknown`.
pub(crate) fn current(reading: &Reading<Engines>) -> Engines {
    reading.value.as_deref().copied().unwrap_or_default()
}

/// Probes every engine.
pub(crate) fn probe_all() -> Engines {
    Engines {
        docker: probe(EngineKind::Docker),
        kubernetes: probe(EngineKind::Kubernetes),
        processes: probe(EngineKind::Processes),
    }
}

fn docker_state() -> EngineState {
    let Some(cli) = tool("docker") else {
        return EngineState::Unavailable;
    };
    match docker_endpoint(&cli) {
        Some(endpoint) => endpoint_state(&endpoint),
        None => EngineState::Unavailable,
    }
}

fn kubernetes_state() -> EngineState {
    match tool("kubectl") {
        Some(cli) if local_kube_server(&cli).is_some() => EngineState::Available,
        _ => EngineState::Unavailable,
    }
}

fn processes_state() -> EngineState {
    process_control_state(
        matches!(crate::platform_name(), "linux" | "macos" | "windows"),
        tasks::can_signal(),
    )
}

/// Process control needs a native host and an account that may signal its own processes.
pub(crate) fn process_control_state(native_host: bool, can_signal: bool) -> EngineState {
    match (native_host, can_signal) {
        (false, _) => EngineState::Unavailable,
        (true, true) => EngineState::Available,
        (true, false) => EngineState::Denied,
    }
}

/// The socket or pipe path named by a local Docker endpoint for the current platform.
pub(crate) fn endpoint_path(endpoint: &str) -> Option<PathBuf> {
    if cfg!(windows) {
        endpoint
            .strip_prefix("npipe:////./pipe/")
            .map(|name| PathBuf::from(format!(r"\\.\pipe\{name}")))
    } else {
        endpoint.strip_prefix("unix://").map(PathBuf::from)
    }
}

/// Connects to a local Docker endpoint without sending anything.
pub(crate) fn endpoint_state(endpoint: &str) -> EngineState {
    let Some(path) = endpoint_path(endpoint) else {
        return EngineState::Unavailable;
    };
    connection_state(&path)
}

#[cfg(unix)]
fn connection_state(path: &std::path::Path) -> EngineState {
    use std::{io::ErrorKind, os::unix::net::UnixStream};
    match UnixStream::connect(path) {
        Ok(_) => EngineState::Available,
        Err(error) if error.kind() == ErrorKind::PermissionDenied => EngineState::Denied,
        Err(_) => EngineState::Unavailable,
    }
}

#[cfg(windows)]
fn connection_state(path: &std::path::Path) -> EngineState {
    use std::{fs::OpenOptions, io::ErrorKind};
    match OpenOptions::new().read(true).write(true).open(path) {
        Ok(_) => EngineState::Available,
        Err(error) if error.kind() == ErrorKind::PermissionDenied => EngineState::Denied,
        Err(_) => EngineState::Unavailable,
    }
}

#[cfg(not(any(unix, windows)))]
fn connection_state(_: &std::path::Path) -> EngineState {
    EngineState::Unavailable
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::{SectionReport, Status, Tier};
    use std::sync::Arc;

    fn reading(status: Status, value: Option<Engines>) -> Reading<Engines> {
        Reading {
            value: value.map(Arc::new),
            report: SectionReport {
                tier: Tier::Medium,
                status,
                collected_at: None,
                partial: false,
                interval_ms: 10_000,
            },
        }
    }

    #[test]
    fn engines_that_were_never_probed_or_aged_out_are_unknown() {
        let probed = Engines {
            docker: EngineState::Available,
            kubernetes: EngineState::Denied,
            processes: EngineState::Unavailable,
        };
        assert_eq!(current(&reading(Status::Ok, Some(probed))), probed);
        assert_eq!(current(&reading(Status::Stale, Some(probed))), probed);
        assert_eq!(current(&reading(Status::Stale, None)), Engines::default());
        assert_eq!(current(&reading(Status::Unknown, None)), Engines::default());
        assert_eq!(Engines::default().docker, EngineState::Unknown);
    }

    #[test]
    fn process_control_distinguishes_container_denied_and_available() {
        assert_eq!(process_control_state(false, true), EngineState::Unavailable);
        assert_eq!(process_control_state(true, false), EngineState::Denied);
        assert_eq!(process_control_state(true, true), EngineState::Available);
    }

    #[test]
    fn serializes_states_in_lower_case_in_contract_order() {
        let engines = Engines {
            docker: EngineState::Available,
            kubernetes: EngineState::Unavailable,
            processes: EngineState::Denied,
        };
        assert_eq!(
            serde_json::to_string(&engines).unwrap(),
            r#"{"docker":"available","kubernetes":"unavailable","processes":"denied"}"#
        );
        assert_eq!(
            serde_json::to_string(&Engines::default()).unwrap(),
            r#"{"docker":"unknown","kubernetes":"unknown","processes":"unknown"}"#
        );
    }

    #[test]
    fn reads_each_engine_by_kind() {
        let engines = Engines {
            docker: EngineState::Denied,
            kubernetes: EngineState::Available,
            processes: EngineState::Unknown,
        };
        assert_eq!(engines.get(EngineKind::Docker), EngineState::Denied);
        assert_eq!(engines.get(EngineKind::Kubernetes), EngineState::Available);
        assert_eq!(engines.get(EngineKind::Processes), EngineState::Unknown);
    }

    #[cfg(unix)]
    #[test]
    fn local_socket_is_available_missing_is_unavailable_and_remote_is_ignored() {
        use std::os::unix::net::UnixListener;
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("docker.sock");
        let _listener = UnixListener::bind(&socket).unwrap();
        let endpoint = format!("unix://{}", socket.display());
        assert_eq!(endpoint_state(&endpoint), EngineState::Available);

        let missing = format!("unix://{}", dir.path().join("none.sock").display());
        assert_eq!(endpoint_state(&missing), EngineState::Unavailable);
        assert_eq!(
            endpoint_state("tcp://203.0.113.9:2375"),
            EngineState::Unavailable
        );
        assert_eq!(
            endpoint_state("npipe:////./pipe/docker_engine"),
            EngineState::Unavailable
        );
    }

    #[cfg(unix)]
    #[test]
    fn socket_without_permission_is_denied() {
        use std::os::unix::{fs::PermissionsExt, net::UnixListener};
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("docker.sock");
        let _listener = UnixListener::bind(&socket).unwrap();
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o000)).unwrap();
        let endpoint = format!("unix://{}", socket.display());
        assert_eq!(endpoint_state(&endpoint), EngineState::Denied);
    }
}
