//! The `runBenchmark` executor: runs the fixed processor, memory and disk tests once.
//!
//! The measurement itself lives in [`crate::benchmark`]. This executor decodes the arguments of the
//! command, authorizes the `benchmark` capability right before the first measurement and maps how
//! the run ended onto a command result. The result carries the report of the run in
//! `output.benchmark` (the version 1 report of the server's `BenchmarkRunReportSchema`), also when
//! the run was cancelled or failed, so the numbers arrive with the result. The run stores the same
//! report and the `benchmark` section delivers it as its last result.
//!
//! While a run measures it is listed in [`ActiveRuns`], which lets
//! [`CancelBenchmark`](super::cancel_benchmark::CancelBenchmark) stop it.
//!
//! A command measures at most once. Its run id is the command id unless the arguments name one, and
//! a run id that already has a stored result answers with that result without measuring again.

use super::{
    super::{
        denial,
        executor::{CommandExecutor, ExecutionRequest},
        outcome::Outcome,
    },
    Gate, INVALID_ARGUMENTS, arguments,
    cancel_benchmark::ActiveRuns,
    not_a_host,
};
use crate::{
    benchmark::{
        Cancel, ChannelLink, Store, VolumeSpace,
        job::{self, Refusal},
        model::{CaseKind, CaseStatus, Limits, Report, RunMode, RunStatus, Settings, Workload},
        runner::{Run, RunError, Runner, host_limits},
        safety::StopReason,
        storage::wire::Preset,
    },
    policy::Authority,
};
use serde::Deserialize;
use std::{path::PathBuf, time::Duration};

/// The command kind of a benchmark run.
pub(crate) const KIND: &str = "runBenchmark";
/// The error code of a run that finished with a failed test.
pub(crate) const BENCHMARK_FAILED: &str = "benchmarkFailed";
/// The error code of a run that was stopped before it finished.
pub(crate) const BENCHMARK_CANCELLED: &str = "benchmarkCancelled";
/// The error code of a run that did not start because another run holds the lock.
pub(crate) const BENCHMARK_BUSY: &str = "benchmarkBusy";
/// The error code of a run that could not read or write its storage.
pub(crate) const BENCHMARK_STORAGE: &str = "benchmarkStorage";
/// The error code of a load run that found wrong results.
pub(crate) const BENCHMARK_VERIFICATION_FAILED: &str = "benchmarkVerificationFailed";
/// The error code of a load run that did not start because the previous one ended too recently.
pub(crate) const BENCHMARK_RESTING: &str = "benchmarkResting";
/// The error code of a volume test that may not run on the chosen volume. The message names the reason.
pub(crate) const BENCHMARK_VOLUME: &str = "benchmarkVolume";
/// The error code of a network speed test that produced no complete result. The message names the reason.
pub(crate) const BENCHMARK_NETWORK: &str = "benchmarkNetwork";

/// What a command may change of the standard test. Every field is optional and every value is
/// checked against the limits of the machine, never clamped. `volume` names a mounted volume by its key and
/// turns the run into the storage test on that volume, which takes `preset` and `sustainedBytes`. The network speed
/// test takes only `maxPhaseBytes`.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Arguments {
    run_id: Option<String>,
    max_phase_bytes: Option<u64>,
    volume: Option<String>,
    preset: Option<Preset>,
    sustained_bytes: Option<u64>,
    cases: Option<Vec<CaseKind>>,
    threads: Option<u32>,
    cpu_iterations: Option<u64>,
    memory_bytes: Option<u64>,
    disk_bytes: Option<u64>,
    block_bytes: Option<u64>,
    random_reads: Option<u32>,
    mode: Option<RunMode>,
    duration_seconds: Option<u32>,
    workloads: Option<Vec<Workload>>,
    verify_results: Option<bool>,
    allow_on_battery: Option<bool>,
}

