//! Accepts the commands of the server and runs them on worker threads.
//!
//! The dispatcher applies the rules of the protocol before anything executes: a known command is
//! never executed twice, an expired command is refused with `expired`, an unknown kind or an
//! overfull agent is refused with a result, and only then does an executor run on its own thread.
//! The session reads the progress from the shared [`Ledger`], so a panicking or slow executor never
//! blocks the connection.

use super::{
    executor::{CommandExecutor, ExecutionRequest, ExecutorRegistry},
    ledger::Ledger,
    outcome::Outcome,
    server_clock::ServerClock,
    wire::{CommandRequest, is_uuid},
};
use std::{
    panic::{self, AssertUnwindSafe},
    sync::Arc,
    thread,
    time::Instant,
};

/// The error code of a command kind this agent has no executor for.
pub(crate) const UNSUPPORTED_KIND: &str = "notSupported";
/// The error code of a command that arrives while the agent runs as many as it allows.
pub(crate) const AGENT_BUSY: &str = "agentBusy";
/// The error code of a request id that belongs to another command already.
pub(crate) const DUPLICATE_REQUEST: &str = "duplicateRequest";
/// The error code of an executor that panicked.
pub(crate) const EXECUTOR_PANICKED: &str = "executorPanicked";
/// The error code of a command that could not get a worker thread.
pub(crate) const NO_WORKER: &str = "noWorker";
/// The error code of a command that was running when the agent stopped and could not be settled.
pub(crate) const AGENT_RESTARTED: &str = "agentRestarted";
/// How many commands that were running when the agent stopped are settled in parallel. The rest is
/// reported as interrupted at once.
const MAX_RECOVERY_THREADS: usize = 8;

/// What happened to a command the server delivered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Disposition {
    /// An executor runs the command.
    Started,
    /// The agent knew the command already. Its messages are sent again, nothing runs.
    Replayed,
    /// The agent will not run the command and reports why with a result.
    Refused,
    /// The frame is not a usable command and nothing can be reported for it.
    Ignored,
}

/// Dispatches commands to the executors and records them in the ledger.
pub(crate) struct Dispatcher {
    ledger: Arc<Ledger>,
    registry: Arc<ExecutorRegistry>,
}

impl Dispatcher {
    /// A dispatcher over the shared `ledger` and the executors in `registry`.
    pub(crate) fn new(ledger: Arc<Ledger>, registry: Arc<ExecutorRegistry>) -> Self {
        Self { ledger, registry }
    }

