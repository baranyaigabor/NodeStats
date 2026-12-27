//! One capability policy shared by every entry point.
//!
//! Sources, highest priority first: global read-only, command-line switches, environment,
//! `config.toml` in the state directory, `background-access.toml` next to it (the background agent
//! only), `desktop-settings.toml` and the defaults of the entry point. New capabilities are off by default. Read-only is sticky: once any source sets it,
//! no other source clears it.
//! A configuration that cannot be read or parsed fails closed, which forces read-only.

#[cfg(test)]
use crate::config;
use crate::{
    config::{ConfigState, FileConfig, Layers, Sampling},
    engines::{EngineKind, EngineState, Reachability, SystemReachability},
    hardware::power_devices::nut::NutSettings,
    network_config::NetworkSettings,
};
use ring::digest;
use serde::Serialize;
use std::{
    fmt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use time::OffsetDateTime;

const RELOAD_INTERVAL: Duration = Duration::from_secs(2);

/// An operation an administrator can allow or deny independently.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Capability {
    TaskManagement,
    WorkloadManagement,
    DockerControl,
    KubernetesControl,
    ProcessRead,
    ProcessKill,
    LogRead,
    Benchmark,
    /// Runs the sustained load test and the stability check, which load the machine far longer than
    /// the standard benchmark.
    Stress,
    Updater,
    Cleanup,
    RemoteExec,
    NetworkInventory,
    VpnInventory,
    AuditEvents,
    /// Reads the established TCP connections of the workloads to draw observed service map edges.
    TrafficSummary,
    /// Reads startup items and services (launchd, systemd, XDG autostart, Windows startup).
    StartupInventory,
    /// Lists what takes up the space of one volume, on request, in the desktop app only. It never writes to the
    /// volume and is not part of the control protocol, so the server does not learn of it.
    StorageScan,
    /// Changes user startup items and services (enable, disable, start, stop, restart).
    ServiceControl,
}

impl Capability {
    /// Whether the capability changes the machine. Read-only mode turns these off.
    pub(crate) const fn is_write(self) -> bool {
        match self {
            Self::ProcessKill
            | Self::DockerControl
            | Self::KubernetesControl
            | Self::Benchmark
            | Self::Stress
            | Self::Updater
            | Self::Cleanup
            | Self::ServiceControl
            | Self::RemoteExec => true,
            Self::TaskManagement
            | Self::WorkloadManagement
            | Self::ProcessRead
            | Self::LogRead
            | Self::NetworkInventory
            | Self::VpnInventory
            | Self::AuditEvents
            | Self::TrafficSummary
            | Self::StartupInventory
            | Self::StorageScan => false,
        }
    }

    /// The master switch that must also be granted before this capability can act.
    ///
    /// Process control rides on task management. Docker, Kubernetes and log access ride on
    /// workload management.
    pub(crate) const fn prerequisite(self) -> Option<Self> {
        match self {
            Self::ProcessRead | Self::ProcessKill => Some(Self::TaskManagement),
            Self::DockerControl | Self::KubernetesControl | Self::LogRead => {
                Some(Self::WorkloadManagement)
            }
            Self::TaskManagement
            | Self::WorkloadManagement
            | Self::Benchmark
            | Self::Stress
            | Self::Updater
            | Self::Cleanup
            | Self::ServiceControl
            | Self::RemoteExec
            | Self::NetworkInventory
            | Self::VpnInventory
            | Self::AuditEvents
            | Self::TrafficSummary
            | Self::StartupInventory
            | Self::StorageScan => None,
        }
    }

