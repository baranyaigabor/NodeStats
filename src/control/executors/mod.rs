//! The executors of the command kinds the first protocol version defines.
//!
//! - [`process::ProcessForceQuit`] stops one process, like the Task Manager does.
//! - [`workload::WorkloadAction`] starts, stops or restarts a container, deployment or pod.
//! - [`workload::WorkloadLogs`] reads a bounded log excerpt of a workload.
//! - [`update::SelfUpdate`] stages a signed release and restarts the agent through its supervisor.
//! - [`benchmark::RunBenchmark`] runs the fixed processor, memory and disk tests once.
//! - [`cancel_benchmark::CancelBenchmark`] stops the benchmark run that is measuring and confirms it.
//! - [`cleanup::Cleanup`] removes the Docker objects a user selected from the cleanup inventory.
//! - [`startup::StartupItemActionExecutor`] changes user startup items and services.
//!
//! Every executor authorizes its command again through [`Gate`] right before it acts, so a policy
//! change, read-only mode, an engine that went away or a stale target wins over the server.

use super::outcome::Outcome;
use crate::{
    engines::{Reachability, SystemReachability},
    policy::{Authority, Freshness, PolicyHandle},
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::{sync::Arc, time::Duration};

pub(crate) mod benchmark;
pub(crate) mod cancel_benchmark;
pub(crate) mod cleanup;
pub(crate) mod process;
pub(crate) mod process_details;
pub(crate) mod startup;
pub(crate) mod update;
pub(crate) mod workload;

/// The error code of arguments that do not match the schema of the command kind.
pub(crate) const INVALID_ARGUMENTS: &str = "invalidArguments";
/// The error code of a command kind this agent cannot run in its environment.
pub(crate) const NOT_SUPPORTED: &str = "notSupported";
/// The error code of a target that is gone, changed or was never reported.
pub(crate) const TARGET_UNAVAILABLE: &str = "targetUnavailable";

/// A reachability probe that executors can share across threads.
pub(crate) trait SharedReachability: Reachability + Send + Sync {}

impl<T: Reachability + Send + Sync> SharedReachability for T {}

/// Everything an executor needs to authorize a command at the last moment.
#[derive(Clone)]
pub(crate) struct Gate {
    policy: Arc<PolicyHandle>,
    reachability: Arc<dyn SharedReachability>,
    host: bool,
}

impl Gate {
    /// A gate that probes the real engines of this machine.
    ///
    /// `host` is false for agents that run inside a container, which refuse host level commands.
    pub(crate) fn system(policy: Arc<PolicyHandle>, host: bool) -> Self {
        Self::with_reachability(policy, host, Arc::new(SystemReachability))
    }

    /// A gate with its own engine probe.
    pub(crate) fn with_reachability(
        policy: Arc<PolicyHandle>,
        host: bool,
        reachability: Arc<dyn SharedReachability>,
    ) -> Self {
        Self {
            policy,
            reachability,
            host,
        }
    }

    /// Whether the agent runs on a host and not inside a container.
    pub(crate) fn is_host(&self) -> bool {
        self.host
    }

    /// The authority for a state that is `state_age` old and may be at most `max_state_age` old.
    pub(crate) fn authority(&self, state_age: Duration, max_state_age: Duration) -> Authority<'_> {
        Authority {
            policy: &self.policy,
            reachability: &*self.reachability,
            freshness: Freshness {
                state_age,
                max_state_age,
            },
        }
    }
}

/// Parses the arguments of a command, or the outcome that reports why they are unusable.
///
/// The arguments are always a JSON object: a list of values would otherwise be read as the fields
/// of a one-field command by position.
pub(crate) fn arguments<T: DeserializeOwned>(args: &Value) -> Result<T, Outcome> {
    if !args.is_object() {
        return Err(Outcome::failed(
            INVALID_ARGUMENTS,
            "The command arguments are malformed: an object is expected",
        ));
    }
    serde_json::from_value(args.clone()).map_err(|error| {
        Outcome::failed(
            INVALID_ARGUMENTS,
            &format!("The command arguments are malformed: {error}"),
        )
    })
}

/// The outcome of a host level command that reaches an agent running inside a container.
pub(crate) fn not_a_host() -> Outcome {
    Outcome::unavailable(
        NOT_SUPPORTED,
        "This agent runs inside a container and cannot manage the host",
    )
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;
    use crate::{
        engines::{EngineKind, EngineState},
        policy::{self, EntryPoint, Flags},
    };

    /// An engine probe that reports the same state for every engine.
    pub(crate) struct Stub(pub(crate) EngineState);

    impl Reachability for Stub {
        fn state(&self, _kind: EngineKind) -> EngineState {
            self.0
        }
    }

    /// A gate over an empty state directory with fixed engine states, kept alive with its directory.
    pub(crate) fn gate(
        flags: Flags,
        host: bool,
        engines: EngineState,
    ) -> (tempfile::TempDir, Gate) {
        let (dir, policy) = policy::testing::handle(EntryPoint::Host, flags);
        (
            dir,
            Gate::with_reachability(policy, host, Arc::new(Stub(engines))),
        )
    }
}
