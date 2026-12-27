//! The `cleanup` executor: removes the Docker objects a user selected from the cleanup inventory.
//!
//! The removal itself lives in [`crate::cleanup`]. This executor decodes the selection, hands it to
//! the cleanup job, which authorizes the `cleanup` and `dockerControl` capabilities and checks every
//! object again right before it is removed, and maps the per-item results onto one command result.
//! A command never removes anything it did not name: there is no pattern, no prune and no path.
//!
//! The result carries the outcome per item as typed `output.cleanup` whatever the job ended with, so
//! the server sees the status, the attempts and the measured freed size of every item. The report
//! as text in `output.logs` stays as the fallback for a server that does not read the typed form,
//! and the failure message names the first problem when an item failed.

use super::{
    super::{
        denial,
        executor::{CommandExecutor, ExecutionRequest},
        outcome::Outcome,
        payload::{CleanupReport, ItemReport, ItemStatus},
    },
    Gate, INVALID_ARGUMENTS, NOT_SUPPORTED, arguments, not_a_host,
};
use crate::{
    cleanup::{
        ResourceKind,
        engine::{ItemResult, Outcome as Cleaned, Request, Selection, Status},
        job::{self, Refusal},
    },
    engine_access::Access,
    policy::Authority,
};
use serde::Deserialize;
use std::{fmt::Write, sync::atomic::AtomicBool, time::Duration};

pub(crate) mod local;

/// The command kind of a cleanup.
pub(crate) const KIND: &str = "cleanup";
/// The error code of a job in which an item could not be removed.
pub(crate) const CLEANUP_FAILED: &str = "cleanupFailed";
/// The error code of a job that was stopped before every item had its turn.
pub(crate) const CLEANUP_CANCELLED: &str = "cleanupCancelled";

const MAX_TEXT_CHARS: usize = 512;
const SUMMARY_PROBLEMS: usize = 3;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Arguments {
    items: Vec<Item>,
    #[serde(default)]
    dry_run: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    id: String,
    kind: ResourceKind,
    name: String,
    instance: String,
}

impl Arguments {
    fn request(self) -> Result<Request, Outcome> {
        let items = self
            .items
            .into_iter()
            .map(Item::selection)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Request {
            items,
            dry_run: self.dry_run,
        })
    }
}

impl Item {
    fn selection(self) -> Result<Selection, Outcome> {
        let bounded = |text: &str| !text.is_empty() && text.chars().count() <= MAX_TEXT_CHARS;
        if ![&self.id, &self.name, &self.instance]
            .into_iter()
            .all(|text| bounded(text))
        {
            return Err(Outcome::failed(
                INVALID_ARGUMENTS,
                "Every selected item needs an id, a name and an instance of at most 512 characters",
            ));
        }
        Ok(Selection {
            id: self.id,
            kind: self.kind,
            name: self.name,
            instance: self.instance,
        })
    }
}

/// The cleanup job as the executor sees it, so tests can replace the engine behind it.
pub(crate) trait Cleaner: Send + Sync + 'static {
    /// Authorizes and runs `request`, or says why it did not start.
    fn clean(
        &self,
        authority: &Authority<'_>,
        request: &Request,
        cancel: &AtomicBool,
    ) -> Result<Cleaned, Refusal>;
}

/// The cleanup of the local Docker daemon.
pub(crate) struct DockerCleaner;

impl Cleaner for DockerCleaner {
    fn clean(
        &self,
        authority: &Authority<'_>,
        request: &Request,
        cancel: &AtomicBool,
    ) -> Result<Cleaned, Refusal> {
        job::execute(authority, request, None, cancel)
    }
}

/// Removes selected objects after the policy allowed it once more.
pub(crate) struct Cleanup {
    gate: Gate,
    cleaner: Box<dyn Cleaner>,
}

impl Cleanup {
    /// An executor behind `gate` that cleans with `cleaner`. Agents of containers refuse it.
    pub(crate) fn new(gate: Gate, cleaner: impl Cleaner) -> Self {
        Self {
            gate,
            cleaner: Box::new(cleaner),
        }
    }
}