    /// The camel case name used on the wire and in logs.
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::TaskManagement => "taskManagement",
            Self::WorkloadManagement => "workloadManagement",
            Self::DockerControl => "dockerControl",
            Self::KubernetesControl => "kubernetesControl",
            Self::ProcessRead => "processRead",
            Self::ProcessKill => "processKill",
            Self::LogRead => "logRead",
            Self::Benchmark => "benchmark",
            Self::Stress => "stress",
            Self::Updater => "updater",
            Self::Cleanup => "cleanup",
            Self::ServiceControl => "serviceControl",
            Self::RemoteExec => "remoteExec",
            Self::NetworkInventory => "networkInventory",
            Self::VpnInventory => "vpnInventory",
            Self::AuditEvents => "auditEvents",
            Self::TrafficSummary => "trafficSummary",
            Self::StartupInventory => "startupInventory",
            Self::StorageScan => "storageScan",
        }
    }
}

/// The process that asks for a policy. Each entry point has its own defaults.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EntryPoint {
    /// The background agent and `nodestats run`: nothing is allowed until configured.
    Host,
    /// The desktop app on its own machine. The signed-in user already operates these controls, so
    /// the capabilities that existed before the policy keep working unless configuration denies them.
    DesktopLocal,
}

/// Command-line switches that feed the policy.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Flags {
    pub read_only: bool,
    pub allow_task_management: bool,
    pub allow_workload_management: bool,
}

impl Flags {
    /// The switches as a configuration layer.
    pub(crate) fn layer(self) -> FileConfig {
        FileConfig {
            read_only: self.read_only.then_some(true),
            allow_task_management: self.allow_task_management.then_some(true),
            allow_workload_management: self.allow_workload_management.then_some(true),
            ..FileConfig::default()
        }
    }
}

/// The boolean grant of every capability, in the shape of the `policy` object of the contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Grants {
    pub task_management: bool,
    pub workload_management: bool,
    pub docker_control: bool,
    pub kubernetes_control: bool,
    pub process_read: bool,
    pub process_kill: bool,
    pub log_read: bool,
    pub benchmark: bool,
    pub stress: bool,
    pub updater: bool,
    pub cleanup: bool,
    pub remote_exec: bool,
    pub network_inventory: bool,
    pub vpn_inventory: bool,
    pub audit_events: bool,
    pub traffic_summary: bool,
    pub startup_inventory: bool,
    /// Not sent to the server: the storage scan is a desktop-only feature, so it stays out of the capability
    /// report and out of the policy revision.
    #[serde(skip)]
    pub storage_scan: bool,
    pub service_control: bool,
}

impl Grants {
    fn for_entry(entry: EntryPoint) -> Self {
        match entry {
            EntryPoint::Host => Self::default(),
            EntryPoint::DesktopLocal => Self {
                task_management: true,
                workload_management: true,
                docker_control: true,
                kubernetes_control: true,
                process_read: true,
                process_kill: true,
                log_read: true,
                startup_inventory: true,
                storage_scan: true,
                ..Self::default()
            },
        }
    }

    /// Whether the capability is granted.
    pub(crate) fn get(&self, capability: Capability) -> bool {
        match capability {
            Capability::TaskManagement => self.task_management,
            Capability::WorkloadManagement => self.workload_management,
            Capability::DockerControl => self.docker_control,
            Capability::KubernetesControl => self.kubernetes_control,
            Capability::ProcessRead => self.process_read,
            Capability::ProcessKill => self.process_kill,
            Capability::LogRead => self.log_read,
            Capability::Benchmark => self.benchmark,
            Capability::Stress => self.stress,
            Capability::Updater => self.updater,
            Capability::Cleanup => self.cleanup,
            Capability::RemoteExec => self.remote_exec,
            Capability::NetworkInventory => self.network_inventory,
            Capability::VpnInventory => self.vpn_inventory,
            Capability::AuditEvents => self.audit_events,
            Capability::TrafficSummary => self.traffic_summary,
            Capability::StartupInventory => self.startup_inventory,
            Capability::StorageScan => self.storage_scan,
            Capability::ServiceControl => self.service_control,
        }
    }

