//! The agent side of the control channel.
//!
//! The channel is one outbound WebSocket to `/api/monitor/control` (protocol version 1, see
//! `docs/spec/control-protocol.md`). Over it the server delivers commands with low latency and the
//! agent reports acknowledgements, results and its capabilities. It never replaces the HTTP ingest
//! path: when the channel is down, switched off or unsupported by the server, commands keep
//! arriving in the responses of the sample uploads, and a command that ran over one path is never
//! executed again over the other because both consult the same [`Ledger`].
//!
//! # Layout
//!
//! - [`wire`] defines the messages, [`transport`] opens the socket, [`session`] runs one
//!   connection and [`manager`] reconnects with backoff.
//! - [`ledger`] remembers commands for deduplication, resume and replay, [`dispatch`] applies the
//!   protocol rules and runs executors on worker threads.
//! - [`executor`] is the extension point: later packages register their own
//!   [`CommandExecutor`](executor::CommandExecutor) in [`standard_registry`]. The executors of
//!   this package are in [`executors`].
//! - [`log_stream`] serves the read-only log streams of `logStream.v1`.
//! - [`capability_feed`] reports the policy and engine reachability, [`inventory`] hands the
//!   workload inventory of the sampling loop to the workload executors.

mod backoff;
mod capability_feed;
mod denial;
mod dispatch;
mod executor;
mod executors;
mod inventory;
mod ledger;
mod local_benchmark;
mod log_stream;
mod manager;
mod outcome;
mod payload;
mod send_budget;
mod server_clock;
mod session;
mod stop;
mod transport;
mod tuning;
mod wire;

pub(crate) use self::executors::cleanup::local as local_cleanup;
pub(crate) use self::inventory::is_inventory_key;
pub(crate) use self::local_benchmark::{LocalBenchmark, busy as local_benchmark_busy};
pub(crate) use self::log_stream::{LOCAL_LOG_FEATURE, LocalLogCommand, LocalLogs};
use self::{
    backoff::SystemJitter,
    capability_feed::{CapabilitySource, LiveCapabilities},
    dispatch::Dispatcher,
    executor::ExecutorRegistry,
    executors::{
        Gate,
        benchmark::{LocalMeasure, Measure, RunBenchmark},
        cancel_benchmark::{ActiveRuns, CancelBenchmark},
        cleanup::{Cleanup, DockerCleaner},
        process::{ProcessAction, ProcessForceQuit},
        process_details::ProcessDetails,
        startup::StartupItemActionExecutor,
        update::{BuildJob, SelfUpdate, UpdateJob},
        workload::{WorkloadAction, WorkloadLogs},
    },
    inventory::WorkloadInventory,
    ledger::{Ledger, Store},
    log_stream::{DockerLogs, LogOpener},
    manager::Manager,
    session::{EnabledSwitch, Environment},
    stop::StopSignal,
    transport::{AccessHeaders, Secret, Target},
    tuning::Tuning,
};

use crate::{
    benchmark::ChannelLink,
    config::{self, ConfigState, FileConfig},
    engines::Engines,
    policy::PolicyHandle,
    scheduler::Handle,
};
use serde_json::Value;
use std::{
    io,
    path::{Path, PathBuf},
    sync::Arc,
    thread::{self, JoinHandle},
};

/// How many commands the ledger remembers. Commands that still run are never forgotten.
pub(crate) const LEDGER_CAPACITY: usize = 256;

const THREAD_NAME: &str = "nodestats-control";

/// The service credentials of the Cloudflare Access application in front of the server.
#[derive(Clone)]
pub(crate) struct AccessCredentials {
    pub(crate) client_id: String,
    pub(crate) client_secret: String,
}

/// What the agent knows about its server and itself when it starts the channel.
pub(crate) struct Settings {
    /// The server origin, such as `https://nodestats.example` or `http://localhost:8081`.
    pub(crate) server: String,
    /// The node credential. It is only sent in the `Authorization` header of the upgrade request.
    pub(crate) token: String,
    /// The Cloudflare Access credentials, sent only when the server uses them for HTTP too.
    pub(crate) access: Option<AccessCredentials>,
    /// Whether the agent runs on a host and not inside a container.
    pub(crate) host: bool,
    /// The state directory that holds `config.toml` and the ledger of the commands.
    pub(crate) state_dir: PathBuf,
    /// Whether a service supervisor starts the agent again when it exits, which an update needs.
    pub(crate) managed: bool,
    /// Whether the agent runs for the desktop app, which updates itself.
    pub(crate) desktop: bool,
}

/// A running control channel. Dropping it closes the connection and joins its thread.
pub(crate) struct ControlChannel {
    stop: StopSignal,
    thread: Option<JoinHandle<()>>,
    ledger: Arc<Ledger>,
    inventory: Arc<WorkloadInventory>,
}