impl CommandExecutor for Cleanup {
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
        let job = match args.request() {
            Ok(job) => job,
            Err(outcome) => return outcome,
        };
        let authority = self.gate.authority(Duration::ZERO, Duration::MAX);
        match self
            .cleaner
            .clean(&authority, &job, &AtomicBool::new(false))
        {
            Ok(cleaned) => outcome_of(&cleaned),
            Err(refusal) => refused(refusal),
        }
    }
}

fn refused(refusal: Refusal) -> Outcome {
    match refusal {
        Refusal::Invalid(error) => Outcome::failed(INVALID_ARGUMENTS, &error.to_string()),
        Refusal::Denied(denial) => denial::outcome_for(denial),
        Refusal::Engine(access) => match access {
            Access::Denied => Outcome::denied(
                denial::ENGINE_DENIED,
                "The Docker engine denies this account",
            ),
            Access::Unknown => Outcome::unavailable(
                denial::ENGINE_UNKNOWN,
                "The state of the Docker engine is not known",
            ),
            Access::Unsupported => {
                Outcome::unavailable(NOT_SUPPORTED, "This machine cannot clean up Docker")
            }
            Access::Available | Access::Unavailable => Outcome::unavailable(
                denial::ENGINE_UNAVAILABLE,
                "The Docker engine cannot be reached",
            ),
        },
    }
}

fn outcome_of(cleaned: &Cleaned) -> Outcome {
    let outcome = ending(cleaned);
    match typed(cleaned) {
        Some(report) => outcome.with_cleanup(report),
        None => outcome,
    }
}

fn typed(cleaned: &Cleaned) -> Option<CleanupReport> {
    CleanupReport::new(
        cleaned.dry_run,
        cleaned.results.iter().map(item_report).collect(),
    )
}

fn item_report(item: &ItemResult) -> ItemReport {
    ItemReport {
        id: item.id.clone(),
        status: item_status(item.status),
        attempts: item.attempts,
        retryable: item.retryable,
        estimated_bytes: item.estimated_bytes,
        reclaimed_bytes: item.reclaimed_bytes,
        message: item.message.clone(),
    }
}

fn item_status(status: Status) -> ItemStatus {
    match status {
        Status::Removed => ItemStatus::Removed,
        Status::WouldRemove => ItemStatus::WouldRemove,
        Status::SkippedInUse => ItemStatus::SkippedInUse,
        Status::SkippedMissing => ItemStatus::SkippedMissing,
        Status::Unsupported => ItemStatus::Unsupported,
        Status::Failed => ItemStatus::Failed,
        Status::Cancelled => ItemStatus::Cancelled,
    }
}

fn ending(cleaned: &Cleaned) -> Outcome {
    let totals = cleaned.totals;
    if totals.failed > 0 {
        Outcome::failed(CLEANUP_FAILED, &problems(cleaned, Status::Failed))
    } else if totals.cancelled > 0 {
        Outcome::failed(CLEANUP_CANCELLED, &problems(cleaned, Status::Cancelled))
    } else if totals.unsupported > 0 {
        Outcome::unavailable(NOT_SUPPORTED, &problems(cleaned, Status::Unsupported))
    } else {
        Outcome::succeeded_with_logs(report(cleaned))
    }
}

fn label(status: Status) -> &'static str {
    match status {
        Status::Removed => "removed",
        Status::WouldRemove => "would remove",
        Status::SkippedInUse => "skipped, in use",
        Status::SkippedMissing => "skipped, missing",
        Status::Unsupported => "unsupported",
        Status::Failed => "failed",
        Status::Cancelled => "cancelled",
    }
}

fn counts(cleaned: &Cleaned) -> String {
    let totals = cleaned.totals;
    format!(
        "{} removed ({} bytes reclaimed), {} would be removed, {} skipped in use, {} skipped missing, {} unsupported, {} failed, {} cancelled",
        totals.removed,
        totals.reclaimed_bytes,
        totals.would_remove,
        totals.skipped_in_use,
        totals.skipped_missing,
        totals.unsupported,
        totals.failed,
        totals.cancelled,
    )
}

fn line(item: &ItemResult) -> String {
    let mut text = format!("{}: {}", label(item.status), item.id);
    if let Some(message) = &item.message {
        let _ = write!(text, " ({message})");
    }
    text
}

