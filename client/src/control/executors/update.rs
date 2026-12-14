//! The `selfUpdate` executor: hands the command to the update job of `crate::update`.
//!
//! The job stages a signed release and leaves the restart to the supervisor of the managed service.
//! That makes this executor different from the others: its command usually ends in the next process
//! and not in this one. The ledger holds the command as running across the restart, so the new
//! process lists it in `hello.resume.inflight`, and [`CommandExecutor::resume`] picks up the settled
//! job record there and reports it. The command never runs a second time.

use super::{
    super::{
        denial,
        executor::{CommandExecutor, ExecutionRequest},
        outcome::Outcome,
    },
    Gate,
};
use crate::{
    AccessCredentials,
    policy::Capability,
    update::job::{self, Args, Environment, Execution, Fault, JobResult, Report, Status},
};
use std::{
    path::PathBuf,
    thread,
    time::{Duration, Instant},
};

/// The command kind of an update.
pub(crate) const KIND: &str = "selfUpdate";

/// How long a restarted agent waits for the update job to settle. The server gives the command 15
/// minutes, so waiting longer cannot help anybody.
const RESUME_WINDOW: Duration = Duration::from_secs(16 * 60);
const RESUME_POLL: Duration = Duration::from_secs(1);
const FLUSH_GRACE: Duration = Duration::from_millis(500);

/// The update job as the executor sees it, so tests can replace it.
pub(crate) trait UpdateJob: Send + Sync + 'static {
    /// Runs the job for the command `command_id`.
    fn execute(&self, command_id: &str, args: &Args) -> Execution;

    /// The settled job whose result has not been reported yet, if any.
    fn unreported(&self) -> Option<Report>;

    /// Records that the result of the job `command_id` is safe.
    fn mark_reported(&self, command_id: &str);

    /// Leaves the process so the supervisor starts the staged release. It does not return.
    fn restart(&self);
}

/// The update job of this build, working in the state directory of the agent.
pub(crate) struct BuildJob {
    state_dir: PathBuf,
    unsupported: Option<&'static str>,
}

impl BuildJob {
    /// The job for an agent that is `managed` by a service and runs as the `desktop` app or not.
    pub(crate) fn new(state_dir: PathBuf, managed: bool, desktop: bool) -> Self {
        Self {
            state_dir,
            unsupported: job::unsupported_reason(managed, desktop),
        }
    }

    fn environment(&self) -> Option<Environment<'static>> {
        Environment::for_build(&self.state_dir, self.unsupported)
    }
}

impl UpdateJob for BuildJob {
    fn execute(&self, command_id: &str, args: &Args) -> Execution {
        let Some(environment) = self.environment() else {
            return Execution::Finished(JobResult {
                status: Status::Unavailable,
                fault: Some(Fault::Unsupported),
                message: String::from("This platform has no update store"),
            });
        };
        let access = AccessCredentials::load(&self.state_dir).ok().flatten();
        job::execute(&environment, access.as_ref(), command_id, args)
    }

    fn unreported(&self) -> Option<Report> {
        job::unreported(&self.environment()?.directory)
    }

    fn mark_reported(&self, command_id: &str) {
        if let Some(environment) = self.environment() {
            job::mark_reported(&environment.directory, command_id);
        }
    }

    fn restart(&self) {
        job::exit_for_restart()
    }
}

/// Updates the agent after the policy allowed it once more.
pub(crate) struct SelfUpdate {
    gate: Gate,
    job: Box<dyn UpdateJob>,
    resume_window: Duration,
    resume_poll: Duration,
    flush_grace: Duration,
}

impl SelfUpdate {
    /// An executor behind `gate` that runs `job`.
    pub(crate) fn new(gate: Gate, job: impl UpdateJob) -> Self {
        Self {
            gate,
            job: Box::new(job),
            resume_window: RESUME_WINDOW,
            resume_poll: RESUME_POLL,
            flush_grace: FLUSH_GRACE,
        }
    }