impl ControlChannel {
    /// Starts the channel on its own thread, or returns `None` when the settings are unusable or
    /// the thread cannot start. The agent then works over HTTP alone.
    pub(crate) fn start(
        settings: Settings,
        policy: Arc<PolicyHandle>,
        engines: Handle<Engines>,
    ) -> Option<Self> {
        let access = settings.access.map(|access| AccessHeaders {
            client_id: access.client_id,
            client_secret: Secret::new(access.client_secret),
        });
        let target = match Target::new(&settings.server, Secret::new(settings.token), access) {
            Ok(target) => target,
            Err(error) => {
                eprintln!("Control channel not started: {error}.");
                return None;
            }
        };
        let inventory = Arc::new(WorkloadInventory::new());
        let link = ChannelLink::default();
        let gate = Gate::system(Arc::clone(&policy), settings.host);
        let logs: Arc<dyn LogOpener> =
            Arc::new(DockerLogs::new(gate.clone(), Arc::clone(&inventory)));
        let registry = standard_registry(
            gate,
            &inventory,
            BuildJob::new(
                settings.state_dir.clone(),
                settings.managed,
                settings.desktop,
            ),
            LocalMeasure::new(settings.state_dir.clone()).with_channel(link.clone()),
        );
        let state_dir = settings.state_dir;
        let parts = Parts {
            target,
            registry,
            ledger: Ledger::persistent(LEDGER_CAPACITY, Store::in_directory(&state_dir)),
            capabilities: Arc::new(LiveCapabilities::new(policy, engines)),
            tuning: Tuning::default(),
            enabled: config_switch(state_dir),
            logs: Some(logs),
            inventory,
            link,
        };
        match spawn(parts) {
            Ok(channel) => Some(channel),
            Err(error) => {
                eprintln!("Control channel not started: {error}.");
                None
            }
        }
    }

    /// Hands the inventory rows of the newest sample to the workload executors.
    ///
    /// `metrics` are the metric objects of the sample. Only the workload presence and control rows
    /// are kept.
    pub(crate) fn publish_inventory(&self, metrics: impl IntoIterator<Item = Value>) {
        let rows = metrics
            .into_iter()
            .filter(|metric| metric["key"].as_str().is_some_and(is_inventory_key))
            .collect();
        self.inventory.publish(rows);
    }

    /// Whether a command with this id already arrived over the channel.
    ///
    /// The HTTP path asks before it executes a command, so one command never runs twice.
    pub(crate) fn has_handled(&self, command_id: &str) -> bool {
        self.ledger.has_id(command_id)
    }
}

impl Drop for ControlChannel {
    fn drop(&mut self) {
        self.stop.trigger();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// The pieces of a channel. [`ControlChannel::start`] fills them for the real agent, tests fill
/// them with fakes.
struct Parts {
    target: Target,
    registry: ExecutorRegistry,
    ledger: Ledger,
    capabilities: Arc<dyn CapabilitySource>,
    tuning: Tuning,
    enabled: EnabledSwitch,
    logs: Option<Arc<dyn LogOpener>>,
    inventory: Arc<WorkloadInventory>,
    link: ChannelLink,
}

fn spawn(parts: Parts) -> io::Result<ControlChannel> {
    let ledger = Arc::new(parts.ledger);
    let stop = StopSignal::new();
    let environment = Environment {
        dispatcher: Dispatcher::new(Arc::clone(&ledger), Arc::new(parts.registry)),
        ledger: Arc::clone(&ledger),
        capabilities: parts.capabilities,
        tuning: parts.tuning,
        stop: stop.clone(),
        enabled: parts.enabled,
        logs: parts.logs,
        link: parts.link,
    };
    eprintln!(
        "Control channel starting for {} (commands: {}).",
        parts.target.display_url(),
        environment.dispatcher.kinds().join(", ")
    );
    environment.dispatcher.recover();
    let manager = Manager::new(parts.target, environment, Box::new(SystemJitter::new()));
    let thread = thread::Builder::new()
        .name(String::from(THREAD_NAME))
        .spawn(move || manager.run())?;
    Ok(ControlChannel {
        stop,
        thread: Some(thread),
        ledger,
        inventory: parts.inventory,
    })
}

/// The executors of this agent.
///
/// A later work package adds its executor here with one `register` call.
fn standard_registry(
    gate: Gate,
    inventory: &Arc<WorkloadInventory>,
    update: impl UpdateJob,
    measure: impl Measure,
) -> ExecutorRegistry {
    let mut registry = ExecutorRegistry::new();
    let runs = ActiveRuns::default();
    let executors: [Arc<dyn executor::CommandExecutor>; 10] = [
        Arc::new(ProcessForceQuit::new(gate.clone())),
        Arc::new(ProcessAction::new(gate.clone())),
        Arc::new(ProcessDetails::new(gate.clone())),
        Arc::new(WorkloadAction::new(gate.clone(), Arc::clone(inventory))),
        Arc::new(WorkloadLogs::new(gate.clone(), Arc::clone(inventory))),
        Arc::new(SelfUpdate::new(gate.clone(), update)),
        Arc::new(RunBenchmark::new(gate.clone(), measure, runs.clone())),
        Arc::new(CancelBenchmark::new(gate.clone(), runs)),
        Arc::new(Cleanup::new(gate.clone(), DockerCleaner)),
        Arc::new(StartupItemActionExecutor::new(gate)),
    ];
    for executor in executors {
        if let Err(error) = registry.register(executor) {
            eprintln!("Control channel: {error}.");
        }
    }
    registry
}

fn config_switch(state_dir: PathBuf) -> EnabledSwitch {
    Arc::new(move || is_enabled(&state_dir, &|name| std::env::var(name).ok()))
}

/// Whether the control channel is switched on.
///
/// `NODESTATS_CONTROL_ENABLED` wins over `control_enabled` in `config.toml`, which wins over the
/// desktop settings file. The channel is on unless one of them says `false`.
pub(crate) fn is_enabled(state_dir: &Path, lookup: &dyn Fn(&str) -> Option<String>) -> bool {
    let environment = FileConfig::from_env(lookup)
        .ok()
        .and_then(|layer| layer.control_enabled);
    let file = match config::load_merged(state_dir) {
        ConfigState::Loaded(layer) => layer.control_enabled,
        ConfigState::Missing | ConfigState::Invalid(_) => None,
    };
    environment.or(file).unwrap_or(true)
}

#[cfg(test)]
mod tests;