impl Arguments {
    /// The reason these arguments do not fit their mode, for the settings the network mode does not take.
    fn network_mismatch(&self) -> Option<String> {
        let network = self.mode == Some(RunMode::Network);
        if !network {
            return self
                .max_phase_bytes
                .is_some()
                .then(|| String::from("The network settings need the network mode"));
        }
        let other = [
            ("volume", self.volume.is_some()),
            ("preset", self.preset.is_some()),
            ("sustainedBytes", self.sustained_bytes.is_some()),
            ("cases", self.cases.is_some()),
            ("threads", self.threads.is_some()),
            ("cpuIterations", self.cpu_iterations.is_some()),
            ("memoryBytes", self.memory_bytes.is_some()),
            ("diskBytes", self.disk_bytes.is_some()),
            ("blockBytes", self.block_bytes.is_some()),
            ("randomReads", self.random_reads.is_some()),
            ("durationSeconds", self.duration_seconds.is_some()),
            ("workloads", self.workloads.is_some()),
            ("verifyResults", self.verify_results.is_some()),
            ("allowOnBattery", self.allow_on_battery.is_some()),
        ];
        other
            .iter()
            .find(|(_, set)| *set)
            .map(|(name, _)| format!("The network speed test has no setting {name}"))
    }

    fn settings(&self, limits: &Limits) -> Settings {
        let mode = self.mode.unwrap_or_default();
        let mut settings = match (mode, &self.volume) {
            (RunMode::Standard, Some(key)) => Settings::volume(limits, key),
            (RunMode::Standard, None) => Settings::standard(limits),
            (RunMode::Stress, _) => Settings::stress(limits),
            (RunMode::Stability, _) => Settings::stability(limits),
            (RunMode::Network, _) => Settings::network(limits, self.max_phase_bytes),
        };
        // A mode other than the standard one keeps the volume in its settings, so validation refuses it there.
        settings.volume.clone_from(&self.volume);
        settings.preset = self.preset.or(settings.preset);
        settings.sustained_bytes = self.sustained_bytes;
        if let Some(cases) = self.cases.as_ref().filter(|_| mode.is_standard()) {
            settings.cases.clone_from(cases);
        }
        settings.threads = self.threads.unwrap_or(settings.threads);
        settings.cpu_iterations = self.cpu_iterations.unwrap_or(settings.cpu_iterations);
        settings.memory_bytes = self.memory_bytes.unwrap_or(settings.memory_bytes);
        settings.disk_bytes = self.disk_bytes.unwrap_or(settings.disk_bytes);
        settings.block_bytes = self.block_bytes.unwrap_or(settings.block_bytes);
        settings.random_reads = self.random_reads.unwrap_or(settings.random_reads);
        settings.duration_seconds = self.duration_seconds.unwrap_or(settings.duration_seconds);
        if let Some(workloads) = &self.workloads {
            settings.workloads.clone_from(workloads);
        }
        settings.verify_results = self.verify_results.unwrap_or(settings.verify_results);
        settings.allow_on_battery = self.allow_on_battery.unwrap_or(settings.allow_on_battery);
        settings.normalized()
    }
}

/// The benchmark as the executor sees it, so tests can replace the measurement.
pub(crate) trait Measure: Send + Sync + 'static {
    /// The limits of this machine right now.
    fn limits(&self) -> Limits;

    /// Authorizes the capability and runs `run_id`, or returns its stored result.
    fn measure(
        &self,
        authority: &Authority<'_>,
        run_id: &str,
        settings: Settings,
        cancel: &Cancel,
    ) -> Result<Run, Refusal>;
}

/// The benchmark of this machine, storing its results in the state directory of the agent.
pub(crate) struct LocalMeasure {
    state_dir: PathBuf,
    channel: Option<ChannelLink>,
}

impl LocalMeasure {
    /// A benchmark that keeps its results and scratch files in `state_dir`.
    pub(crate) fn new(state_dir: PathBuf) -> Self {
        Self {
            state_dir,
            channel: None,
        }
    }

    /// The same benchmark stopping a load run when the control channel behind `channel` is lost.
    pub(crate) fn with_channel(mut self, channel: ChannelLink) -> Self {
        self.channel = Some(channel);
        self
    }
}