fn report(cleaned: &Cleaned) -> String {
    let mut text = String::new();
    for item in &cleaned.results {
        let _ = writeln!(text, "{}", line(item));
    }
    let heading = if cleaned.dry_run {
        "Dry run"
    } else {
        "Cleanup"
    };
    let _ = write!(text, "{heading}: {}", counts(cleaned));
    text
}

fn problems(cleaned: &Cleaned, status: Status) -> String {
    let listed: Vec<String> = cleaned
        .results
        .iter()
        .filter(|item| item.status == status)
        .take(SUMMARY_PROBLEMS)
        .map(line)
        .collect();
    format!("{}. {}", counts(cleaned), listed.join("; "))
}

#[cfg(test)]
mod tests {
    use super::{super::testing, *};
    use crate::{
        cleanup::engine::{CleanupExecutor, ExecError, MAX_ITEMS, Probe, RequestError},
        config::CONFIG_FILE,
        control::outcome::ResultStatus,
        engines::EngineState,
        policy::{Capability, Denial, Flags},
    };
    use serde_json::{Value, json};
    use std::{
        collections::BTreeMap,
        sync::{Arc, Mutex, atomic::Ordering},
    };

    const COMMAND_ID: &str = "00000000-0000-4000-8000-000000000001";
    const INSTANCE: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[derive(Clone, Copy)]
    enum Fate {
        Removes(u64),
        InUse,
        Gone,
        Breaks,
        Foreign,
    }