    fn set(&mut self, capability: Capability, value: bool) {
        match capability {
            Capability::TaskManagement => self.task_management = value,
            Capability::WorkloadManagement => self.workload_management = value,
            Capability::DockerControl => self.docker_control = value,
            Capability::KubernetesControl => self.kubernetes_control = value,
            Capability::ProcessRead => self.process_read = value,
            Capability::ProcessKill => self.process_kill = value,
            Capability::LogRead => self.log_read = value,
            Capability::Benchmark => self.benchmark = value,
            Capability::Stress => self.stress = value,
            Capability::Updater => self.updater = value,
            Capability::Cleanup => self.cleanup = value,
            Capability::RemoteExec => self.remote_exec = value,
            Capability::NetworkInventory => self.network_inventory = value,
            Capability::VpnInventory => self.vpn_inventory = value,
            Capability::AuditEvents => self.audit_events = value,
            Capability::TrafficSummary => self.traffic_summary = value,
            Capability::StartupInventory => self.startup_inventory = value,
            Capability::StorageScan => self.storage_scan = value,
            Capability::ServiceControl => self.service_control = value,
        }
    }

    /// Applies one configuration layer.
    ///
    /// The two legacy switches expand to the capabilities they always meant. Specific keys of the
    /// same layer are applied afterwards, so `allow_workload_management = true` together with
    /// `allow_docker_control = false` leaves Docker control off.
    fn apply(&mut self, layer: &FileConfig) {
        if let Some(value) = layer.allow_task_management {
            self.set(Capability::TaskManagement, value);
            self.set(Capability::ProcessRead, value);
            self.set(Capability::ProcessKill, value);
        }
        if let Some(value) = layer.allow_workload_management {
            for capability in [
                Capability::WorkloadManagement,
                Capability::DockerControl,
                Capability::KubernetesControl,
                Capability::LogRead,
            ] {
                self.set(capability, value);
            }
        }
        for (capability, value) in [
            (Capability::DockerControl, layer.allow_docker_control),
            (Capability::KubernetesControl, layer.allow_k8s_control),
            (Capability::ProcessKill, layer.allow_process_kill),
            (Capability::LogRead, layer.allow_log_read),
            (Capability::Benchmark, layer.allow_benchmark),
            (Capability::Stress, layer.allow_stress),
            (Capability::Updater, layer.allow_updater),
            (Capability::Cleanup, layer.allow_cleanup),
            (Capability::NetworkInventory, layer.allow_network_inventory),
            (Capability::VpnInventory, layer.allow_vpn_inventory),
            (Capability::AuditEvents, layer.allow_audit_events),
            (Capability::TrafficSummary, layer.allow_traffic_summary),
            (Capability::StartupInventory, layer.allow_startup_inventory),
            (Capability::StorageScan, layer.allow_storage_scan),
            (Capability::ServiceControl, layer.allow_service_control),
        ] {
            if let Some(value) = value {
                self.set(capability, value);
            }
        }
    }
}

/// The resolved capability policy.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Policy {
    read_only: bool,
    grants: Grants,
    invalid: Option<String>,
}

impl Policy {
    /// Resolves the layers for one entry point.
    ///
    /// `env` carries the parsed environment or the reason it was malformed. A malformed layer or
    /// configuration file forces read-only so no write capability can come from a broken source.
    #[cfg(test)]
    pub(crate) fn resolve(
        entry: EntryPoint,
        file: &ConfigState,
        env: &Result<FileConfig, String>,
        flags: Flags,
    ) -> Self {
        let layers = Layers {
            overlay: ConfigState::Missing,
            background: ConfigState::Missing,
            file: file.clone(),
        };
        Self::resolve_layered(entry, &layers, env, flags)
    }