impl Measure for LocalMeasure {
    fn limits(&self) -> Limits {
        host_limits()
    }

    fn measure(
        &self,
        authority: &Authority<'_>,
        run_id: &str,
        settings: Settings,
        cancel: &Cancel,
    ) -> Result<Run, Refusal> {
        let store = Store::new(&self.state_dir);
        let mut runner = Runner::new(&store, &VolumeSpace, self.limits());
        if let Some(channel) = &self.channel {
            runner = runner.with_channel(channel.clone());
        }
        job::execute(authority, &runner, run_id, settings, None, cancel)
    }
}

/// Runs a benchmark after the policy allowed it once more.
pub(crate) struct RunBenchmark {
    gate: Gate,
    measure: Box<dyn Measure>,
    runs: ActiveRuns,
}

impl RunBenchmark {
    /// An executor behind `gate` that measures with `measure` and lists its runs in `runs`.
    /// Agents of containers refuse it.
    pub(crate) fn new(gate: Gate, measure: impl Measure, runs: ActiveRuns) -> Self {
        Self {
            gate,
            measure: Box::new(measure),
            runs,
        }
    }
}

impl CommandExecutor for RunBenchmark {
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
        if let Some(reason) = args.network_mismatch() {
            return Outcome::failed(INVALID_ARGUMENTS, &reason);
        }
        let settings = args.settings(&self.measure.limits());
        let run_id = args.run_id.as_deref().unwrap_or(request.id);
        let authority = self.gate.authority(Duration::ZERO, Duration::MAX);
        let (cancel, _registration) = self.runs.register(run_id);
        match self.measure.measure(&authority, run_id, settings, &cancel) {
            Ok(run) => outcome_of(&run.report),
            Err(refusal) => refused(refusal),
        }
    }
}

fn refused(refusal: Refusal) -> Outcome {
    match refusal {
        Refusal::Denied(denial) => denial::outcome_for(denial),
        Refusal::Run(error) => match error {
            RunError::InvalidRunId(_) | RunError::Settings(_) => {
                Outcome::failed(INVALID_ARGUMENTS, &error.to_string())
            }
            RunError::Busy => Outcome::unavailable(BENCHMARK_BUSY, &error.to_string()),
            RunError::Resting { .. } => Outcome::unavailable(BENCHMARK_RESTING, &error.to_string()),
            RunError::Volume(_) => Outcome::failed(BENCHMARK_VOLUME, &error.to_string()),
            RunError::Network(_) => Outcome::failed(BENCHMARK_NETWORK, &error.to_string()),
            RunError::Refused(reason) => {
                Outcome::unavailable(reason.failure_code(), &error.to_string())
            }
            RunError::Storage(_) => Outcome::failed(BENCHMARK_STORAGE, &error.to_string()),
        },
    }
}

fn outcome_of(report: &Report) -> Outcome {
    let outcome = ending(report);
    match serde_json::to_value(report.for_frame()) {
        Ok(value) => outcome.with_benchmark(value),
        Err(_) => outcome,
    }
}

fn ending(report: &Report) -> Outcome {
    match report.status {
        RunStatus::Completed => Outcome::succeeded(),
        RunStatus::Cancelled => {
            let code = report
                .stop_reason()
                .map_or(BENCHMARK_CANCELLED, StopReason::failure_code);
            let message = report.stop_reason().map_or_else(
                || {
                    format!(
                        "The benchmark {} was stopped before it finished",
                        report.run_id
                    )
                },
                |reason| {
                    format!(
                        "The benchmark {} was stopped: {}",
                        report.run_id,
                        reason.message()
                    )
                },
            );
            Outcome::failed(code, &message)
        }
        RunStatus::Failed if report.failed_verification() => Outcome::failed(
            BENCHMARK_VERIFICATION_FAILED,
            &format!(
                "The benchmark {} found wrong results, see the report for their locations",
                report.run_id
            ),
        ),
        RunStatus::Failed if report.network.is_some() => Outcome::failed(
            BENCHMARK_NETWORK,
            &report
                .network
                .as_ref()
                .and_then(|network| network.error.clone())
                .unwrap_or_else(|| format!("The network speed test {} failed", report.run_id)),
        ),
        RunStatus::Failed => Outcome::failed(BENCHMARK_FAILED, &failure_message(report)),
    }
}