    #[cfg(test)]
    fn with_timing(mut self, window: Duration, poll: Duration) -> Self {
        self.resume_window = window;
        self.resume_poll = poll;
        self.flush_grace = Duration::ZERO;
        self
    }
}

impl CommandExecutor for SelfUpdate {
    fn kind(&self) -> &'static str {
        KIND
    }

    fn execute(&self, request: &ExecutionRequest<'_>) -> Outcome {
        let args: Args = match serde_json::from_value(request.args.clone()) {
            Ok(args) => args,
            Err(error) => {
                return failure(
                    Fault::InvalidArguments,
                    &format!("The command arguments are malformed: {error}"),
                );
            }
        };
        let authority = self.gate.authority(Duration::ZERO, Duration::MAX);
        if let Err(refusal) = authority.authorize(Capability::Updater, None, None) {
            return denial::outcome_for(refusal);
        }
        match self.job.execute(request.id, &args) {
            Execution::Finished(result) => outcome_of(&result),
            Execution::RestartRequired => {
                thread::sleep(self.flush_grace);
                self.job.restart();
                failure(
                    Fault::SwapFailed,
                    "The agent did not restart after it staged the update",
                )
            }
        }
    }

    fn resume(&self, command_id: &str) -> Option<Outcome> {
        let deadline = Instant::now() + self.resume_window;
        loop {
            if let Some(report) = self.job.unreported()
                && report.command_id == command_id
            {
                return Some(outcome_of(&report.result));
            }
            if Instant::now() >= deadline {
                return Some(failure(
                    Fault::SwapFailed,
                    "The update did not report a result after the agent restarted",
                ));
            }
            thread::sleep(self.resume_poll);
        }
    }

    fn settled(&self, command_id: &str) {
        self.job.mark_reported(command_id);
    }
}

fn failure(fault: Fault, message: &str) -> Outcome {
    outcome_of(&JobResult {
        status: fault.status(),
        fault: Some(fault),
        message: message.to_owned(),
    })
}

fn outcome_of(result: &JobResult) -> Outcome {
    let code = result.fault.unwrap_or(Fault::SwapFailed).code();
    match result.status {
        Status::Succeeded => Outcome::succeeded(),
        Status::Failed => Outcome::failed(code, &result.message),
        Status::Unavailable => Outcome::unavailable(code, &result.message),
    }
}

#[cfg(test)]
mod tests {
    use super::{super::testing, *};
    use crate::{control::outcome::ResultStatus, engines::EngineState, policy::Flags};
    use serde_json::{Value, json};
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    const COMMAND_ID: &str = "00000000-0000-4000-8000-000000000001";

    type Run = (String, Option<String>, Option<String>);

    #[derive(Default)]
    struct State {
        runs: Mutex<Vec<Run>>,
        answer: Mutex<Option<Execution>>,
        report: Mutex<Option<Report>>,
        reported: Mutex<Vec<String>>,
        restarts: AtomicUsize,
    }

    #[derive(Clone, Default)]
    struct FakeJob(Arc<State>);

    impl FakeJob {
        fn answering(execution: Execution) -> Self {
            let job = Self::default();
            *job.0.answer.lock().unwrap() = Some(execution);
            job
        }

        fn reporting(report: Report) -> Self {
            let job = Self::default();
            *job.0.report.lock().unwrap() = Some(report);
            job
        }

        fn runs(&self) -> usize {
            self.0.runs.lock().unwrap().len()
        }

        fn restarts(&self) -> usize {
            self.0.restarts.load(Ordering::SeqCst)
        }
    }

    impl UpdateJob for FakeJob {
        fn execute(&self, command_id: &str, args: &Args) -> Execution {
            self.0.runs.lock().unwrap().push((
                command_id.to_owned(),
                args.channel.clone(),
                args.version.clone(),
            ));
            self.0
                .answer
                .lock()
                .unwrap()
                .take()
                .unwrap_or(Execution::Finished(JobResult {
                    status: Status::Succeeded,
                    fault: None,
                    message: String::new(),
                }))
        }