    /// Resolves the layers for one entry point, including the other files of the state directory.
    ///
    /// They rank below `config.toml`. A broken settings file of the app contributes nothing and the
    /// other layers stay valid.
    pub(crate) fn resolve_layered(
        entry: EntryPoint,
        layers: &Layers,
        env: &Result<FileConfig, String>,
        flags: Flags,
    ) -> Self {
        let mut grants = Grants::for_entry(entry);
        let mut read_only = false;
        let mut invalid = None;
        if let ConfigState::Loaded(layer) = &layers.overlay {
            grants.apply(layer);
            read_only |= layer.read_only == Some(true);
        }
        for state in [&layers.background, &layers.file] {
            match state {
                ConfigState::Missing => {}
                ConfigState::Loaded(layer) => {
                    grants.apply(layer);
                    read_only |= layer.read_only == Some(true);
                    reject_reserved(layer, &mut invalid);
                }
                ConfigState::Invalid(reason) => invalid = Some(reason.clone()),
            }
        }
        match env {
            Ok(layer) => {
                grants.apply(layer);
                read_only |= layer.read_only == Some(true);
                reject_reserved(layer, &mut invalid);
            }
            Err(reason) => invalid = invalid.or_else(|| Some(reason.clone())),
        }
        let flags = flags.layer();
        grants.apply(&flags);
        read_only |= flags.read_only == Some(true);
        grants.set(Capability::RemoteExec, false);
        // Reading logs is not a write, so read-only leaves it alone. A broken file may be the one that forbids it.
        if invalid.is_some() {
            grants.set(Capability::LogRead, false);
        }
        Self {
            read_only: read_only || invalid.is_some(),
            grants,
            invalid,
        }
    }

    /// Whether the policy grants the capability itself and read-only mode leaves it alone.
    pub(crate) fn permits(&self, capability: Capability) -> bool {
        self.grants.get(capability) && !(self.read_only && capability.is_write())
    }

    /// Whether the capability and its master switch are both permitted. Engine reachability is a
    /// separate question.
    pub(crate) fn allows(&self, capability: Capability) -> bool {
        self.permits(capability)
            && capability
                .prerequisite()
                .is_none_or(|master| self.permits(master))
    }

    /// Whether the global read-only override is active.
    pub(crate) fn read_only(&self) -> bool {
        self.read_only
    }

    /// The grants before the read-only override.
    pub(crate) fn grants(&self) -> &Grants {
        &self.grants
    }

    /// Why a source was rejected, when read-only is forced by a broken source.
    pub(crate) fn invalid_reason(&self) -> Option<&str> {
        self.invalid.as_deref()
    }

    /// The SHA-256 of the canonical policy as lower-case hex.
    pub(crate) fn revision(&self) -> String {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Canonical<'a> {
            read_only: bool,
            policy: &'a Grants,
        }
        let canonical = serde_json::to_vec(&Canonical {
            read_only: self.read_only,
            policy: &self.grants,
        })
        .unwrap_or_default();
        digest::digest(&digest::SHA256, &canonical)
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }
}

fn reject_reserved(layer: &FileConfig, invalid: &mut Option<String>) {
    if layer.allow_remote_exec == Some(true) && invalid.is_none() {
        *invalid = Some("allow_remote_exec is reserved and cannot be enabled".into());
    }
}

/// Why a command was refused at execution time.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Denial {
    /// Read-only mode blocks a write capability.
    ReadOnly(Capability),
    /// The policy does not grant the capability.
    NotGranted(Capability),
    /// The command passed its own expiry.
    Expired,
    /// The state the command targets is older than the allowed window.
    StaleState,
    /// The engine behind the capability cannot be used.
    EngineUnreachable(EngineKind, EngineState),
}

impl fmt::Display for Denial {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ReadOnly(capability) => {
                write!(
                    formatter,
                    "{} is blocked by read-only mode",
                    capability.name()
                )
            }
            Self::NotGranted(capability) => {
                write!(
                    formatter,
                    "{} is not granted by the policy",
                    capability.name()
                )
            }
            Self::Expired => formatter.write_str("the command expired"),
            Self::StaleState => formatter.write_str("the targeted state is stale"),
            Self::EngineUnreachable(kind, state) => {
                write!(formatter, "the {} engine is {state:?}", kind.name())
            }
        }
    }
}

struct Cached {
    policy: Arc<Policy>,
    sampling: Sampling,
    network: Arc<NetworkSettings>,
    nut: Option<NutSettings>,
    loaded_at: Instant,
    logged: Option<String>,
    logged_overlay: Option<String>,
}