fn failure_message(report: &Report) -> String {
    report
        .cases
        .iter()
        .find(|case| case.status == CaseStatus::Failed)
        .map_or_else(
            || format!("The benchmark {} failed", report.run_id),
            |case| {
                format!(
                    "The {} test failed: {}",
                    case.case.name(),
                    case.reason.as_deref().unwrap_or("no reason was recorded")
                )
            },
        )
}

#[cfg(test)]
mod tests {
    use super::super::cancel_benchmark::CancelBenchmark;
    use super::{super::testing, *};
    use crate::{
        benchmark::model::{CaseResult, Host},
        config::CONFIG_FILE,
        control::outcome::ResultStatus,
        engines::EngineState,
        policy::{Capability, Denial, Flags},
    };
    use serde_json::{Value, json};
    use std::{
        io,
        sync::{Arc, Mutex},
    };

    const COMMAND_ID: &str = "00000000-0000-4000-8000-000000000001";
    const GIB: u64 = 1 << 30;

    type Seen = Vec<(String, Settings)>;

    #[derive(Clone)]
    struct Fake {
        answer: Arc<Mutex<Option<Result<Run, Refusal>>>>,
        seen: Arc<Mutex<Seen>>,
    }

    impl Fake {
        fn answering(answer: Result<Run, Refusal>) -> Self {
            Self {
                answer: Arc::new(Mutex::new(Some(answer))),
                seen: Arc::default(),
            }
        }

        fn seen(&self) -> Seen {
            self.seen.lock().unwrap().clone()
        }
    }

    impl Measure for Fake {
        fn limits(&self) -> Limits {
            Limits::for_host(4, 8 * GIB)
        }

        fn measure(
            &self,
            _authority: &Authority<'_>,
            run_id: &str,
            settings: Settings,
            _cancel: &Cancel,
        ) -> Result<Run, Refusal> {
            self.seen
                .lock()
                .unwrap()
                .push((run_id.to_owned(), settings));
            self.answer
                .lock()
                .unwrap()
                .take()
                .unwrap_or(Err(Refusal::Run(RunError::Busy)))
        }
    }

    fn report(status: RunStatus, cases: Vec<CaseResult>) -> Report {
        Report {
            volume: None,
            network: None,
            version: 1,
            run_id: COMMAND_ID.to_owned(),
            test_version: String::from("1"),
            status,
            started_at: String::from("2026-01-01T00:00:00Z"),
            finished_at: String::from("2026-01-01T00:00:01Z"),
            host: Host {
                os: String::from("linux"),
                arch: String::from("x86_64"),
                logical_cores: 4,
            },
            settings: Settings::standard(&Limits::for_host(4, 8 * GIB)),
            cases,
            stress: None,
            stability: None,
            storage: None,
        }
    }

    fn finished(status: RunStatus, cases: Vec<CaseResult>) -> Result<Run, Refusal> {
        Ok(Run {
            report: report(status, cases),
            replayed: false,
        })
    }

    fn executor(measure: impl Measure, grant: bool) -> (tempfile::TempDir, RunBenchmark) {
        let (dir, gate) = testing::gate(Flags::default(), true, EngineState::Available);
        if grant {
            std::fs::write(dir.path().join(CONFIG_FILE), "allow_benchmark = true\n").unwrap();
        }
        (dir, RunBenchmark::new(gate, measure, ActiveRuns::default()))
    }

