//! The benchmark of the local desktop collector.
//!
//! The desktop app reaches the collector through its command channel on stdin instead of the control
//! channel of a server. The run is the one the control channel runs: the [`RunBenchmark`] executor
//! behind the same [`Gate`], so the `benchmark` capability, the read-only mode, the limits of the host
//! and the lock that allows one run at a time apply unchanged. The settings arrive as opaque JSON and
//! the executor validates them, so a mode the executor learns later needs no change here. Only the
//! transport differs: the result carries the command identifier the app chose and the outcome in the
//! shape of the control protocol, with the report of the run in `output.benchmark`.
//!
//! A run registers itself in the shared [`ActiveRuns`], which lets [`LocalBenchmark::cancel`] stop it
//! through the same [`CancelBenchmark`] executor that stops a run of the control channel.

use super::{
    executor::{CommandExecutor, ExecutionRequest},
    executors::{
        Gate,
        benchmark::{BENCHMARK_BUSY, BENCHMARK_STORAGE, LocalMeasure, RunBenchmark},
        cancel_benchmark::{ActiveRuns, CancelBenchmark},
    },
    outcome::Outcome,
};
use crate::policy::PolicyHandle;
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::Arc;

/// What the local collector answers to one benchmark command.
#[derive(Debug, Serialize)]
pub(crate) struct LocalResult {
    id: String,
    #[serde(flatten)]
    outcome: Outcome,
}

/// The answer to a start that arrived while another run is still going.
pub(crate) fn busy(id: &str) -> LocalResult {
    LocalResult {
        id: id.to_owned(),
        outcome: Outcome::unavailable(
            BENCHMARK_BUSY,
            "Another benchmark is still running on this machine",
        ),
    }
}

/// The benchmark runs of the local collector, started and stopped through the command channel.
pub(crate) struct LocalBenchmark {
    policy: Arc<PolicyHandle>,
    runs: ActiveRuns,
}

impl LocalBenchmark {
    /// A benchmark that authorizes its runs with `policy` and keeps results in its state directory.
    pub(crate) fn new(policy: Arc<PolicyHandle>) -> Self {
        Self {
            policy,
            runs: ActiveRuns::default(),
        }
    }

    /// Runs the benchmark `id` with `settings` and returns its outcome once it ended.
    ///
    /// `settings` is the argument object of the `runBenchmark` command without the run id, which is
    /// `id`. An empty or missing object runs the standard test of this machine.
    pub(crate) fn run(&self, id: &str, settings: Value) -> LocalResult {
        let Some(state_dir) = self.policy.state_dir() else {
            return LocalResult {
                id: id.to_owned(),
                outcome: Outcome::failed(
                    BENCHMARK_STORAGE,
                    "This collector has no state directory to keep benchmark results in",
                ),
            };
        };
        let executor = RunBenchmark::new(
            Gate::system(Arc::clone(&self.policy), true),
            LocalMeasure::new(state_dir.to_path_buf()),
            self.runs.clone(),
        );
        let args = if settings.is_null() {
            json!({})
        } else {
            settings
        };
        LocalResult {
            id: id.to_owned(),
            outcome: executor.execute(&ExecutionRequest { id, args: &args }),
        }
    }