/// A live view of the policy that follows `config.toml` changes.
pub(crate) struct PolicyHandle {
    entry: EntryPoint,
    state_dir: Option<PathBuf>,
    env: Result<FileConfig, String>,
    flags: Flags,
    cached: Mutex<Cached>,
}

impl PolicyHandle {
    /// Loads the policy for `entry`. `lookup` reads environment variables.
    ///
    /// Without a state directory there is no `config.toml` and the defaults apply.
    pub(crate) fn load(
        entry: EntryPoint,
        state_dir: Option<PathBuf>,
        flags: Flags,
        lookup: &dyn Fn(&str) -> Option<String>,
    ) -> Arc<Self> {
        let env = FileConfig::from_env(lookup);
        let layers = read_layers(state_dir.as_deref(), entry);
        let file = layers.merged();
        let sampling = Sampling::resolve(&file, &env);
        let network = Arc::new(NetworkSettings::resolve(&file));
        let nut = NutSettings::resolve(&file, &env);
        let policy = Arc::new(Policy::resolve_layered(entry, &layers, &env, flags));
        let mut logged = None;
        let mut logged_overlay = None;
        log_invalid(&policy, &mut logged);
        log_invalid_overlay(&layers.overlay, &mut logged_overlay);
        Arc::new(Self {
            entry,
            state_dir,
            env,
            flags,
            cached: Mutex::new(Cached {
                policy,
                sampling,
                network,
                nut,
                loaded_at: Instant::now(),
                logged,
                logged_overlay,
            }),
        })
    }

    /// The entry point whose defaults this policy handle resolves.
    pub(crate) fn entry_point(&self) -> EntryPoint {
        self.entry
    }

    /// The state directory the policy and the agent's own files live in, when there is one.
    pub(crate) fn state_dir(&self) -> Option<&Path> {
        self.state_dir.as_deref()
    }

    /// The policy, re-read from disk when the cached copy is older than a couple of seconds.
    pub(crate) fn current(&self) -> Arc<Policy> {
        let mut cached = self.cached.lock().unwrap();
        if cached.loaded_at.elapsed() >= RELOAD_INTERVAL {
            self.reload(&mut cached);
        }
        Arc::clone(&cached.policy)
    }

    /// The tier cadences and the S.M.A.R.T. opt-in, re-read together with the policy.
    pub(crate) fn sampling(&self) -> Sampling {
        let mut cached = self.cached.lock().unwrap();
        if cached.loaded_at.elapsed() >= RELOAD_INTERVAL {
            self.reload(&mut cached);
        }
        cached.sampling
    }

    /// The validated settings of the network sections, re-read together with the policy.
    pub(crate) fn network(&self) -> Arc<NetworkSettings> {
        let mut cached = self.cached.lock().unwrap();
        if cached.loaded_at.elapsed() >= RELOAD_INTERVAL {
            self.reload(&mut cached);
        }
        Arc::clone(&cached.network)
    }

    /// The opt-in NUT server settings, re-read together with the policy.
    pub(crate) fn nut(&self) -> Option<NutSettings> {
        let mut cached = self.cached.lock().unwrap();
        if cached.loaded_at.elapsed() >= RELOAD_INTERVAL {
            self.reload(&mut cached);
        }
        cached.nut.clone()
    }

    /// The policy, re-read from disk right now. Execution paths use this one.
    pub(crate) fn fresh(&self) -> Arc<Policy> {
        let mut cached = self.cached.lock().unwrap();
        self.reload(&mut cached);
        Arc::clone(&cached.policy)
    }

    /// Whether the cached policy allows the capability together with its master switch.
    pub(crate) fn allows(&self, capability: Capability) -> bool {
        self.current().allows(capability)
    }