    fn run(executor: &RunBenchmark, args: &Value) -> Outcome {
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
    fn a_command_without_arguments_runs_the_standard_test_under_its_own_id() {
        let fake = Fake::answering(finished(RunStatus::Completed, Vec::new()));
        let (_dir, executor) = executor(fake.clone(), true);
        assert_eq!(
            summary(&run(&executor, &json!({}))).0,
            ResultStatus::Succeeded
        );
        let expected = Settings::standard(&Limits::for_host(4, 8 * GIB));
        assert_eq!(fake.seen(), [(COMMAND_ID.to_owned(), expected)]);
    }

    #[test]
    fn the_arguments_change_only_what_they_name() {
        let fake = Fake::answering(finished(RunStatus::Completed, Vec::new()));
        let (_dir, executor) = executor(fake.clone(), true);
        let args = json!({
            "runId": "nightly-1",
            "cases": ["cpu", "disk"],
            "threads": 2,
            "cpuIterations": 1000,
            "memoryBytes": 2_097_152,
            "diskBytes": 8_388_608,
            "blockBytes": 8192,
            "randomReads": 16,
        });
        run(&executor, &args);
        let mut expected = Settings::standard(&Limits::for_host(4, 8 * GIB));
        expected.cases = vec![CaseKind::Cpu, CaseKind::Disk];
        expected.threads = 2;
        expected.cpu_iterations = 1000;
        expected.memory_bytes = 2_097_152;
        expected.disk_bytes = 8_388_608;
        expected.block_bytes = 8192;
        expected.random_reads = 16;
        assert_eq!(fake.seen(), [(String::from("nightly-1"), expected)]);
    }

    #[test]
    fn malformed_arguments_never_reach_the_benchmark() {
        let fake = Fake::answering(finished(RunStatus::Completed, Vec::new()));
        let (_dir, executor) = executor(fake.clone(), true);
        for args in [
            json!({"cases": ["network"]}),
            json!({"threads": "four"}),
            json!({"path": "/etc"}),
            json!({"disk": true}),
            json!([]),
            json!("cpu"),
        ] {
            assert_eq!(
                summary(&run(&executor, &args)),
                (ResultStatus::Failed, String::from("invalidArguments")),
                "{args}"
            );
        }
        assert!(fake.seen().is_empty());
    }

    #[test]
    fn a_container_agent_refuses_without_measuring() {
        let fake = Fake::answering(finished(RunStatus::Completed, Vec::new()));
        let (dir, gate) = testing::gate(Flags::default(), false, EngineState::Available);
        std::fs::write(dir.path().join(CONFIG_FILE), "allow_benchmark = true\n").unwrap();
        let executor = RunBenchmark::new(gate, fake.clone(), ActiveRuns::default());
        assert_eq!(
            summary(&run(&executor, &json!({}))),
            (ResultStatus::Unavailable, String::from("notSupported"))
        );
        assert!(fake.seen().is_empty());
    }

    #[test]
    fn every_way_a_run_can_end_has_its_own_result() {
        let failed_case =
            CaseResult::without_metrics(CaseKind::Disk, CaseStatus::Failed, "no room");
        let cases = [
            (
                finished(RunStatus::Completed, Vec::new()),
                (ResultStatus::Succeeded, ""),
            ),
            (
                finished(RunStatus::Cancelled, Vec::new()),
                (ResultStatus::Failed, "benchmarkCancelled"),
            ),
            (
                finished(RunStatus::Failed, vec![failed_case]),
                (ResultStatus::Failed, "benchmarkFailed"),
            ),
            (
                Err(Refusal::Run(RunError::Busy)),
                (ResultStatus::Unavailable, "benchmarkBusy"),
            ),
            (
                Err(Refusal::Run(RunError::Storage(io::Error::other("disk")))),
                (ResultStatus::Failed, "benchmarkStorage"),
            ),
            (
                Err(Refusal::Denied(Denial::NotGranted(Capability::Benchmark))),
                (ResultStatus::Denied, "capabilityMissing"),
            ),
            (
                Err(Refusal::Denied(Denial::ReadOnly(Capability::Benchmark))),
                (ResultStatus::Denied, "readOnly"),
            ),
        ];
        for (answer, (status, code)) in cases {
            let (_dir, executor) = executor(Fake::answering(answer), true);
            assert_eq!(
                summary(&run(&executor, &json!({}))),
                (status, code.to_owned())
            );
        }
    }

    #[test]
    fn a_failed_test_is_named_in_the_message() {
        let failed_case =
            CaseResult::without_metrics(CaseKind::Disk, CaseStatus::Failed, "no room");
        let fake = Fake::answering(finished(RunStatus::Failed, vec![failed_case]));
        let (_dir, executor) = executor(fake, true);
        let outcome = run(&executor, &json!({}));
        assert_eq!(
            outcome.failure.unwrap().message(),
            "The disk test failed: no room"
        );
    }

    fn benchmark_of(outcome: &Outcome) -> Option<Value> {
        outcome
            .output
            .as_ref()
            .and_then(|output| output.benchmark.clone())
    }

    #[test]
    fn a_finished_run_carries_its_report_as_typed_output() {
        let case = CaseResult::without_metrics(CaseKind::Cpu, CaseStatus::Skipped, "not measured");
        let expected = serde_json::to_value(report(RunStatus::Completed, vec![case.clone()]))
            .expect("a report serializes");
        let fake = Fake::answering(finished(RunStatus::Completed, vec![case]));
        let (_dir, executor) = executor(fake, true);
        let outcome = run(&executor, &json!({}));
        assert_eq!(outcome.status, ResultStatus::Succeeded);
        assert_eq!(benchmark_of(&outcome), Some(expected));
        assert_eq!(outcome.output.unwrap().logs, None);
    }

    #[test]
    fn the_typed_report_has_exactly_the_keys_of_the_server_schema() {
        let fake = Fake::answering(finished(RunStatus::Completed, Vec::new()));
        let (_dir, executor) = executor(fake, true);
        let value = benchmark_of(&run(&executor, &json!({}))).expect("a report");
        let mut keys: Vec<&str> = value
            .as_object()
            .expect("an object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "cases",
                "finishedAt",
                "host",
                "runId",
                "settings",
                "startedAt",
                "status",
                "testVersion",
                "version"
            ]
        );
        assert_eq!(value["version"], 1);
        assert_eq!(value["runId"], COMMAND_ID);
        assert_eq!(value["status"], "completed");
    }

