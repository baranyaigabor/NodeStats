use super::Operation;
use crate::{
    platform::probe_runtime,
    policy::{Authority, Capability},
    workloads::{output, tool},
};
use serde_json::Value;
use std::time::Duration;

#[derive(Clone, Copy)]
pub(crate) enum Engine {
    DockerDesktop,
    DockerService,
    K3s,
}

impl Engine {
    pub(crate) fn configured(runtime: &str) -> Option<Self> {
        match runtime {
            "docker" => match std::env::var("NODESTATS_DOCKER_ENGINE").as_deref() {
                Ok("desktop") if cfg!(any(target_os = "macos", windows)) => {
                    Some(Self::DockerDesktop)
                }
                Ok("systemd") if cfg!(target_os = "linux") => Some(Self::DockerService),
                Err(std::env::VarError::NotPresent) if cfg!(any(target_os = "macos", windows)) => {
                    let docker = tool("docker")?;
                    let context = output(&docker, &["context", "show"])?;
                    (matches!(context.trim(), "desktop-linux" | "desktop-windows")
                        && crate::workloads::docker_is_local(&docker))
                    .then_some(Self::DockerDesktop)
                }
                _ => None,
            },
            "kubernetes" if cfg!(target_os = "linux") => {
                (std::env::var("NODESTATS_KUBERNETES_ENGINE").ok()?.as_str() == "k3s")
                    .then_some(Self::K3s)
            }
            _ => None,
        }
    }

    fn unit(self) -> Option<&'static str> {
        match self {
            Self::DockerDesktop => None,
            Self::DockerService => Some("docker.service"),
            Self::K3s => Some("k3s.service"),
        }
    }

    pub(crate) fn running(self) -> Option<bool> {
        if let Some(unit) = self.unit() {
            let state = output(
                &tool("systemctl")?,
                &["show", "-p", "LoadState", "-p", "ActiveState", unit],
            )?;
            if !state.lines().any(|line| line == "LoadState=loaded") {
                return None;
            }
            return match state
                .lines()
                .find_map(|line| line.strip_prefix("ActiveState="))?
            {
                "active" | "reloading" | "deactivating" => Some(true),
                "inactive" | "failed" | "activating" => Some(false),
                _ => None,
            };
        }

        let state: Value = serde_json::from_str(&output(
            &tool("docker")?,
            &["desktop", "status", "--format", "json"],
        )?)
        .ok()?;
        match state["Status"].as_str()? {
            "running" | "paused" | "stopping" => Some(true),
            "stopped" | "starting" => Some(false),
            _ => None,
        }
    }

    fn capability(self) -> Capability {
        match self {
            Self::DockerDesktop | Self::DockerService => Capability::DockerControl,
            Self::K3s => Capability::KubernetesControl,
        }
    }

    /// Starts, stops or restarts the engine after authorizing the capability once more.
    ///
    /// The engine is deliberately not probed for reachability here. A stopped engine has to stay
    /// startable, and [`Engine::running`] already refuses an engine whose state is unknown.
    pub(super) fn execute(self, operation: Operation, authority: &Authority) -> Option<Vec<u8>> {
        if let Err(denial) = authority.authorize(self.capability(), None, None) {
            eprintln!("Engine command refused: {denial}.");
            return None;
        }
        self.running()?;
        let verb = operation.verb()?;
        let timeout = Duration::from_secs(38);
        if let Some(unit) = self.unit() {
            let systemctl = tool("systemctl")?;
            let mut args = vec!["--no-ask-password", verb, unit];
            if matches!(self, Self::DockerService)
                && operation == Operation::Stop
                && output(&systemctl, &["show", "-p", "LoadState", "docker.socket"])
                    .is_some_and(|state| state.trim() == "LoadState=loaded")
            {
                args.push("docker.socket");
            }
            return probe_runtime(&systemctl, &args, timeout, false);
        }
        probe_runtime(
            &tool("docker")?,
            &["desktop", verb, "--timeout", "35"],
            timeout,
            false,
        )
    }
}
