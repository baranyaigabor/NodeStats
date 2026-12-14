//! The `cancelBenchmark` executor: stops the benchmark run this agent is measuring right now.
//!
//! A run registers itself in [`ActiveRuns`] while it measures, and this executor asks the run with
//! the named id to stop and waits until it did. It answers `succeeded` once the run has stopped, so
//! the load is gone when the server hears of it. The run itself ends with the failure
//! `benchmarkCancelled` and a report whose interrupted test says `cancelled`; the server settles
//! it as cancelled because the user asked for it.
//!
//! Stopping is not guarded by the `benchmark` capability, unlike starting: it only ever ends work
//! the local policy allowed to start, and refusing it would leave the load running after the
//! grant was withdrawn or read-only mode was switched on.

use super::{
    super::{
        executor::{CommandExecutor, ExecutionRequest},
        outcome::Outcome,
    },
    Gate, INVALID_ARGUMENTS, arguments, not_a_host,
};
use crate::benchmark::{Cancel, validate_run_id};
use serde::Deserialize;
use std::{
    collections::{HashMap, hash_map::Entry},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    thread,
    time::{Duration, Instant},
};

/// The command kind of a benchmark cancellation.
pub(crate) const KIND: &str = "cancelBenchmark";
/// The error code of a cancellation for a run that is not measuring on this agent.
pub(crate) const BENCHMARK_NOT_RUNNING: &str = "benchmarkNotRunning";
/// The error code of a run that was asked to stop and did not within the waiting time.
pub(crate) const BENCHMARK_STOP_PENDING: &str = "benchmarkStopPending";

const STOP_PATIENCE: Duration = Duration::from_secs(10);
const POLL_INTERVAL: Duration = Duration::from_millis(20);

/// The benchmark runs this agent is measuring, shared by the executor that starts them and the one
/// that stops them.
#[derive(Clone, Debug, Default)]
pub(crate) struct ActiveRuns {
    runs: Arc<Mutex<HashMap<String, Cancel>>>,
}

impl ActiveRuns {
    fn locked(&self) -> MutexGuard<'_, HashMap<String, Cancel>> {
        self.runs.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Announces that `run_id` measures from now until the returned [`Registration`] is dropped,
    /// and returns the request that stops it.
    ///
    /// A run id that is already measuring keeps its own entry: the newcomer gets a request nobody
    /// can reach, and leaving does not unregister the run that was there first.
    pub(crate) fn register(&self, run_id: &str) -> (Cancel, Registration) {
        let cancel = Cancel::default();
        let owned = match self.locked().entry(run_id.to_owned()) {
            Entry::Vacant(slot) => {
                slot.insert(cancel.clone());
                true
            }
            Entry::Occupied(_) => false,
        };
        let registration = Registration {
            runs: self.clone(),
            run_id: run_id.to_owned(),
            owned,
        };
        (cancel, registration)
    }

    /// Asks the run `run_id` to stop. Returns whether such a run is measuring.
    fn request_stop(&self, run_id: &str) -> bool {
        self.locked().get(run_id).is_some_and(|cancel| {
            cancel.cancel();
            true
        })
    }

    /// Whether `run_id` is measuring right now.
    pub(crate) fn is_active(&self, run_id: &str) -> bool {
        self.locked().contains_key(run_id)
    }
}

/// Keeps a run listed as measuring. Dropping it, also by a panic of the run, removes the entry.
#[derive(Debug)]
pub(crate) struct Registration {
    runs: ActiveRuns,
    run_id: String,
    owned: bool,
}