    #[test]
    fn a_stopped_or_failed_run_still_delivers_the_numbers_it_has() {
        let failed_case =
            CaseResult::without_metrics(CaseKind::Disk, CaseStatus::Failed, "no room");
        for (status, cases, name) in [
            (RunStatus::Cancelled, Vec::new(), "cancelled"),
            (RunStatus::Failed, vec![failed_case], "failed"),
        ] {
            let (_dir, executor) = executor(Fake::answering(finished(status, cases)), true);
            let outcome = run(&executor, &json!({}));
            assert_eq!(outcome.status, ResultStatus::Failed);
            let value = benchmark_of(&outcome).expect("the report of a run that ended early");
            assert_eq!(value["status"], name);
        }
    }

    #[test]
    fn a_refused_run_has_no_report() {
        for answer in [
            Err(Refusal::Run(RunError::Busy)),
            Err(Refusal::Denied(Denial::NotGranted(Capability::Benchmark))),
        ] {
            let (_dir, executor) = executor(Fake::answering(answer), true);
            assert_eq!(run(&executor, &json!({})).output, None);
        }
    }

    struct UntilCancelled {
        started: std::sync::mpsc::Sender<()>,
    }

    impl Measure for UntilCancelled {
        fn limits(&self) -> Limits {
            Limits::for_host(4, 8 * GIB)
        }

