//! The extension point of the control channel: one executor per command kind.
//!
//! The connection manager never knows what a command does. It looks the `kind` of a command up in
//! an [`ExecutorRegistry`] and runs the executor on a worker thread. A later package, such as the
//! benchmark, the cleanup, the self update or the log stream, adds its executor with one
//! [`ExecutorRegistry::register`] call in [`super::standard_registry`] and touches nothing else.
//!
//! An executor must check the policy again at the moment it runs and report a refusal with the
//! exact reason, see [`super::denial`].

use super::outcome::Outcome;
use serde_json::Value;
use std::{collections::HashMap, fmt, sync::Arc};

/// What an executor learns about the command it runs.
pub(crate) struct ExecutionRequest<'a> {
    /// The identifier of the command, a UUID.
    pub(crate) id: &'a str,
    /// The arguments exactly as the server sent them. The executor validates them itself.
    pub(crate) args: &'a Value,
}

/// Runs the commands of one kind.
pub(crate) trait CommandExecutor: Send + Sync + 'static {
    /// The command kind this executor handles, as named in the protocol.
    fn kind(&self) -> &'static str;

    /// Runs the command and reports its outcome. May block for as long as the operation needs.
    ///
    /// The executor re-checks the local policy, the target and the freshness of its state here.
    /// It never panics on a malformed argument: it reports a failed outcome instead.
    fn execute(&self, request: &ExecutionRequest<'_>) -> Outcome;

    /// Settles a command of this kind that was running when the agent last stopped.
    ///
    /// The agent calls it once per such command, right after it started and on its own thread, so
    /// it may wait. An executor whose operation outlives the process, such as an update that
    /// restarts the agent, finds out how it ended and returns the outcome. `None`, the default,
    /// means the executor cannot know: the command is reported as failed and never run again.
    fn resume(&self, _command_id: &str) -> Option<Outcome> {
        None
    }

    /// Called once the outcome returned by [`resume`](Self::resume) is saved in the ledger, so the
    /// executor may forget what it kept for the report.
    fn settled(&self, _command_id: &str) {}
}

/// Two executors claimed the same command kind.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct DuplicateKind(pub(crate) &'static str);

impl fmt::Display for DuplicateKind {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "an executor for the command kind {} is already registered",
            self.0
        )
    }
}

/// The executors of this agent, keyed by command kind.
#[derive(Default)]
pub(crate) struct ExecutorRegistry {
    executors: HashMap<&'static str, Arc<dyn CommandExecutor>>,
}

impl ExecutorRegistry {
    /// A registry without executors.
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Adds an executor. A kind can have only one.
    pub(crate) fn register(
        &mut self,
        executor: Arc<dyn CommandExecutor>,
    ) -> Result<(), DuplicateKind> {
        let kind = executor.kind();
        if self.executors.contains_key(kind) {
            return Err(DuplicateKind(kind));
        }
        self.executors.insert(kind, executor);
        Ok(())
    }

    /// The executor of a command kind, if the agent supports it.
    pub(crate) fn get(&self, kind: &str) -> Option<Arc<dyn CommandExecutor>> {
        self.executors.get(kind).cloned()
    }

    /// The supported command kinds in alphabetical order.
    pub(crate) fn kinds(&self) -> Vec<&'static str> {
        let mut kinds: Vec<_> = self.executors.keys().copied().collect();
        kinds.sort_unstable();
        kinds
    }
}

#[cfg(test)]
pub(crate) mod fakes {
    use super::*;
    use std::{
        sync::{
            Mutex,
            atomic::{AtomicUsize, Ordering},
            mpsc::{self, Receiver, Sender},
        },
        time::Duration,
    };

    /// An executor for tests that counts its runs and answers with a fixed outcome.
    pub(crate) struct Recording {
        kind: &'static str,
        outcome: Outcome,
        runs: AtomicUsize,
    }

    impl Recording {
        pub(crate) fn new(kind: &'static str, outcome: Outcome) -> Arc<Self> {
            Arc::new(Self {
                kind,
                outcome,
                runs: AtomicUsize::new(0),
            })
        }

        pub(crate) fn runs(&self) -> usize {
            self.runs.load(Ordering::SeqCst)
        }
    }

    impl CommandExecutor for Recording {
        fn kind(&self) -> &'static str {
            self.kind
        }