    fn reload(&self, cached: &mut Cached) {
        let layers = read_layers(self.state_dir.as_deref(), self.entry);
        let file = layers.merged();
        let policy = Policy::resolve_layered(self.entry, &layers, &self.env, self.flags);
        log_invalid(&policy, &mut cached.logged);
        log_invalid_overlay(&layers.overlay, &mut cached.logged_overlay);
        cached.sampling = Sampling::resolve(&file, &self.env);
        cached.network = Arc::new(NetworkSettings::resolve(&file));
        cached.nut = NutSettings::resolve(&file, &self.env);
        cached.policy = Arc::new(policy);
        cached.loaded_at = Instant::now();
    }
}

fn read_layers(state_dir: Option<&Path>, entry: EntryPoint) -> Layers {
    state_dir.map_or(
        Layers {
            overlay: ConfigState::Missing,
            background: ConfigState::Missing,
            file: ConfigState::Missing,
        },
        |dir| Layers::load_for(dir, entry),
    )
}

fn log_invalid_overlay(overlay: &ConfigState, logged: &mut Option<String>) {
    let reason = match overlay {
        ConfigState::Invalid(reason) => Some(reason.clone()),
        ConfigState::Missing | ConfigState::Loaded(_) => None,
    };
    if reason != *logged {
        if let Some(reason) = &reason {
            eprintln!("The desktop settings are ignored: {reason}.");
        } else if logged.is_some() {
            eprintln!("The desktop settings are valid again.");
        }
        *logged = reason;
    }
}

fn log_invalid(policy: &Policy, logged: &mut Option<String>) {
    let reason = policy.invalid_reason().map(str::to_owned);
    if reason != *logged {
        if let Some(reason) = &reason {
            eprintln!("Write capabilities are disabled: {reason}.");
        } else if logged.is_some() {
            eprintln!("The configuration is valid again.");
        }
        *logged = reason;
    }
}

/// The ages and limits that decide whether a command still acts on current state.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Freshness {
    pub state_age: Duration,
    pub max_state_age: Duration,
}

/// Everything an execution path needs to authorize a command again at the last moment.
pub(crate) struct Authority<'a> {
    pub policy: &'a PolicyHandle,
    pub reachability: &'a dyn Reachability,
    pub freshness: Freshness,
}

impl<'a> Authority<'a> {
    /// An authority that probes the real engines of this machine.
    pub(crate) fn system(
        policy: &'a PolicyHandle,
        state_age: Duration,
        max_state_age: Duration,
    ) -> Self {
        Self {
            policy,
            reachability: &SystemReachability,
            freshness: Freshness {
                state_age,
                max_state_age,
            },
        }
    }
}

impl Authority<'_> {
    /// Checks the freshly loaded policy for `capability` and its master switch, the command
    /// expiry, the age of the targeted state and, when `engine` is given, a live probe of that
    /// engine.
    pub(crate) fn authorize(
        &self,
        capability: Capability,
        engine: Option<EngineKind>,
        expires_at: Option<OffsetDateTime>,
    ) -> Result<(), Denial> {
        let policy = self.policy.fresh();
        for required in std::iter::once(capability).chain(capability.prerequisite()) {
            if !policy.grants().get(required) {
                return Err(Denial::NotGranted(required));
            }
            if !policy.permits(required) {
                return Err(Denial::ReadOnly(required));
            }
        }
        if expires_at.is_some_and(|deadline| deadline <= OffsetDateTime::now_utc()) {
            return Err(Denial::Expired);
        }
        if self.freshness.state_age > self.freshness.max_state_age {
            return Err(Denial::StaleState);
        }
        if let Some(kind) = engine {
            let state = self.reachability.state(kind);
            if state != EngineState::Available {
                return Err(Denial::EngineUnreachable(kind, state));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    /// A policy handle over an empty state directory, kept alive with its directory.
    pub(crate) fn handle(
        entry: EntryPoint,
        flags: Flags,
    ) -> (tempfile::TempDir, Arc<PolicyHandle>) {
        let dir = tempfile::tempdir().unwrap();
        let handle = PolicyHandle::load(entry, Some(dir.path().to_path_buf()), flags, &|_| None);
        (dir, handle)
    }
}

#[cfg(test)]
mod overlay_tests;
#[cfg(test)]
mod tests;