        fn measure(
            &self,
            _authority: &Authority<'_>,
            _run_id: &str,
            _settings: Settings,
            cancel: &Cancel,
        ) -> Result<Run, Refusal> {
            self.started.send(()).unwrap();
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while !cancel.is_cancelled() && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(5));
            }
            let status = if cancel.is_cancelled() {
                RunStatus::Cancelled
            } else {
                RunStatus::Completed
            };
            finished(status, Vec::new())
        }
    }

    #[test]
    fn a_run_that_measures_is_stopped_by_the_cancellation_and_ends_as_cancelled() {
        let runs = ActiveRuns::default();
        let (started, running) = std::sync::mpsc::channel();
        let (dir, gate) = testing::gate(Flags::default(), true, EngineState::Available);
        std::fs::write(dir.path().join(CONFIG_FILE), "allow_benchmark = true\n").unwrap();
        let starter = Arc::new(RunBenchmark::new(
            gate.clone(),
            UntilCancelled { started },
            runs.clone(),
        ));
        let stopper = CancelBenchmark::new(gate, runs.clone());
        let measuring = {
            let starter = Arc::clone(&starter);
            std::thread::spawn(move || run(&starter, &json!({"runId": COMMAND_ID})))
        };
        running.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(runs.is_active(COMMAND_ID));

        let stopped = stopper.execute(&ExecutionRequest {
            id: "00000000-0000-4000-8000-000000000009",
            args: &json!({"runId": COMMAND_ID}),
        });
        assert_eq!(summary(&stopped), (ResultStatus::Succeeded, String::new()));
        assert!(!runs.is_active(COMMAND_ID));

        let outcome = measuring.join().unwrap();
        assert_eq!(
            summary(&outcome),
            (ResultStatus::Failed, String::from("benchmarkCancelled"))
        );
        assert_eq!(benchmark_of(&outcome).unwrap()["status"], "cancelled");
    }

    #[test]
    fn a_finished_run_leaves_the_list() {
        let runs = ActiveRuns::default();
        let (dir, gate) = testing::gate(Flags::default(), true, EngineState::Available);
        std::fs::write(dir.path().join(CONFIG_FILE), "allow_benchmark = true\n").unwrap();
        let fake = Fake::answering(finished(RunStatus::Completed, Vec::new()));
        let executor = RunBenchmark::new(gate, fake, runs.clone());
        run(&executor, &json!({}));
        assert!(!runs.is_active(COMMAND_ID));
    }

    fn tiny() -> Value {
        json!({
            "cases": ["cpu", "memory"],
            "threads": 1,
            "cpuIterations": 20_000,
            "memoryBytes": 1_048_576,
        })
    }

    #[test]
    fn without_the_capability_nothing_is_measured_or_stored() {
        let state = tempfile::tempdir().unwrap();
        let (_dir, executor) = executor(LocalMeasure::new(state.path().to_path_buf()), false);
        assert_eq!(
            summary(&run(&executor, &tiny())),
            (ResultStatus::Denied, String::from("capabilityMissing"))
        );
        assert_eq!(Store::new(state.path()).load(COMMAND_ID), None);
    }

    #[test]
    fn read_only_mode_wins_over_the_grant() {
        let state = tempfile::tempdir().unwrap();
        let (dir, gate) = testing::gate(Flags::default(), true, EngineState::Available);
        std::fs::write(
            dir.path().join(CONFIG_FILE),
            "allow_benchmark = true\nread_only = true\n",
        )
        .unwrap();
        let executor = RunBenchmark::new(
            gate,
            LocalMeasure::new(state.path().to_path_buf()),
            ActiveRuns::default(),
        );
        assert_eq!(
            summary(&run(&executor, &tiny())),
            (ResultStatus::Denied, String::from("readOnly"))
        );
        assert_eq!(Store::new(state.path()).load(COMMAND_ID), None);
    }

    #[test]
    fn a_real_run_stores_its_report_and_a_second_dispatch_does_not_measure_again() {
        let state = tempfile::tempdir().unwrap();
        let (_dir, executor) = executor(LocalMeasure::new(state.path().to_path_buf()), true);
        let outcome = run(&executor, &tiny());
        assert_eq!(summary(&outcome), (ResultStatus::Succeeded, String::new()));
        let store = Store::new(state.path());
        let first = store.load(COMMAND_ID).expect("the run stored its report");
        assert_eq!(first.status, RunStatus::Completed);
        assert_eq!(first.cases.len(), 2);
        assert_eq!(
            benchmark_of(&outcome),
            Some(serde_json::to_value(&first).unwrap()),
            "the result carries the numbers the run stored"
        );

        let replay = run(&executor, &json!({"cpuIterations": 40_000}));
        assert_eq!(replay.status, ResultStatus::Succeeded);
        assert_eq!(
            benchmark_of(&replay),
            benchmark_of(&outcome),
            "a known run id answers with the stored report"
        );
        assert_eq!(store.load(COMMAND_ID), Some(first));
        assert_eq!(store.reports().len(), 1);
    }

    #[test]
    fn a_run_in_progress_makes_the_next_one_unavailable() {
        let state = tempfile::tempdir().unwrap();
        let store = Store::new(state.path());
        let lock = store.lock().unwrap().expect("the lock is free");
        let (_dir, executor) = executor(LocalMeasure::new(state.path().to_path_buf()), true);
        assert_eq!(
            summary(&run(&executor, &tiny())),
            (ResultStatus::Unavailable, String::from("benchmarkBusy"))
        );
        drop(lock);
        assert_eq!(summary(&run(&executor, &tiny())).0, ResultStatus::Succeeded);
    }

    #[test]
    fn a_volume_argument_turns_the_run_into_the_disk_test_on_that_volume() {
        let fake = Fake::answering(finished(RunStatus::Completed, Vec::new()));
        let (_dir, executor) = executor(fake.clone(), true);
        let args = json!({"runId": "volume-1", "volume": "0a1b2c3d", "cases": ["disk"]});
        assert_eq!(summary(&run(&executor, &args)).0, ResultStatus::Succeeded);
        let mut expected = Settings::volume(&Limits::for_host(4, 8 * GIB), "0a1b2c3d");
        expected.cases = vec![CaseKind::Disk];
        assert_eq!(fake.seen(), [(String::from("volume-1"), expected)]);
    }

    #[test]
    fn a_volume_argument_needs_the_disk_test_in_the_standard_mode() {
        let state = tempfile::tempdir().unwrap();
        let (_dir, executor) = executor(LocalMeasure::new(state.path().to_path_buf()), true);
        for args in [
            json!({"volume": "0a1b2c3d", "cases": ["cpu", "disk"]}),
            json!({"volume": "/Volumes/Archive", "cases": ["disk"]}),
        ] {
            assert_eq!(
                summary(&run(&executor, &args)),
                (ResultStatus::Failed, String::from("invalidArguments")),
                "{args}"
            );
        }
        assert!(Store::new(state.path()).reports().is_empty());
        let limits = Limits::for_host(4, 8 * GIB);
        let mut load = Settings::stress(&limits);
        load.volume = Some(String::from("0a1b2c3d"));
        assert_eq!(
            load.validate(&limits),
            Err(crate::benchmark::model::SettingsError::VolumeMode)
        );
    }

    #[test]
    fn a_volume_that_is_not_mounted_is_refused_with_its_own_code() {
        let state = tempfile::tempdir().unwrap();
        let (_dir, executor) = executor(LocalMeasure::new(state.path().to_path_buf()), true);
        let outcome = run(&executor, &json!({"volume": "00000000", "cases": ["disk"]}));
        assert_eq!(
            summary(&outcome),
            (ResultStatus::Failed, String::from("benchmarkVolume"))
        );
        assert!(
            outcome
                .failure
                .unwrap()
                .message()
                .contains("no mounted volume")
        );
        assert_eq!(Store::new(state.path()).load(COMMAND_ID), None);
    }

    #[test]
    fn settings_beyond_the_limits_are_refused_not_clamped() {
        let state = tempfile::tempdir().unwrap();
        let (_dir, executor) = executor(LocalMeasure::new(state.path().to_path_buf()), true);
        for args in [
            json!({"threads": 0}),
            json!({"cpuIterations": 0}),
            json!({"memoryBytes": 1}),
            json!({"cases": []}),
            json!({"cases": ["cpu", "cpu"]}),
            json!({"runId": "../escape"}),
        ] {
            assert_eq!(
                summary(&run(&executor, &args)),
                (ResultStatus::Failed, String::from("invalidArguments")),
                "{args}"
            );
        }
        assert!(Store::new(state.path()).reports().is_empty());
    }
}