        fn execute(&self, _request: &ExecutionRequest<'_>) -> Outcome {
            self.runs.fetch_add(1, Ordering::SeqCst);
            self.outcome.clone()
        }
    }

    /// An executor for tests that blocks until the test releases it.
    pub(crate) struct Gated {
        kind: &'static str,
        gate: Mutex<Receiver<()>>,
        started: AtomicUsize,
    }

    impl Gated {
        pub(crate) fn new(kind: &'static str) -> (Arc<Self>, Sender<()>) {
            let (release, gate) = mpsc::channel();
            let executor = Arc::new(Self {
                kind,
                gate: Mutex::new(gate),
                started: AtomicUsize::new(0),
            });
            (executor, release)
        }

        pub(crate) fn started(&self) -> usize {
            self.started.load(Ordering::SeqCst)
        }
    }

    impl CommandExecutor for Gated {
        fn kind(&self) -> &'static str {
            self.kind
        }

        fn execute(&self, _request: &ExecutionRequest<'_>) -> Outcome {
            self.started.fetch_add(1, Ordering::SeqCst);
            let _ = self
                .gate
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(10));
            Outcome::succeeded()
        }
    }

    /// An executor for tests whose commands survive a restart of the agent.
    pub(crate) struct Resumable {
        kind: &'static str,
        resumed: Option<Outcome>,
        panics: bool,
        settled: Mutex<Vec<String>>,
        executed: AtomicUsize,
    }

    impl Resumable {
        /// An executor that settles every orphan with `resumed`.
        pub(crate) fn new(kind: &'static str, resumed: Option<Outcome>) -> Arc<Self> {
            Arc::new(Self {
                kind,
                resumed,
                panics: false,
                settled: Mutex::new(Vec::new()),
                executed: AtomicUsize::new(0),
            })
        }

        /// An executor whose `resume` panics.
        pub(crate) fn panicking(kind: &'static str) -> Arc<Self> {
            Arc::new(Self {
                kind,
                resumed: None,
                panics: true,
                settled: Mutex::new(Vec::new()),
                executed: AtomicUsize::new(0),
            })
        }

        pub(crate) fn settled_ids(&self) -> Vec<String> {
            self.settled.lock().unwrap().clone()
        }

        pub(crate) fn executed(&self) -> usize {
            self.executed.load(Ordering::SeqCst)
        }
    }

    impl CommandExecutor for Resumable {
        fn kind(&self) -> &'static str {
            self.kind
        }

        fn execute(&self, _request: &ExecutionRequest<'_>) -> Outcome {
            self.executed.fetch_add(1, Ordering::SeqCst);
            Outcome::succeeded()
        }

        fn resume(&self, _command_id: &str) -> Option<Outcome> {
            assert!(!self.panics, "the resume failed on purpose");
            self.resumed.clone()
        }

        fn settled(&self, command_id: &str) {
            self.settled.lock().unwrap().push(command_id.to_owned());
        }
    }

    /// An executor for tests that panics.
    pub(crate) struct Panicking;

    impl CommandExecutor for Panicking {
        fn kind(&self) -> &'static str {
            "panicking"
        }

        fn execute(&self, _request: &ExecutionRequest<'_>) -> Outcome {
            panic!("the executor failed on purpose")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{fakes::Recording, *};

    #[test]
    fn a_later_package_plugs_in_by_registering_its_kind() {
        let mut registry = ExecutorRegistry::new();
        registry
            .register(Recording::new("runBenchmark", Outcome::succeeded()))
            .unwrap();
        registry
            .register(Recording::new("cleanup", Outcome::succeeded()))
            .unwrap();
        assert_eq!(registry.kinds(), ["cleanup", "runBenchmark"]);
        assert!(registry.get("runBenchmark").is_some());
        assert!(registry.get("selfUpdate").is_none());
    }

    #[test]
    fn a_kind_has_one_executor() {
        let mut registry = ExecutorRegistry::new();
        registry
            .register(Recording::new("cleanup", Outcome::succeeded()))
            .unwrap();
        let duplicate = registry.register(Recording::new("cleanup", Outcome::failed("x", "x")));
        assert_eq!(duplicate, Err(DuplicateKind("cleanup")));
    }
}