    /// Stops the run `run_id` and returns the outcome once it stopped or could not be stopped.
    pub(crate) fn cancel(&self, id: &str, run_id: &str) -> LocalResult {
        let executor = CancelBenchmark::new(
            Gate::system(Arc::clone(&self.policy), true),
            self.runs.clone(),
        );
        let args = json!({"runId": run_id});
        LocalResult {
            id: id.to_owned(),
            outcome: executor.execute(&ExecutionRequest { id, args: &args }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        benchmark::Store,
        config::CONFIG_FILE,
        control::outcome::ResultStatus,
        policy::{self, EntryPoint, Flags},
    };
    use std::{thread, time::Duration};

    const RUN: &str = "local-run-1";

    fn benchmark(config: &str) -> (tempfile::TempDir, LocalBenchmark) {
        let (dir, policy) = policy::testing::handle(EntryPoint::DesktopLocal, Flags::default());
        std::fs::write(dir.path().join(CONFIG_FILE), config).unwrap();
        (dir, LocalBenchmark::new(policy))
    }

    fn tiny() -> Value {
        json!({
            "cases": ["cpu", "memory"],
            "threads": 1,
            "cpuIterations": 20_000,
            "memoryBytes": 1_048_576,
        })
    }

    fn code(result: &LocalResult) -> String {
        result
            .outcome
            .failure
            .as_ref()
            .map(|failure| failure.code().to_owned())
            .unwrap_or_default()
    }

    #[test]
    fn a_denied_run_measures_nothing_and_stores_nothing() {
        let (dir, local) = benchmark("");
        let result = local.run(RUN, tiny());
        assert_eq!(result.outcome.status, ResultStatus::Denied);
        assert_eq!(code(&result), "capabilityMissing");
        assert_eq!(Store::new(dir.path()).load(RUN), None);
    }

    #[test]
    fn read_only_mode_wins_over_the_grant() {
        let (_dir, local) = benchmark("allow_benchmark = true\nread_only = true\n");
        let result = local.run(RUN, tiny());
        assert_eq!(result.outcome.status, ResultStatus::Denied);
        assert_eq!(code(&result), "readOnly");
    }

    #[test]
    fn a_granted_run_stores_its_report_and_answers_with_the_command_id() {
        let (dir, local) = benchmark("allow_benchmark = true\n");
        let result = local.run(RUN, tiny());
        assert_eq!(result.outcome.status, ResultStatus::Succeeded);
        let stored = Store::new(dir.path()).load(RUN).expect("a stored report");
        let wire = serde_json::to_value(&result).unwrap();
        assert_eq!(wire["id"], RUN);
        assert_eq!(wire["status"], "succeeded");
        assert_eq!(
            wire["output"]["benchmark"],
            serde_json::to_value(stored).unwrap()
        );
    }

    #[test]
    fn a_missing_settings_object_means_the_standard_test_and_unknown_fields_are_refused() {
        let (_dir, local) = benchmark("allow_benchmark = true\n");
        let refused = local.run(RUN, json!({"unknown": 1}));
        assert_eq!(refused.outcome.status, ResultStatus::Failed);
        assert_eq!(code(&refused), "invalidArguments");
        let malformed = local.run(RUN, json!([1]));
        assert_eq!(code(&malformed), "invalidArguments");
    }

    #[test]
    fn settings_beyond_the_limits_are_refused() {
        let (dir, local) = benchmark("allow_benchmark = true\n");
        for settings in [
            json!({"threads": 0}),
            json!({"cases": []}),
            json!({"memoryBytes": 1}),
        ] {
            assert_eq!(code(&local.run(RUN, settings)), "invalidArguments");
        }
        assert!(Store::new(dir.path()).reports().is_empty());
    }

    #[test]
    fn a_run_in_progress_makes_the_next_one_unavailable() {
        let (dir, local) = benchmark("allow_benchmark = true\n");
        let store = Store::new(dir.path());
        let lock = store.lock().unwrap().expect("the lock is free");
        let result = local.run(RUN, tiny());
        assert_eq!(result.outcome.status, ResultStatus::Unavailable);
        assert_eq!(code(&result), BENCHMARK_BUSY);
        drop(lock);
        assert_eq!(
            local.run(RUN, tiny()).outcome.status,
            ResultStatus::Succeeded
        );
    }

    #[test]
    fn the_busy_answer_names_the_command() {
        let wire = serde_json::to_value(busy("b1")).unwrap();
        assert_eq!(wire["id"], "b1");
        assert_eq!(wire["status"], "unavailable");
        assert_eq!(wire["failure"]["code"], BENCHMARK_BUSY);
    }

    #[test]
    fn stopping_a_run_that_is_not_measuring_says_so() {
        let (_dir, local) = benchmark("allow_benchmark = true\n");
        let result = local.cancel("c1", "nothing-runs");
        assert_eq!(result.outcome.status, ResultStatus::Unavailable);
        assert_eq!(code(&result), "benchmarkNotRunning");
    }

    #[test]
    fn a_running_benchmark_is_stopped_and_ends_as_cancelled() {
        let (dir, local) = benchmark("allow_benchmark = true\n");
        let local = Arc::new(local);
        let settings = json!({
            "cases": ["cpu"],
            "threads": 1,
            "cpuIterations": 4_000_000_000_u64,
        });
        let measuring = {
            let local = Arc::clone(&local);
            thread::spawn(move || local.run(RUN, settings))
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !local.runs.is_active(RUN) && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        let stopped = local.cancel("c2", RUN);
        assert_eq!(stopped.outcome.status, ResultStatus::Succeeded);
        let ended = measuring.join().unwrap();
        assert_eq!(code(&ended), "benchmarkCancelled");
        let wire = serde_json::to_value(&ended).unwrap();
        assert_eq!(wire["output"]["benchmark"]["status"], "cancelled");
        assert!(Store::new(dir.path()).load(RUN).is_some());
    }
}