        fn unreported(&self) -> Option<Report> {
            self.0.report.lock().unwrap().clone()
        }

        fn mark_reported(&self, command_id: &str) {
            self.0.reported.lock().unwrap().push(command_id.to_owned());
        }

        fn restart(&self) {
            self.0.restarts.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn granted() -> Flags {
        Flags::default()
    }

    fn executor(job: &FakeJob, updater: bool) -> (tempfile::TempDir, SelfUpdate) {
        let (dir, gate) = testing::gate(granted(), true, EngineState::Available);
        if updater {
            std::fs::write(
                dir.path().join(crate::config::CONFIG_FILE),
                "allow_updater = true\n",
            )
            .unwrap();
        }
        let executor = SelfUpdate::new(gate, job.clone())
            .with_timing(Duration::from_millis(300), Duration::from_millis(10));
        (dir, executor)
    }

    fn run(executor: &SelfUpdate, args: &Value) -> Outcome {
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

    fn finished(status: Status, fault: Option<Fault>) -> Execution {
        Execution::Finished(JobResult {
            status,
            fault,
            message: String::from("because"),
        })
    }

    #[test]
    fn without_the_updater_capability_the_job_never_starts() {
        let job = FakeJob::default();
        let (_dir, executor) = executor(&job, false);
        assert_eq!(
            summary(&run(&executor, &json!({}))),
            (ResultStatus::Denied, String::from("capabilityMissing"))
        );
        assert_eq!(job.runs(), 0);
    }

    #[test]
    fn read_only_mode_wins_over_a_granted_updater() {
        let job = FakeJob::default();
        let (dir, executor) = executor(&job, true);
        std::fs::write(
            dir.path().join(crate::config::CONFIG_FILE),
            "allow_updater = true\nread_only = true\n",
        )
        .unwrap();
        assert_eq!(
            summary(&run(&executor, &json!({}))),
            (ResultStatus::Denied, String::from("readOnly"))
        );
        assert_eq!(job.runs(), 0);
    }

    #[test]
    fn a_policy_revoked_after_the_grant_stops_the_next_update() {
        let job = FakeJob::default();
        let (dir, executor) = executor(&job, true);
        assert_eq!(run(&executor, &json!({})).status, ResultStatus::Succeeded);
        std::fs::write(
            dir.path().join(crate::config::CONFIG_FILE),
            "allow_updater = false\n",
        )
        .unwrap();
        assert_eq!(
            summary(&run(&executor, &json!({}))),
            (ResultStatus::Denied, String::from("capabilityMissing"))
        );
        assert_eq!(job.runs(), 1);
    }

    #[test]
    fn the_arguments_reach_the_job_and_nothing_else_does() {
        let job = FakeJob::default();
        let (_dir, executor) = executor(&job, true);
        run(&executor, &json!({"channel": "beta", "version": "1.2.3"}));
        run(&executor, &json!({}));
        assert_eq!(
            *job.0.runs.lock().unwrap(),
            [
                (
                    COMMAND_ID.to_owned(),
                    Some(String::from("beta")),
                    Some(String::from("1.2.3"))
                ),
                (COMMAND_ID.to_owned(), None, None)
            ]
        );
    }

    #[test]
    fn malformed_arguments_never_reach_the_job() {
        let job = FakeJob::default();
        let (_dir, executor) = executor(&job, true);
        for args in [
            json!({"url": "https://evil.example/agent"}),
            json!({"channel": 3}),
            json!([]),
            json!("stable"),
        ] {
            assert_eq!(
                summary(&run(&executor, &args)),
                (ResultStatus::Failed, String::from("updateInvalidArguments")),
                "{args}"
            );
        }
        assert_eq!(job.runs(), 0);
    }

    #[test]
    fn every_final_status_of_the_job_maps_to_the_documented_result() {
        let cases = [
            (
                finished(Status::Succeeded, None),
                (ResultStatus::Succeeded, ""),
            ),
            (
                finished(Status::Failed, Some(Fault::RolledBack)),
                (ResultStatus::Failed, "updateRolledBack"),
            ),
            (
                finished(Status::Failed, Some(Fault::SignatureInvalid)),
                (ResultStatus::Failed, "updateSignatureInvalid"),
            ),
            (
                finished(Status::Unavailable, Some(Fault::Unsupported)),
                (ResultStatus::Unavailable, "updateUnsupported"),
            ),
            (
                finished(Status::Unavailable, Some(Fault::AlreadyCurrent)),
                (ResultStatus::Unavailable, "updateAlreadyCurrent"),
            ),
            (
                finished(Status::Unavailable, Some(Fault::InProgress)),
                (ResultStatus::Unavailable, "updateInProgress"),
            ),
        ];
        for (execution, (status, code)) in cases {
            let job = FakeJob::answering(execution);
            let (_dir, executor) = executor(&job, true);
            let outcome = run(&executor, &json!({}));
            assert_eq!(summary(&outcome), (status, code.to_owned()));
            assert_eq!(job.restarts(), 0);
        }
    }

    #[test]
    fn a_staged_update_leaves_the_process_through_the_supervisor() {
        let job = FakeJob::answering(Execution::RestartRequired);
        let (_dir, executor) = executor(&job, true);
        let outcome = run(&executor, &json!({"channel": "stable"}));
        assert_eq!(job.restarts(), 1);
        assert_eq!(
            summary(&outcome),
            (ResultStatus::Failed, String::from("updateSwapFailed")),
            "only reached when the restart did not happen"
        );
    }

    #[test]
    fn the_restarted_agent_reports_the_settled_job_of_its_command_and_marks_it_reported() {
        let job = FakeJob::reporting(Report {
            command_id: COMMAND_ID.to_owned(),
            result: JobResult {
                status: Status::Failed,
                fault: Some(Fault::RolledBack),
                message: String::from("the new version did not start"),
            },
        });
        let (_dir, executor) = executor(&job, true);
        let resumed = executor.resume(COMMAND_ID).unwrap();
        assert_eq!(
            summary(&resumed),
            (ResultStatus::Failed, String::from("updateRolledBack"))
        );
        assert!(job.0.reported.lock().unwrap().is_empty());
        executor.settled(COMMAND_ID);
        assert_eq!(*job.0.reported.lock().unwrap(), [COMMAND_ID]);
        assert_eq!(job.runs(), 0, "a resumed command is never executed");
    }

    #[test]
    fn the_report_of_another_command_is_not_taken_for_this_one() {
        let job = FakeJob::reporting(Report {
            command_id: String::from("00000000-0000-4000-8000-0000000000ff"),
            result: JobResult {
                status: Status::Succeeded,
                fault: None,
                message: String::new(),
            },
        });
        let (_dir, executor) = executor(&job, true);
        let resumed = executor.resume(COMMAND_ID).unwrap();
        assert_eq!(
            summary(&resumed),
            (ResultStatus::Failed, String::from("updateSwapFailed"))
        );
    }

    #[test]
    fn a_job_that_settles_while_the_agent_waits_is_reported() {
        let job = FakeJob::default();
        let (_dir, executor) = executor(&job, true);
        let state = Arc::clone(&job.0);
        let late = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(80));
            *state.report.lock().unwrap() = Some(Report {
                command_id: COMMAND_ID.to_owned(),
                result: JobResult {
                    status: Status::Succeeded,
                    fault: None,
                    message: String::new(),
                },
            });
        });
        let resumed = executor.resume(COMMAND_ID).unwrap();
        late.join().unwrap();
        assert_eq!(resumed.status, ResultStatus::Succeeded);
    }
}