    struct Driver<'a> {
        fates: &'a BTreeMap<String, Fate>,
        removed: &'a Mutex<Vec<String>>,
    }

    impl CleanupExecutor for Driver<'_> {
        fn probe(&mut self, item: &Selection) -> Result<Probe, ExecError> {
            match self.fates.get(&item.id).copied().unwrap_or(Fate::Gone) {
                Fate::Gone => Ok(Probe::Missing),
                Fate::InUse => Ok(Probe::Present {
                    in_use: true,
                    estimated_bytes: None,
                }),
                Fate::Foreign => Err(ExecError::Unsupported),
                Fate::Removes(_) | Fate::Breaks => Ok(Probe::Present {
                    in_use: false,
                    estimated_bytes: Some(10),
                }),
            }
        }

        fn remove(&mut self, item: &Selection) -> Result<Option<u64>, ExecError> {
            match self.fates.get(&item.id).copied() {
                Some(Fate::Removes(bytes)) => {
                    self.removed.lock().unwrap().push(item.id.clone());
                    Ok(Some(bytes))
                }
                _ => Err(ExecError::Failed {
                    message: String::from("docker refused"),
                    retryable: true,
                }),
            }
        }
    }

    #[derive(Clone, Default)]
    struct Fake {
        fates: Arc<BTreeMap<String, Fate>>,
        requests: Arc<Mutex<Vec<Request>>>,
        removed: Arc<Mutex<Vec<String>>>,
        refusal: Arc<Mutex<Option<Refusal>>>,
        cancelled: bool,
    }

    impl Fake {
        fn with(fates: &[(&str, Fate)]) -> Self {
            Self {
                fates: Arc::new(
                    fates
                        .iter()
                        .map(|(id, fate)| ((*id).to_owned(), *fate))
                        .collect(),
                ),
                ..Self::default()
            }
        }

        fn refusing(refusal: Refusal) -> Self {
            let fake = Self::default();
            *fake.refusal.lock().unwrap() = Some(refusal);
            fake
        }

        fn requests(&self) -> Vec<Request> {
            self.requests.lock().unwrap().clone()
        }

        fn removed(&self) -> Vec<String> {
            self.removed.lock().unwrap().clone()
        }
    }

    impl Cleaner for Fake {
        fn clean(
            &self,
            _authority: &Authority<'_>,
            request: &Request,
            cancel: &AtomicBool,
        ) -> Result<Cleaned, Refusal> {
            self.requests.lock().unwrap().push(request.clone());
            if let Some(refusal) = self.refusal.lock().unwrap().take() {
                return Err(refusal);
            }
            cancel.store(self.cancelled, Ordering::SeqCst);
            let mut driver = Driver {
                fates: &self.fates,
                removed: &self.removed,
            };
            crate::cleanup::engine::run(&mut driver, request, cancel).map_err(Refusal::Invalid)
        }
    }

    fn item(id: &str) -> Value {
        json!({"id": id, "kind": "image", "name": "nginx:1", "instance": INSTANCE})
    }

    fn executor(cleaner: impl Cleaner, grant: &str) -> (tempfile::TempDir, Cleanup) {
        let (dir, gate) = testing::gate(Flags::default(), true, EngineState::Available);
        std::fs::write(dir.path().join(CONFIG_FILE), grant).unwrap();
        (dir, Cleanup::new(gate, cleaner))
    }

    const GRANT: &str = "allow_cleanup = true\nallow_workload_management = true\n";

    fn run(executor: &Cleanup, args: &Value) -> Outcome {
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

    fn logs(outcome: &Outcome) -> String {
        outcome
            .output
            .as_ref()
            .and_then(|output| output.logs.clone())
            .unwrap_or_default()
    }

    #[test]
    fn the_selection_reaches_the_job_exactly_as_named() {
        let fake = Fake::with(&[("a", Fate::Removes(1))]);
        let (_dir, executor) = executor(fake.clone(), GRANT);
        let args = json!({"items": [item("a")], "dryRun": true});
        assert_eq!(summary(&run(&executor, &args)).0, ResultStatus::Succeeded);
        let requests = fake.requests();
        assert_eq!(requests.len(), 1);
        assert!(requests[0].dry_run);
        assert_eq!(
            requests[0].items,
            [Selection {
                id: String::from("a"),
                kind: ResourceKind::Image,
                name: String::from("nginx:1"),
                instance: INSTANCE.to_owned(),
            }]
        );
        assert!(fake.removed().is_empty(), "a dry run removes nothing");
    }

    #[test]
    fn without_dry_run_the_objects_are_removed_and_reported() {
        let fake = Fake::with(&[
            ("a", Fate::Removes(1_000)),
            ("b", Fate::InUse),
            ("c", Fate::Gone),
        ]);
        let (_dir, executor) = executor(fake.clone(), GRANT);
        let args = json!({"items": [item("a"), item("b"), item("c")]});
        let outcome = run(&executor, &args);
        assert_eq!(summary(&outcome), (ResultStatus::Succeeded, String::new()));
        assert_eq!(fake.removed(), ["a"]);
        let report = logs(&outcome);
        assert!(report.contains("removed: a"), "{report}");
        assert!(report.contains("skipped, in use: b"), "{report}");
        assert!(report.contains("skipped, missing: c"), "{report}");
        assert!(
            report.ends_with("Cleanup: 1 removed (1000 bytes reclaimed), 0 would be removed, 1 skipped in use, 1 skipped missing, 0 unsupported, 0 failed, 0 cancelled"),
            "{report}"
        );
    }

    #[test]
    fn a_failed_item_fails_the_command_and_names_the_item() {
        let fake = Fake::with(&[("a", Fate::Removes(1)), ("b", Fate::Breaks)]);
        let (_dir, executor) = executor(fake.clone(), GRANT);
        let outcome = run(&executor, &json!({"items": [item("a"), item("b")]}));
        assert_eq!(
            summary(&outcome),
            (ResultStatus::Failed, String::from("cleanupFailed"))
        );
        let message = outcome.failure.unwrap();
        assert!(message.message().contains("failed: b (docker refused)"));
        assert_eq!(fake.removed(), ["a"], "the other items still ran");
    }

    #[test]
    fn items_of_a_kind_that_cannot_be_removed_are_unavailable() {
        let fake = Fake::with(&[("a", Fate::Foreign)]);
        let (_dir, executor) = executor(fake, GRANT);
        assert_eq!(
            summary(&run(&executor, &json!({"items": [item("a")]}))),
            (ResultStatus::Unavailable, String::from("notSupported"))
        );
    }

    #[test]
    fn a_job_that_was_stopped_reports_the_items_it_never_reached() {
        let fake = Fake {
            cancelled: true,
            ..Fake::with(&[("a", Fate::Removes(1))])
        };
        let (_dir, executor) = executor(fake.clone(), GRANT);
        assert_eq!(
            summary(&run(&executor, &json!({"items": [item("a")]}))),
            (ResultStatus::Failed, String::from("cleanupCancelled"))
        );
        assert!(fake.removed().is_empty());
    }

    fn typed(outcome: &Outcome) -> Value {
        let report = outcome
            .output
            .as_ref()
            .and_then(|output| output.cleanup.as_ref())
            .expect("a typed cleanup report");
        serde_json::to_value(report).unwrap()
    }

    #[test]
    fn the_typed_outcome_names_every_item_with_its_measured_size() {
        let fake = Fake::with(&[
            ("a", Fate::Removes(1_000)),
            ("b", Fate::InUse),
            ("c", Fate::Gone),
        ]);
        let (_dir, executor) = executor(fake, GRANT);
        let outcome = run(
            &executor,
            &json!({"items": [item("a"), item("b"), item("c")]}),
        );
        assert_eq!(
            typed(&outcome),
            json!({
                "dryRun": false,
                "results": [
                    {"id": "a", "status": "removed", "attempts": 1, "retryable": false,
                     "estimatedBytes": 10, "reclaimedBytes": 1000},
                    {"id": "b", "status": "skippedInUse", "attempts": 1, "retryable": false,
                     "message": "it is used now"},
                    {"id": "c", "status": "skippedMissing", "attempts": 1, "retryable": false,
                     "message": "it no longer exists as it was selected"},
                ],
            })
        );
        assert!(
            logs(&outcome).contains("removed: a"),
            "the text stays as the fallback"
        );
    }

    #[test]
    fn a_dry_run_is_typed_as_a_dry_run_without_freed_bytes() {
        let fake = Fake::with(&[("a", Fate::Removes(1_000))]);
        let (_dir, executor) = executor(fake, GRANT);
        let outcome = run(&executor, &json!({"items": [item("a")], "dryRun": true}));
        let report = typed(&outcome);
        assert_eq!(report["dryRun"], true);
        assert_eq!(report["results"][0]["status"], "wouldRemove");
        assert_eq!(report["results"][0]["estimatedBytes"], 10);
        assert!(report["results"][0].get("reclaimedBytes").is_none());
    }

    #[test]
    fn a_failed_job_still_reports_every_item_typed() {
        let fake = Fake::with(&[("a", Fate::Removes(7)), ("b", Fate::Breaks)]);
        let (_dir, executor) = executor(fake, GRANT);
        let outcome = run(&executor, &json!({"items": [item("a"), item("b")]}));
        assert_eq!(outcome.status, ResultStatus::Failed);
        let report = typed(&outcome);
        assert_eq!(report["results"][0]["status"], "removed");
        assert_eq!(report["results"][0]["reclaimedBytes"], 7);
        assert_eq!(report["results"][1]["status"], "failed");
        assert_eq!(report["results"][1]["retryable"], true);
        assert_eq!(report["results"][1]["message"], "docker refused");
    }

    #[test]
    fn unsupported_and_stopped_items_are_typed_too() {
        let fake = Fake::with(&[("a", Fate::Foreign)]);
        let (_dir, unsupporting) = executor(fake, GRANT);
        let outcome = run(&unsupporting, &json!({"items": [item("a")]}));
        assert_eq!(outcome.status, ResultStatus::Unavailable);
        assert_eq!(typed(&outcome)["results"][0]["status"], "unsupported");

        let stopped = Fake {
            cancelled: true,
            ..Fake::with(&[("a", Fate::Removes(1))])
        };
        let (_dir, stopping) = executor(stopped, GRANT);
        let outcome = run(&stopping, &json!({"items": [item("a")]}));
        assert_eq!(typed(&outcome)["results"][0]["status"], "cancelled");
    }

    #[test]
    fn a_job_beyond_the_schema_maximum_is_reported_as_text_only() {
        let ids: Vec<String> = (0..65).map(|number| format!("i{number}")).collect();
        let fates: Vec<(&str, Fate)> = ids.iter().map(|id| (id.as_str(), Fate::Gone)).collect();
        let (_dir, executor) = executor(Fake::with(&fates), GRANT);
        let items: Vec<Value> = ids.iter().map(|id| item(id)).collect();
        let outcome = run(&executor, &json!({"items": items}));
        assert_eq!(outcome.status, ResultStatus::Succeeded);
        assert_eq!(outcome.output.as_ref().unwrap().cleanup, None);
        assert!(logs(&outcome).contains("65 skipped missing"));
    }

    #[test]
    fn refusals_carry_no_typed_outcome() {
        let (_dir, executor) = executor(
            Fake::refusing(Refusal::Denied(Denial::NotGranted(Capability::Cleanup))),
            GRANT,
        );
        assert_eq!(run(&executor, &json!({"items": [item("a")]})).output, None);
    }

    #[test]
    fn malformed_selections_never_reach_the_job() {
        let fake = Fake::default();
        let (_dir, executor) = executor(fake.clone(), GRANT);
        let long = "x".repeat(513);
        for args in [
            json!({}),
            json!({"items": "a"}),
            json!({"items": [item("a")], "force": true}),
            json!({"items": [{"id": "a", "kind": "image", "name": "n"}]}),
            json!({"items": [{"id": "a", "kind": "prune", "name": "n", "instance": "i"}]}),
            json!({"items": [{"id": "a", "kind": "image", "name": "n", "instance": "i", "path": "/"}]}),
            json!({"items": [{"id": "", "kind": "image", "name": "n", "instance": "i"}]}),
            json!({"items": [{"id": long, "kind": "image", "name": "n", "instance": "i"}]}),
            json!({"items": [item("a")], "dryRun": "yes"}),
            json!([]),
        ] {
            assert_eq!(
                summary(&run(&executor, &args)),
                (ResultStatus::Failed, String::from("invalidArguments")),
                "{args}"
            );
        }
        assert!(fake.requests().is_empty());
    }

    #[test]
    fn an_empty_oversized_or_duplicate_selection_is_refused_by_the_job() {
        let fake = Fake::default();
        let (_dir, executor) = executor(fake.clone(), GRANT);
        let too_many: Vec<Value> = (0..=MAX_ITEMS).map(|n| item(&format!("i{n}"))).collect();
        for args in [
            json!({"items": []}),
            json!({"items": too_many}),
            json!({"items": [item("a"), item("a")]}),
        ] {
            assert_eq!(
                summary(&run(&executor, &args)),
                (ResultStatus::Failed, String::from("invalidArguments"))
            );
        }
        assert!(fake.removed().is_empty());
    }

    #[test]
    fn every_refusal_of_the_job_has_its_own_result() {
        let cases = [
            (
                Refusal::Denied(Denial::NotGranted(Capability::Cleanup)),
                (ResultStatus::Denied, "capabilityMissing"),
            ),
            (
                Refusal::Denied(Denial::ReadOnly(Capability::Cleanup)),
                (ResultStatus::Denied, "readOnly"),
            ),
            (
                Refusal::Invalid(RequestError::Empty),
                (ResultStatus::Failed, "invalidArguments"),
            ),
            (
                Refusal::Engine(Access::Unavailable),
                (ResultStatus::Unavailable, "engineUnavailable"),
            ),
            (
                Refusal::Engine(Access::Denied),
                (ResultStatus::Denied, "engineDenied"),
            ),
            (
                Refusal::Engine(Access::Unknown),
                (ResultStatus::Unavailable, "engineUnknown"),
            ),
            (
                Refusal::Engine(Access::Unsupported),
                (ResultStatus::Unavailable, "notSupported"),
            ),
        ];
        for (refusal, (status, code)) in cases {
            let (_dir, executor) = executor(Fake::refusing(refusal), GRANT);
            assert_eq!(
                summary(&run(&executor, &json!({"items": [item("a")]}))),
                (status, code.to_owned())
            );
        }
    }

    #[test]
    fn a_container_agent_refuses_without_touching_the_job() {
        let fake = Fake::with(&[("a", Fate::Removes(1))]);
        let (dir, gate) = testing::gate(Flags::default(), false, EngineState::Available);
        std::fs::write(dir.path().join(CONFIG_FILE), GRANT).unwrap();
        let executor = Cleanup::new(gate, fake.clone());
        assert_eq!(
            summary(&run(&executor, &json!({"items": [item("a")]}))),
            (ResultStatus::Unavailable, String::from("notSupported"))
        );
        assert!(fake.requests().is_empty());
    }

    #[test]
    fn the_real_job_refuses_by_effective_capability_before_it_reaches_docker() {
        let args = json!({"items": [item("a")]});
        let cases = [
            ("", "capabilityMissing"),
            ("allow_cleanup = true\n", "capabilityMissing"),
            ("allow_workload_management = true\n", "capabilityMissing"),
            (
                "allow_cleanup = true\nallow_workload_management = true\nallow_docker_control = false\n",
                "capabilityMissing",
            ),
            (
                "allow_cleanup = true\nallow_workload_management = true\nread_only = true\n",
                "readOnly",
            ),
        ];
        for (grant, code) in cases {
            let (_dir, executor) = executor(DockerCleaner, grant);
            assert_eq!(
                summary(&run(&executor, &args)),
                (ResultStatus::Denied, code.to_owned()),
                "{grant:?}"
            );
        }
    }

    fn local(executor: &Cleanup, dry_run: bool, items: Vec<Value>) -> Value {
        serde_json::to_value(local::run_with(executor, COMMAND_ID, dry_run, items)).unwrap()
    }

    #[test]
    fn a_local_dry_run_changes_nothing_and_answers_with_the_command_id() {
        let fake = Fake::with(&[("a", Fate::Removes(1_000))]);
        let (_dir, executor) = executor(fake.clone(), GRANT);
        let answer = local(&executor, true, vec![item("a")]);
        assert_eq!(answer["id"], COMMAND_ID);
        assert_eq!(answer["status"], "succeeded");
        assert_eq!(answer["output"]["cleanup"]["dryRun"], true);
        assert_eq!(
            answer["output"]["cleanup"]["results"][0]["status"],
            "wouldRemove"
        );
        assert!(fake.requests()[0].dry_run);
        assert!(fake.removed().is_empty());
    }

    #[test]
    fn a_local_cleanup_reports_every_item_and_skips_a_moved_selection() {
        let fake = Fake::with(&[
            ("a", Fate::Removes(1_000)),
            ("b", Fate::InUse),
            ("c", Fate::Gone),
        ]);
        let (_dir, executor) = executor(fake.clone(), GRANT);
        let answer = local(&executor, false, vec![item("a"), item("b"), item("c")]);
        let statuses: Vec<&Value> = answer["output"]["cleanup"]["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|result| &result["status"])
            .collect();
        assert_eq!(statuses, ["removed", "skippedInUse", "skippedMissing"]);
        assert_eq!(
            answer["output"]["cleanup"]["results"][0]["reclaimedBytes"],
            1_000
        );
        assert_eq!(fake.removed(), ["a"]);
    }

    #[test]
    fn a_local_cleanup_is_refused_in_read_only_mode_before_it_reaches_docker() {
        let (_dir, executor) = executor(
            DockerCleaner,
            "allow_cleanup = true\nallow_workload_management = true\nread_only = true\n",
        );
        let answer = local(&executor, false, vec![item("a")]);
        assert_eq!(answer["status"], "denied");
        assert_eq!(answer["failure"]["code"], "readOnly");
        assert_eq!(answer["output"], Value::Null);
    }

    #[test]
    fn a_local_cleanup_is_refused_without_the_capabilities() {
        let (_dir, executor) = executor(DockerCleaner, "allow_cleanup = true\n");
        let answer = local(&executor, true, vec![item("a")]);
        assert_eq!(answer["status"], "denied");
        assert_eq!(answer["failure"]["code"], "capabilityMissing");
    }

    #[test]
    fn a_local_cleanup_with_a_malformed_selection_never_reaches_the_job() {
        let fake = Fake::default();
        let (_dir, executor) = executor(fake.clone(), GRANT);
        let answer = local(&executor, false, vec![json!({"id": "a", "path": "/"})]);
        assert_eq!(answer["failure"]["code"], "invalidArguments");
        assert!(fake.requests().is_empty());
    }

    #[test]
    fn a_second_local_cleanup_is_answered_as_unavailable_while_one_runs() {
        let answer = serde_json::to_value(local::busy(COMMAND_ID)).unwrap();
        assert_eq!(answer["id"], COMMAND_ID);
        assert_eq!(answer["status"], "unavailable");
        assert_eq!(answer["failure"]["code"], local::CLEANUP_RUNNING);
    }
}