    /// The command kinds this agent can run.
    pub(crate) fn kinds(&self) -> Vec<&'static str> {
        self.registry.kinds()
    }

    /// Applies the protocol rules to `command` and starts it when they allow.
    ///
    /// `max_inflight` is the limit the server announced, `clock` its estimated time and `now` the
    /// current monotonic instant.
    pub(crate) fn handle(
        &self,
        command: CommandRequest,
        clock: &ServerClock,
        max_inflight: usize,
        now: Instant,
    ) -> Disposition {
        if !is_uuid(&command.id) {
            eprintln!("Control channel: ignored a command with an invalid id.");
            return Disposition::Ignored;
        }
        if self.ledger.has_id(&command.id) {
            self.ledger.note_replay(&command.id);
            return Disposition::Replayed;
        }
        let request_id = command.request_id.as_deref();
        if self.ledger.knows(&command.id, request_id) {
            return self.refuse(
                &command,
                Outcome::failed(
                    DUPLICATE_REQUEST,
                    "The request id belongs to another command",
                ),
            );
        }
        if clock.is_expired(command.expires_at, now) {
            return self.refuse(&command, Outcome::expired());
        }
        let Some(executor) = self.registry.get(&command.kind) else {
            return self.refuse(
                &command,
                Outcome::unavailable(
                    UNSUPPORTED_KIND,
                    "This agent does not run that command kind",
                ),
            );
        };
        if self.ledger.in_flight() >= max_inflight {
            return self.refuse(
                &command,
                Outcome::unavailable(AGENT_BUSY, "The agent is running its maximum of commands"),
            );
        }
        self.ledger.accept(&command.id, request_id, &command.kind);
        let ledger = Arc::clone(&self.ledger);
        let id = command.id.clone();
        let spawned = thread::Builder::new()
            .name(String::from("nodestats-control-command"))
            .spawn(move || run(executor.as_ref(), &command, &ledger));
        if spawned.is_err() {
            self.ledger.finish(
                &id,
                Outcome::failed(NO_WORKER, "The agent could not start a worker thread"),
            );
        }
        Disposition::Started
    }

    fn refuse(&self, command: &CommandRequest, outcome: Outcome) -> Disposition {
        self.ledger.refuse(
            &command.id,
            command.request_id.as_deref(),
            &command.kind,
            outcome,
        );
        Disposition::Refused
    }

    /// Settles the commands that were running when the agent last stopped.
    ///
    /// None of them is executed again. The executor of each kind may know how its command ended,
    /// see [`CommandExecutor::resume`]. Every other command is reported as failed with
    /// `agentRestarted`, which tells the server that it may have done part of its work.
    pub(crate) fn recover(&self) {
        for (index, orphan) in self.ledger.take_orphans().into_iter().enumerate() {
            let executor = self.registry.get(&orphan.kind);
            let ledger = Arc::clone(&self.ledger);
            let id = orphan.id.clone();
            let spawned = (index < MAX_RECOVERY_THREADS)
                .then(|| {
                    thread::Builder::new()
                        .name(String::from("nodestats-control-recovery"))
                        .spawn(move || settle(executor, &ledger, &orphan.id))
                        .ok()
                })
                .flatten();
            if spawned.is_none() {
                self.ledger.finish(&id, interrupted());
            }
        }
    }
}

fn interrupted() -> Outcome {
    Outcome::failed(
        AGENT_RESTARTED,
        "The agent restarted while the command was running and did not run it again",
    )
}

fn settle(executor: Option<Arc<dyn CommandExecutor>>, ledger: &Ledger, id: &str) {
    let resumed = executor.as_ref().and_then(|executor| {
        panic::catch_unwind(AssertUnwindSafe(|| executor.resume(id)))
            .ok()
            .flatten()
    });
    ledger.finish(id, resumed.unwrap_or_else(interrupted));
    if let Some(executor) = executor {
        let _ = panic::catch_unwind(AssertUnwindSafe(|| executor.settled(id)));
    }
}