impl Drop for Registration {
    fn drop(&mut self) {
        if self.owned {
            self.runs.locked().remove(&self.run_id);
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Arguments {
    run_id: String,
}

/// Stops a benchmark run and confirms that it stopped.
pub(crate) struct CancelBenchmark {
    gate: Gate,
    runs: ActiveRuns,
    patience: Duration,
}

impl CancelBenchmark {
    /// An executor that stops the runs listed in `runs`. Agents of containers refuse it.
    pub(crate) fn new(gate: Gate, runs: ActiveRuns) -> Self {
        Self {
            gate,
            runs,
            patience: STOP_PATIENCE,
        }
    }

    /// The same executor waiting at most `patience` for a run to stop.
    #[cfg(test)]
    pub(crate) fn with_patience(mut self, patience: Duration) -> Self {
        self.patience = patience;
        self
    }

    fn stopped_within_patience(&self, run_id: &str) -> bool {
        let deadline = Instant::now() + self.patience;
        while self.runs.is_active(run_id) {
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(POLL_INTERVAL);
        }
        true
    }
}

impl CommandExecutor for CancelBenchmark {
    fn kind(&self) -> &'static str {
        KIND
    }

    fn execute(&self, request: &ExecutionRequest<'_>) -> Outcome {
        if !self.gate.is_host() {
            return not_a_host();
        }
        let args: Arguments = match arguments(request.args) {
            Ok(args) => args,
            Err(outcome) => return outcome,
        };
        if let Err(error) = validate_run_id(&args.run_id) {
            return Outcome::failed(INVALID_ARGUMENTS, &error.to_string());
        }
        if !self.runs.request_stop(&args.run_id) {
            return Outcome::unavailable(
                BENCHMARK_NOT_RUNNING,
                &format!(
                    "No benchmark run {} is measuring on this agent",
                    args.run_id
                ),
            );
        }
        if self.stopped_within_patience(&args.run_id) {
            Outcome::succeeded()
        } else {
            Outcome::failed(
                BENCHMARK_STOP_PENDING,
                &format!(
                    "The benchmark run {} was asked to stop and is still measuring",
                    args.run_id
                ),
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{super::testing, *};
    use crate::policy::Flags;
    use crate::{config::CONFIG_FILE, control::outcome::ResultStatus, engines::EngineState};
    use serde_json::{Value, json};

    const RUN_ID: &str = "11111111-1111-4111-8111-111111111111";
    const COMMAND_ID: &str = "00000000-0000-4000-8000-000000000002";

    fn executor(runs: &ActiveRuns, grant: &str) -> (tempfile::TempDir, CancelBenchmark) {
        let (dir, gate) = testing::gate(Flags::default(), true, EngineState::Available);
        std::fs::write(dir.path().join(CONFIG_FILE), grant).unwrap();
        let executor =
            CancelBenchmark::new(gate, runs.clone()).with_patience(Duration::from_millis(300));
        (dir, executor)
    }

    fn cancel(executor: &CancelBenchmark, args: &Value) -> Outcome {
        executor.execute(&ExecutionRequest {
            id: COMMAND_ID,
            args,
        })
    }

    fn summary(outcome: &Outcome) -> (ResultStatus, String) {
        let code = outcome
            .failure
            .as_ref()
            .map(|failure| failure.code().to_owned())
            .unwrap_or_default();
        (outcome.status, code)
    }

    #[test]
    fn a_registered_run_leaves_the_list_when_its_registration_is_dropped() {
        let runs = ActiveRuns::default();
        let (_cancel, registration) = runs.register(RUN_ID);
        assert!(runs.is_active(RUN_ID));
        drop(registration);
        assert!(!runs.is_active(RUN_ID));
    }

    #[test]
    fn a_second_registration_of_the_same_id_does_not_unregister_the_first() {
        let runs = ActiveRuns::default();
        let (first, first_registration) = runs.register(RUN_ID);
        let (second, second_registration) = runs.register(RUN_ID);
        drop(second_registration);
        assert!(runs.is_active(RUN_ID));
        assert!(runs.request_stop(RUN_ID));
        assert!(first.is_cancelled());
        assert!(!second.is_cancelled());
        drop(first_registration);
        assert!(!runs.is_active(RUN_ID));
    }

    #[test]
    fn a_run_that_stops_is_confirmed_after_it_has_left() {
        let runs = ActiveRuns::default();
        let (cancel_request, registration) = runs.register(RUN_ID);
        let (_dir, executor) = executor(&runs, "");
        let run = thread::spawn(move || {
            while !cancel_request.is_cancelled() {
                thread::sleep(Duration::from_millis(5));
            }
            thread::sleep(Duration::from_millis(40));
            drop(registration);
        });
        let outcome = cancel(&executor, &json!({"runId": RUN_ID}));
        assert_eq!(summary(&outcome), (ResultStatus::Succeeded, String::new()));
        assert!(!runs.is_active(RUN_ID), "the confirmation follows the stop");
        run.join().unwrap();
    }

    #[test]
    fn a_run_that_keeps_measuring_is_reported_as_still_running() {
        let runs = ActiveRuns::default();
        let (cancel_request, _registration) = runs.register(RUN_ID);
        let (_dir, executor) = executor(&runs, "");
        let outcome = cancel(&executor, &json!({"runId": RUN_ID}));
        assert_eq!(
            summary(&outcome),
            (ResultStatus::Failed, String::from("benchmarkStopPending"))
        );
        assert!(
            cancel_request.is_cancelled(),
            "the stop was requested anyway"
        );
    }

    #[test]
    fn an_unknown_or_finished_run_is_unavailable() {
        let runs = ActiveRuns::default();
        let (_dir, executor) = executor(&runs, "");
        assert_eq!(
            summary(&cancel(&executor, &json!({"runId": RUN_ID}))),
            (
                ResultStatus::Unavailable,
                String::from("benchmarkNotRunning")
            )
        );
        let (_cancel, registration) = runs.register(RUN_ID);
        drop(registration);
        assert_eq!(
            summary(&cancel(&executor, &json!({"runId": RUN_ID}))),
            (
                ResultStatus::Unavailable,
                String::from("benchmarkNotRunning")
            )
        );
    }

    #[test]
    fn stopping_needs_no_grant_and_ignores_read_only_mode() {
        for grant in ["", "read_only = true\n", "allow_benchmark = false\n"] {
            let runs = ActiveRuns::default();
            let (cancel_request, registration) = runs.register(RUN_ID);
            let (_dir, executor) = executor(&runs, grant);
            let run = thread::spawn(move || {
                while !cancel_request.is_cancelled() {
                    thread::sleep(Duration::from_millis(5));
                }
                drop(registration);
            });
            assert_eq!(
                summary(&cancel(&executor, &json!({"runId": RUN_ID}))),
                (ResultStatus::Succeeded, String::new()),
                "{grant:?}"
            );
            run.join().unwrap();
        }
    }

    #[test]
    fn malformed_arguments_stop_nothing() {
        let runs = ActiveRuns::default();
        let (cancel_request, _registration) = runs.register(RUN_ID);
        let (_dir, executor) = executor(&runs, "");
        for args in [
            json!({}),
            json!({"runId": 7}),
            json!({"runId": ""}),
            json!({"runId": "../escape"}),
            json!({"runId": RUN_ID, "force": true}),
            json!({"runId": "x".repeat(200)}),
            json!([RUN_ID]),
        ] {
            assert_eq!(
                summary(&cancel(&executor, &args)),
                (ResultStatus::Failed, String::from("invalidArguments")),
                "{args}"
            );
        }
        assert!(!cancel_request.is_cancelled());
    }

    #[test]
    fn a_container_agent_refuses_without_touching_a_run() {
        let runs = ActiveRuns::default();
        let (cancel_request, _registration) = runs.register(RUN_ID);
        let (dir, gate) = testing::gate(Flags::default(), false, EngineState::Available);
        std::fs::write(dir.path().join(CONFIG_FILE), "").unwrap();
        let executor = CancelBenchmark::new(gate, runs);
        assert_eq!(
            summary(&cancel(&executor, &json!({"runId": RUN_ID}))),
            (ResultStatus::Unavailable, String::from("notSupported"))
        );
        assert!(!cancel_request.is_cancelled());
    }
}