fn run(executor: &dyn CommandExecutor, command: &CommandRequest, ledger: &Ledger) {
    ledger.mark_running(&command.id);
    let request = ExecutionRequest {
        id: &command.id,
        args: &command.args,
    };
    let outcome = panic::catch_unwind(AssertUnwindSafe(|| executor.execute(&request)))
        .unwrap_or_else(|_| Outcome::failed(EXECUTOR_PANICKED, "The command stopped unexpectedly"));
    ledger.finish(&command.id, outcome);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::control::{
        executor::fakes::{Gated, Panicking, Recording, Resumable},
        ledger::{Phase, Step, Store},
        outcome::ResultStatus,
    };
    use serde_json::json;
    use std::{collections::HashMap, time::Duration};
    use time::OffsetDateTime;

    const SERVER_NOW: i64 = 1_800_000_000;

    fn id(number: usize) -> String {
        format!("00000000-0000-4000-8000-{number:012}")
    }

    fn command(number: usize, kind: &str, expires_in: i64) -> CommandRequest {
        CommandRequest {
            id: id(number),
            kind: kind.to_owned(),
            args: json!({}),
            issued_at: at(0),
            expires_at: at(expires_in),
            timeout_ms: 30_000,
            attempt: 1,
            request_id: None,
        }
    }

    fn at(offset: i64) -> OffsetDateTime {
        OffsetDateTime::from_unix_timestamp(SERVER_NOW + offset).unwrap()
    }

    fn setup(executors: Vec<Arc<dyn CommandExecutor>>) -> (Dispatcher, Arc<Ledger>, ServerClock) {
        let ledger = Arc::new(Ledger::new(64));
        let mut registry = ExecutorRegistry::new();
        for executor in executors {
            registry.register(executor).unwrap();
        }
        let dispatcher = Dispatcher::new(Arc::clone(&ledger), Arc::new(registry));
        (dispatcher, ledger, ServerClock::new(at(0), Instant::now()))
    }

    fn wait_until(mut condition: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !condition() {
            assert!(Instant::now() < deadline, "the condition never became true");
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn result_of(ledger: &Ledger, number: usize) -> Option<Outcome> {
        ledger
            .owed(&HashMap::new())
            .into_iter()
            .find(|owed| owed.command_id == id(number))
            .and_then(|owed| {
                owed.steps.into_iter().find_map(|(_, step)| match step {
                    Step::Result(outcome) => Some(outcome),
                    Step::Accepted | Step::Running => None,
                })
            })
    }

    #[test]
    fn a_command_runs_once_and_its_replay_only_resends() {
        let executor = Recording::new("cleanup", Outcome::succeeded());
        let (dispatcher, ledger, clock) = setup(vec![executor.clone()]);
        let now = Instant::now();
        assert_eq!(
            dispatcher.handle(command(1, "cleanup", 60), &clock, 4, now),
            Disposition::Started
        );
        wait_until(|| result_of(&ledger, 1).is_some());
        assert_eq!(
            dispatcher.handle(command(1, "cleanup", 60), &clock, 4, now),
            Disposition::Replayed
        );
        assert_eq!(executor.runs(), 1);
        assert_eq!(result_of(&ledger, 1), Some(Outcome::succeeded()));
    }

    #[test]
    fn an_expired_command_is_refused_without_running() {
        let executor = Recording::new("cleanup", Outcome::succeeded());
        let (dispatcher, ledger, clock) = setup(vec![executor.clone()]);
        let disposition = dispatcher.handle(command(1, "cleanup", -1), &clock, 4, Instant::now());
        assert_eq!(disposition, Disposition::Refused);
        assert_eq!(result_of(&ledger, 1), Some(Outcome::expired()));
        assert_eq!(executor.runs(), 0);
    }

    #[test]
    fn an_unknown_kind_is_refused_with_a_result() {
        let (dispatcher, ledger, clock) = setup(vec![]);
        let disposition =
            dispatcher.handle(command(1, "selfUpdate", 60), &clock, 4, Instant::now());
        assert_eq!(disposition, Disposition::Refused);
        let outcome = result_of(&ledger, 1).unwrap();
        assert_eq!(outcome.status, ResultStatus::Unavailable);
    }

    #[test]
    fn the_inflight_limit_of_the_server_is_respected() {
        let (gated, release) = Gated::new("workloadAction");
        let (dispatcher, ledger, clock) = setup(vec![gated.clone()]);
        let now = Instant::now();
        assert_eq!(
            dispatcher.handle(command(1, "workloadAction", 60), &clock, 1, now),
            Disposition::Started
        );
        assert_eq!(
            dispatcher.handle(command(2, "workloadAction", 60), &clock, 1, now),
            Disposition::Refused
        );
        assert_eq!(
            result_of(&ledger, 2)
                .and_then(|outcome| outcome.failure)
                .map(|failure| failure.code().to_owned()),
            Some(AGENT_BUSY.to_owned())
        );
        release.send(()).unwrap();
        wait_until(|| result_of(&ledger, 1).is_some());
        assert_eq!(gated.started(), 1);
    }

    #[test]
    fn a_request_id_of_another_command_is_not_executed_again() {
        let executor = Recording::new("cleanup", Outcome::succeeded());
        let (dispatcher, ledger, clock) = setup(vec![executor.clone()]);
        let mut first = command(1, "cleanup", 60);
        first.request_id = Some(String::from("request-1"));
        let mut second = command(2, "cleanup", 60);
        second.request_id = Some(String::from("request-1"));
        let now = Instant::now();
        assert_eq!(
            dispatcher.handle(first, &clock, 4, now),
            Disposition::Started
        );
        assert_eq!(
            dispatcher.handle(second, &clock, 4, now),
            Disposition::Refused
        );
        wait_until(|| result_of(&ledger, 1).is_some());
        assert_eq!(executor.runs(), 1);
    }

    #[test]
    fn a_panicking_executor_becomes_a_failed_result() {
        let (dispatcher, ledger, clock) = setup(vec![Arc::new(Panicking)]);
        dispatcher.handle(command(1, "panicking", 60), &clock, 4, Instant::now());
        wait_until(|| result_of(&ledger, 1).is_some());
        let outcome = result_of(&ledger, 1).unwrap();
        assert_eq!(outcome.status, ResultStatus::Failed);
        assert_eq!(ledger.in_flight(), 0);
    }

    #[test]
    fn a_frame_without_a_uuid_is_ignored() {
        let (dispatcher, ledger, clock) = setup(vec![]);
        let mut bad = command(1, "cleanup", 60);
        bad.id = String::from("not-a-uuid");
        assert_eq!(
            dispatcher.handle(bad, &clock, 4, Instant::now()),
            Disposition::Ignored
        );
        assert!(ledger.owed(&HashMap::new()).is_empty());
    }

    #[test]
    fn progress_reaches_the_running_phase_before_the_result() {
        let (gated, release) = Gated::new("workloadAction");
        let (dispatcher, ledger, clock) = setup(vec![gated.clone()]);
        dispatcher.handle(command(1, "workloadAction", 60), &clock, 4, Instant::now());
        wait_until(|| gated.started() == 1);
        let owed = ledger.owed(&HashMap::from([(id(1), Phase::Accepted)]));
        assert_eq!(owed[0].steps, [(Phase::Running, Step::Running)]);
        release.send(()).unwrap();
    }

    fn restarted(
        directory: &tempfile::TempDir,
        executors: Vec<Arc<dyn CommandExecutor>>,
    ) -> (Dispatcher, Arc<Ledger>, ServerClock) {
        let ledger = Arc::new(Ledger::persistent(
            64,
            Store::in_directory(directory.path()),
        ));
        let mut registry = ExecutorRegistry::new();
        for executor in executors {
            registry.register(executor).unwrap();
        }
        let dispatcher = Dispatcher::new(Arc::clone(&ledger), Arc::new(registry));
        (dispatcher, ledger, ServerClock::new(at(0), Instant::now()))
    }

    fn failure_code(outcome: Option<Outcome>) -> Option<String> {
        outcome
            .and_then(|outcome| outcome.failure)
            .map(|failure| failure.code().to_owned())
    }

    #[test]
    fn a_command_delivered_again_after_a_restart_is_not_executed_twice() {
        let directory = tempfile::tempdir().unwrap();
        let before = Recording::new("cleanup", Outcome::succeeded_with_logs("done".into()));
        let (dispatcher, ledger, clock) = restarted(&directory, vec![before.clone()]);
        let now = Instant::now();
        dispatcher.handle(command(1, "cleanup", 60), &clock, 4, now);
        wait_until(|| result_of(&ledger, 1).is_some());
        assert_eq!(before.runs(), 1);
        drop((dispatcher, ledger));

        let after = Recording::new("cleanup", Outcome::failed("never", "never"));
        let (dispatcher, ledger, clock) = restarted(&directory, vec![after.clone()]);
        dispatcher.recover();
        assert_eq!(
            dispatcher.handle(command(1, "cleanup", 60), &clock, 4, now),
            Disposition::Replayed
        );
        assert_eq!(after.runs(), 0);
        assert_eq!(
            result_of(&ledger, 1),
            Some(Outcome::succeeded_with_logs("done".into()))
        );
    }

    #[test]
    fn a_request_id_that_ran_before_a_restart_is_still_refused() {
        let directory = tempfile::tempdir().unwrap();
        let before = Recording::new("cleanup", Outcome::succeeded());
        let (dispatcher, ledger, clock) = restarted(&directory, vec![before]);
        let mut first = command(1, "cleanup", 60);
        first.request_id = Some(String::from("request-1"));
        dispatcher.handle(first, &clock, 4, Instant::now());
        wait_until(|| result_of(&ledger, 1).is_some());
        drop((dispatcher, ledger));

        let after = Recording::new("cleanup", Outcome::succeeded());
        let (dispatcher, ledger, clock) = restarted(&directory, vec![after.clone()]);
        let mut second = command(2, "cleanup", 60);
        second.request_id = Some(String::from("request-1"));
        assert_eq!(
            dispatcher.handle(second, &clock, 4, Instant::now()),
            Disposition::Refused
        );
        assert_eq!(
            failure_code(result_of(&ledger, 2)).as_deref(),
            Some(DUPLICATE_REQUEST)
        );
        assert_eq!(after.runs(), 0);
    }

    #[test]
    fn a_command_that_was_running_at_the_stop_is_reported_as_interrupted_and_never_run_again() {
        let directory = tempfile::tempdir().unwrap();
        let (gated, release) = Gated::new("cleanup");
        let (dispatcher, ledger, clock) = restarted(&directory, vec![gated.clone()]);
        dispatcher.handle(command(1, "cleanup", 60), &clock, 4, Instant::now());
        wait_until(|| gated.started() == 1);
        drop((dispatcher, ledger));
        release.send(()).unwrap();

        let after = Recording::new("cleanup", Outcome::succeeded());
        let (dispatcher, ledger, clock) = restarted(&directory, vec![after.clone()]);
        assert_eq!(ledger.in_flight(), 1);
        dispatcher.recover();
        wait_until(|| result_of(&ledger, 1).is_some());
        assert_eq!(
            failure_code(result_of(&ledger, 1)).as_deref(),
            Some(AGENT_RESTARTED)
        );
        assert_eq!(
            dispatcher.handle(command(1, "cleanup", 60), &clock, 4, Instant::now()),
            Disposition::Replayed
        );
        assert_eq!(after.runs(), 0);
    }

    #[test]
    fn an_executor_that_survives_the_restart_settles_its_command() {
        let directory = tempfile::tempdir().unwrap();
        let ledger = Ledger::persistent(64, Store::in_directory(directory.path()));
        ledger.accept(&id(1), None, "selfUpdate");
        ledger.mark_running(&id(1));
        drop(ledger);

        let executor = Resumable::new("selfUpdate", Some(Outcome::succeeded()));
        let (dispatcher, ledger, _clock) = restarted(&directory, vec![executor.clone()]);
        dispatcher.recover();
        wait_until(|| executor.settled_ids() == [id(1)]);
        assert_eq!(result_of(&ledger, 1), Some(Outcome::succeeded()));
        assert_eq!(executor.executed(), 0);
        assert_eq!(ledger.in_flight(), 0);
    }

    #[test]
    fn a_resume_that_panics_or_a_missing_executor_ends_as_interrupted() {
        let directory = tempfile::tempdir().unwrap();
        let ledger = Ledger::persistent(64, Store::in_directory(directory.path()));
        ledger.accept(&id(1), None, "selfUpdate");
        ledger.accept(&id(2), None, "retired");
        drop(ledger);

        let executor = Resumable::panicking("selfUpdate");
        let (dispatcher, ledger, _clock) = restarted(&directory, vec![executor.clone()]);
        dispatcher.recover();
        wait_until(|| result_of(&ledger, 1).is_some() && result_of(&ledger, 2).is_some());
        assert_eq!(
            failure_code(result_of(&ledger, 1)).as_deref(),
            Some(AGENT_RESTARTED)
        );
        assert_eq!(
            failure_code(result_of(&ledger, 2)).as_deref(),
            Some(AGENT_RESTARTED)
        );
    }

    #[test]
    fn more_interrupted_commands_than_recovery_threads_are_all_settled() {
        let directory = tempfile::tempdir().unwrap();
        let ledger = Ledger::persistent(64, Store::in_directory(directory.path()));
        for number in 0..(MAX_RECOVERY_THREADS + 5) {
            ledger.accept(&id(number), None, "cleanup");
        }
        drop(ledger);

        let (dispatcher, ledger, _clock) = restarted(&directory, vec![]);
        dispatcher.recover();
        wait_until(|| ledger.in_flight() == 0);
        assert_eq!(ledger.finished_ids().len(), MAX_RECOVERY_THREADS + 5);
        dispatcher.recover();
    }
}
