use super::*;
use std::collections::{BTreeMap, VecDeque};

#[derive(Clone)]
struct Object {
    instance: String,
    in_use: bool,
    bytes: Option<u64>,
}

#[derive(Default)]
struct Fake {
    world: BTreeMap<String, Object>,
    removals: Vec<String>,
    remove_errors: BTreeMap<String, VecDeque<ExecError>>,
    probe_error: Option<ExecError>,
    unsupported: BTreeSet<String>,
    protected: BTreeSet<String>,
    use_after_failed_remove: BTreeSet<String>,
    vanish_after_failed_remove: BTreeSet<String>,
    cancel_after_first_removal: Option<&'static AtomicBool>,
}

impl Fake {
    fn with(items: &[(&str, bool, Option<u64>)]) -> Self {
        let mut fake = Self::default();
        for (id, in_use, bytes) in items {
            fake.world.insert(
                (*id).to_owned(),
                Object {
                    instance: format!("instance-{id}"),
                    in_use: *in_use,
                    bytes: *bytes,
                },
            );
        }
        fake
    }

    fn fail_removal(&mut self, id: &str, errors: Vec<ExecError>) {
        self.remove_errors.insert(id.to_owned(), errors.into());
    }
}

impl CleanupExecutor for Fake {
    fn probe(&mut self, item: &Selection) -> Result<Probe, ExecError> {
        if let Some(error) = &self.probe_error {
            return Err(error.clone());
        }
        if self.unsupported.contains(&item.id) {
            return Err(ExecError::Unsupported);
        }
        if self.protected.contains(&item.id) {
            return Ok(Probe::Protected {
                reason: "protected by the label nodestats.cleanup=keep".to_owned(),
            });
        }
        Ok(match self.world.get(&item.id) {
            Some(object) if object.instance == item.instance => Probe::Present {
                in_use: object.in_use,
                estimated_bytes: object.bytes,
            },
            _ => Probe::Missing,
        })
    }

    fn remove(&mut self, item: &Selection) -> Result<Option<u64>, ExecError> {
        if let Some(error) = self
            .remove_errors
            .get_mut(&item.id)
            .and_then(VecDeque::pop_front)
        {
            if let (true, Some(object)) = (
                self.use_after_failed_remove.contains(&item.id),
                self.world.get_mut(&item.id),
            ) {
                object.in_use = true;
            }
            if self.vanish_after_failed_remove.contains(&item.id) {
                self.world.remove(&item.id);
            }
            return Err(error);
        }
        let object = self.world.remove(&item.id);
        self.removals.push(item.id.clone());
        if let Some(flag) = self.cancel_after_first_removal {
            flag.store(true, Ordering::SeqCst);
        }
        Ok(object.and_then(|object| object.bytes))
    }
}

fn selection(id: &str) -> Selection {
    Selection {
        id: id.to_owned(),
        kind: ResourceKind::Volume,
        name: id.to_owned(),
        instance: format!("instance-{id}"),
    }
}

fn request(ids: &[&str], dry_run: bool) -> Request {
    Request {
        items: ids.iter().map(|id| selection(id)).collect(),
        dry_run,
    }
}

fn no_cancel() -> AtomicBool {
    AtomicBool::new(false)
}

fn status_of(outcome: &Outcome, id: &str) -> Status {
    outcome
        .results
        .iter()
        .find(|result| result.id == id)
        .unwrap()
        .status
}

fn transient() -> ExecError {
    ExecError::Failed {
        message: "Docker refused or did not finish the removal".to_owned(),
        retryable: true,
    }
}

#[test]
fn a_dry_run_validates_everything_and_removes_nothing() {
    let mut fake = Fake::with(&[
        ("a", false, Some(100)),
        ("b", true, Some(50)),
        ("c", false, None),
    ]);
    let outcome = run(
        &mut fake,
        &request(&["a", "b", "c", "gone"], true),
        &no_cancel(),
    )
    .unwrap();
    assert!(outcome.dry_run);
    assert!(fake.removals.is_empty());
    assert_eq!(status_of(&outcome, "a"), Status::WouldRemove);
    assert_eq!(status_of(&outcome, "b"), Status::SkippedInUse);
    assert_eq!(status_of(&outcome, "c"), Status::WouldRemove);
    assert_eq!(status_of(&outcome, "gone"), Status::SkippedMissing);
    assert_eq!(outcome.results[0].estimated_bytes, Some(100));
    assert_eq!(outcome.totals.would_remove, 2);
    assert_eq!(outcome.totals.reclaimed_bytes, 0);
    assert_eq!(fake.world.len(), 3);
}

#[test]
fn a_real_run_removes_unused_items_and_reports_what_it_freed() {
    let mut fake = Fake::with(&[("a", false, Some(100)), ("b", false, Some(250))]);
    let outcome = run(&mut fake, &request(&["a", "b"], false), &no_cancel()).unwrap();
    assert_eq!(fake.removals, vec!["a".to_owned(), "b".to_owned()]);
    assert_eq!(outcome.totals.removed, 2);
    assert_eq!(outcome.totals.reclaimed_bytes, 350);
    assert!(outcome.results.iter().all(|result| result.attempts == 1));
    assert!(fake.world.is_empty());
}

#[test]
fn an_object_that_became_used_since_the_inventory_is_skipped_not_removed() {
    let mut fake = Fake::with(&[("a", true, Some(100)), ("b", false, Some(10))]);
    let outcome = run(&mut fake, &request(&["a", "b"], false), &no_cancel()).unwrap();
    assert_eq!(status_of(&outcome, "a"), Status::SkippedInUse);
    assert_eq!(fake.removals, vec!["b".to_owned()]);
    assert!(fake.world.contains_key("a"));
}

#[test]
fn an_object_that_was_recreated_under_the_same_name_is_left_alone() {
    let mut fake = Fake::with(&[("a", false, Some(100))]);
    fake.world.get_mut("a").unwrap().instance = "a-newer-instance".to_owned();
    let outcome = run(&mut fake, &request(&["a"], false), &no_cancel()).unwrap();
    assert_eq!(status_of(&outcome, "a"), Status::SkippedMissing);
    assert!(fake.removals.is_empty());
    assert!(fake.world.contains_key("a"));
}

#[test]
fn a_partial_failure_keeps_the_other_items_and_marks_the_failed_one_retryable() {
    let mut fake = Fake::with(&[
        ("a", false, Some(1)),
        ("b", false, Some(2)),
        ("c", false, Some(3)),
    ]);
    fake.fail_removal("b", vec![transient()]);
    let outcome = run(&mut fake, &request(&["a", "b", "c"], false), &no_cancel()).unwrap();
    assert_eq!(status_of(&outcome, "a"), Status::Removed);
    assert_eq!(status_of(&outcome, "b"), Status::Failed);
    assert_eq!(status_of(&outcome, "c"), Status::Removed);
    assert_eq!(outcome.totals.removed, 2);
    assert_eq!(outcome.totals.failed, 1);
    assert_eq!(outcome.retryable_ids(), vec!["b"]);
    let failed = &outcome.results[1];
    assert!(failed.retryable);
    assert!(
        failed
            .message
            .as_deref()
            .unwrap()
            .contains("Docker refused")
    );
    assert!(fake.world.contains_key("b"));
}

#[test]
fn a_retry_runs_only_the_failed_item_and_counts_the_attempt() {
    let mut fake = Fake::with(&[
        ("a", false, Some(1)),
        ("b", false, Some(2)),
        ("c", false, Some(3)),
    ]);
    fake.fail_removal("b", vec![transient()]);
    let job = request(&["a", "b", "c"], false);
    let first = run(&mut fake, &job, &no_cancel()).unwrap();
    fake.removals.clear();

    let second = retry(&mut fake, &job, &first, &no_cancel()).unwrap();
    assert_eq!(fake.removals, vec!["b".to_owned()]);
    assert_eq!(status_of(&second, "b"), Status::Removed);
    assert_eq!(second.results[1].attempts, 2);
    assert_eq!(second.results[0], first.results[0]);
    assert_eq!(second.results[2], first.results[2]);
    assert_eq!(second.totals.removed, 3);
    assert!(second.retryable_ids().is_empty());
}

#[test]
fn an_item_is_retried_at_most_the_attempt_limit() {
    let mut fake = Fake::with(&[("a", false, Some(1))]);
    fake.fail_removal("a", (0..10).map(|_| transient()).collect());
    let job = request(&["a"], false);
    let mut outcome = run(&mut fake, &job, &no_cancel()).unwrap();
    for _ in 0..MAX_ATTEMPTS {
        outcome = retry(&mut fake, &job, &outcome, &no_cancel()).unwrap();
    }
    let result = &outcome.results[0];
    assert_eq!(result.status, Status::Failed);
    assert_eq!(result.attempts, MAX_ATTEMPTS);
    assert!(!result.retryable);
    assert!(outcome.retryable_ids().is_empty());
}

#[test]
fn a_failure_that_cannot_pass_is_never_retried() {
    let mut fake = Fake::with(&[("a", false, Some(1))]);
    fake.fail_removal(
        "a",
        vec![ExecError::Failed {
            message: "the selected target is not a valid Docker object name".to_owned(),
            retryable: false,
        }],
    );
    let job = request(&["a"], false);
    let first = run(&mut fake, &job, &no_cancel()).unwrap();
    assert!(!first.results[0].retryable);
    let second = retry(&mut fake, &job, &first, &no_cancel()).unwrap();
    assert_eq!(second, first);
}

#[test]
fn a_removal_that_fails_because_the_object_became_used_is_a_skip() {
    let mut fake = Fake::with(&[("a", false, Some(1))]);
    fake.fail_removal("a", vec![transient()]);
    fake.use_after_failed_remove.insert("a".to_owned());
    let outcome = run(&mut fake, &request(&["a"], false), &no_cancel()).unwrap();
    assert_eq!(status_of(&outcome, "a"), Status::SkippedInUse);
    assert!(!outcome.results[0].retryable);
}

#[test]
fn a_removal_that_fails_because_the_object_vanished_is_a_skip() {
    let mut fake = Fake::with(&[("a", false, Some(1))]);
    fake.fail_removal("a", vec![transient()]);
    fake.vanish_after_failed_remove.insert("a".to_owned());
    let outcome = run(&mut fake, &request(&["a"], false), &no_cancel()).unwrap();
    assert_eq!(status_of(&outcome, "a"), Status::SkippedMissing);
}

#[test]
fn an_unreadable_engine_fails_every_item_retryably_and_removes_nothing() {
    let mut fake = Fake::with(&[("a", false, Some(1)), ("b", false, Some(1))]);
    fake.probe_error = Some(transient());
    let outcome = run(&mut fake, &request(&["a", "b"], false), &no_cancel()).unwrap();
    assert_eq!(outcome.totals.failed, 2);
    assert_eq!(outcome.retryable_ids(), vec!["a", "b"]);
    assert!(fake.removals.is_empty());
}

#[test]
fn kinds_the_executor_cannot_remove_are_reported_as_unsupported() {
    let mut fake = Fake::with(&[("a", false, Some(1)), ("b", false, Some(1))]);
    fake.unsupported.insert("a".to_owned());
    let outcome = run(&mut fake, &request(&["a", "b"], false), &no_cancel()).unwrap();
    assert_eq!(status_of(&outcome, "a"), Status::Unsupported);
    assert_eq!(status_of(&outcome, "b"), Status::Removed);
    assert_eq!(outcome.totals.unsupported, 1);
}

#[test]
fn a_cancelled_job_removes_nothing_more_and_reports_the_rest_as_cancelled() {
    let mut fake = Fake::with(&[("a", false, Some(1)), ("b", false, Some(1))]);
    let cancelled = AtomicBool::new(true);
    let outcome = run(&mut fake, &request(&["a", "b"], false), &cancelled).unwrap();
    assert_eq!(outcome.totals.cancelled, 2);
    assert!(fake.removals.is_empty());
}

static CANCEL_MIDWAY: AtomicBool = AtomicBool::new(false);

#[test]
fn a_job_cancelled_midway_keeps_what_was_removed() {
    CANCEL_MIDWAY.store(false, Ordering::SeqCst);
    let mut fake = Fake::with(&[
        ("a", false, Some(1)),
        ("b", false, Some(1)),
        ("c", false, Some(1)),
    ]);
    fake.cancel_after_first_removal = Some(&CANCEL_MIDWAY);
    let outcome = run(&mut fake, &request(&["a", "b", "c"], false), &CANCEL_MIDWAY).unwrap();
    assert_eq!(status_of(&outcome, "a"), Status::Removed);
    assert_eq!(status_of(&outcome, "b"), Status::Cancelled);
    assert_eq!(status_of(&outcome, "c"), Status::Cancelled);
    assert_eq!(fake.removals, vec!["a".to_owned()]);
}

#[test]
fn a_retry_that_is_cancelled_keeps_the_earlier_failure() {
    let mut fake = Fake::with(&[("a", false, Some(1))]);
    fake.fail_removal("a", vec![transient()]);
    let job = request(&["a"], false);
    let first = run(&mut fake, &job, &no_cancel()).unwrap();
    let cancelled = AtomicBool::new(true);
    let second = retry(&mut fake, &job, &first, &cancelled).unwrap();
    assert_eq!(second, first);
    assert!(fake.world.contains_key("a"));
}

#[test]
fn a_retry_of_a_dry_run_stays_a_dry_run() {
    let mut fake = Fake::with(&[("a", false, Some(1))]);
    fake.probe_error = Some(transient());
    let job = request(&["a"], true);
    let first = run(&mut fake, &job, &no_cancel()).unwrap();
    fake.probe_error = None;
    let second = retry(&mut fake, &job, &first, &no_cancel()).unwrap();
    assert!(second.dry_run);
    assert_eq!(status_of(&second, "a"), Status::WouldRemove);
    assert!(fake.removals.is_empty());
}

#[test]
fn a_changed_inventory_between_run_and_retry_is_validated_again() {
    let mut fake = Fake::with(&[("a", false, Some(1))]);
    fake.fail_removal("a", vec![transient()]);
    let job = request(&["a"], false);
    let first = run(&mut fake, &job, &no_cancel()).unwrap();
    fake.world.get_mut("a").unwrap().in_use = true;
    let second = retry(&mut fake, &job, &first, &no_cancel()).unwrap();
    assert_eq!(status_of(&second, "a"), Status::SkippedInUse);
    assert!(fake.removals.is_empty());
}

#[test]
fn malformed_jobs_are_refused_before_anything_runs() {
    let mut fake = Fake::with(&[("a", false, Some(1))]);
    assert_eq!(
        run(&mut fake, &request(&[], false), &no_cancel()),
        Err(RequestError::Empty)
    );
    assert_eq!(
        run(&mut fake, &request(&["a", "a"], false), &no_cancel()),
        Err(RequestError::Duplicate("a".to_owned()))
    );
    let ids: Vec<String> = (0..=MAX_ITEMS)
        .map(|index| format!("item-{index}"))
        .collect();
    let many: Vec<&str> = ids.iter().map(String::as_str).collect();
    assert_eq!(
        run(&mut fake, &request(&many, false), &no_cancel()),
        Err(RequestError::TooMany)
    );
    assert!(fake.removals.is_empty());
    assert!(RequestError::TooMany.to_string().contains("200"));
}

#[test]
fn long_executor_messages_are_bounded() {
    let mut fake = Fake::with(&[("a", false, Some(1))]);
    fake.fail_removal(
        "a",
        vec![ExecError::Failed {
            message: "x".repeat(5_000),
            retryable: true,
        }],
    );
    let outcome = run(&mut fake, &request(&["a"], false), &no_cancel()).unwrap();
    assert_eq!(
        outcome.results[0]
            .message
            .as_deref()
            .unwrap()
            .chars()
            .count(),
        300
    );
}

#[test]
fn the_outcome_serializes_with_one_record_per_item() {
    let mut fake = Fake::with(&[("a", false, Some(7)), ("b", true, None)]);
    let outcome = run(&mut fake, &request(&["a", "b"], false), &no_cancel()).unwrap();
    let wire = serde_json::to_value(&outcome).unwrap();
    assert_eq!(wire["dryRun"], false);
    assert_eq!(wire["totals"]["removed"], 1);
    assert_eq!(wire["totals"]["skippedInUse"], 1);
    assert_eq!(wire["totals"]["reclaimedBytes"], 7);
    assert_eq!(wire["results"][0]["status"], "removed");
    assert_eq!(wire["results"][0]["kind"], "volume");
    assert_eq!(wire["results"][1]["status"], "skippedInUse");
    assert!(wire["results"][1].get("reclaimedBytes").is_none());
}

#[test]
fn a_selection_is_taken_from_an_inventory_resource() {
    let resource = Resource {
        id: "docker/local/_/volume/v".to_owned(),
        kind: ResourceKind::Volume,
        engine: "docker",
        name: "v".to_owned(),
        instance: "v".to_owned(),
        estimated_bytes: Some(1),
        in_use: false,
        executable: true,
        facts: None,
    };
    let selection = Selection::from(&resource);
    assert_eq!(selection.id, resource.id);
    assert_eq!(selection.instance, "v");
}

#[test]
fn a_keep_labeled_object_is_refused_in_dry_run_and_execute_without_retry() {
    let mut fake = Fake::with(&[("kept", false, Some(100)), ("plain", false, Some(50))]);
    fake.protected.insert("kept".to_owned());

    let dry = run(&mut fake, &request(&["kept", "plain"], true), &no_cancel()).unwrap();
    assert_eq!(status_of(&dry, "kept"), Status::Failed);
    assert!(!dry.results[0].retryable);
    assert!(
        dry.results[0]
            .message
            .as_deref()
            .unwrap()
            .contains("nodestats.cleanup=keep")
    );
    assert_eq!(status_of(&dry, "plain"), Status::WouldRemove);

    let real = run(&mut fake, &request(&["kept", "plain"], false), &no_cancel()).unwrap();
    assert_eq!(status_of(&real, "kept"), Status::Failed);
    assert!(!real.results[0].retryable);
    assert_eq!(status_of(&real, "plain"), Status::Removed);
    assert_eq!(fake.removals, vec!["plain".to_owned()]);
    assert!(fake.world.contains_key("kept"));
}

#[test]
fn a_keep_label_detected_during_remove_refuses_without_retry_or_probe_fallback() {
    let mut fake = Fake::with(&[("kept", false, Some(100))]);
    fake.fail_removal(
        "kept",
        vec![ExecError::Protected {
            message: "protected by the label nodestats.cleanup=keep".to_owned(),
        }],
    );
    fake.vanish_after_failed_remove.insert("kept".to_owned());
    let outcome = run(&mut fake, &request(&["kept"], false), &no_cancel()).unwrap();
    assert_eq!(status_of(&outcome, "kept"), Status::Failed);
    assert!(!outcome.results[0].retryable);
    assert!(
        outcome.results[0]
            .message
            .as_deref()
            .unwrap()
            .contains("nodestats.cleanup=keep")
    );
    assert!(fake.removals.is_empty());
}

fn typed_selection(id: &str, kind: ResourceKind) -> Selection {
    Selection {
        id: id.to_owned(),
        kind,
        name: id.to_owned(),
        instance: format!("instance-{id}"),
    }
}

/// Fake executor that models stopped-container dependencies: an image or volume is reported
/// `in_use: true` while any listed holder container still exists in `world`.
struct DependencyFake {
    inner: Fake,
    holders: BTreeMap<String, Vec<String>>,
    probe_order: Vec<String>,
}

impl DependencyFake {
    fn new(inner: Fake, holders: &[(&str, &[&str])]) -> Self {
        Self {
            inner,
            holders: holders
                .iter()
                .map(|(id, list)| {
                    (
                        (*id).to_owned(),
                        list.iter().map(|h| (*h).to_owned()).collect(),
                    )
                })
                .collect(),
            probe_order: Vec::new(),
        }
    }
}

impl CleanupExecutor for DependencyFake {
    fn probe(&mut self, item: &Selection) -> Result<Probe, ExecError> {
        self.probe_order.push(item.id.clone());
        let held = self.holders.get(&item.id).is_some_and(|list| {
            list.iter()
                .any(|holder_id| self.inner.world.contains_key(holder_id))
        });
        if held {
            let bytes = self.inner.world.get(&item.id).and_then(|obj| obj.bytes);
            return Ok(Probe::Present {
                in_use: true,
                estimated_bytes: bytes,
            });
        }
        self.inner.probe(item)
    }

    fn remove(&mut self, item: &Selection) -> Result<Option<u64>, ExecError> {
        self.inner.remove(item)
    }

    fn stopped_holders(&mut self, item: &Selection) -> Option<Vec<String>> {
        self.holders.get(&item.id).cloned()
    }

    fn ensure_unprotected(&mut self, item: &Selection) -> Result<(), ExecError> {
        if self.inner.protected.contains(&item.id) {
            return Err(ExecError::Protected {
                message: "protected by the label nodestats.cleanup=keep".to_owned(),
            });
        }
        Ok(())
    }
}

#[test]
fn jobs_execute_in_dependency_order_and_preserve_order_within_each_kind() {
    let mut fake = Fake::with(&[
        ("cache-1", false, Some(1)),
        ("vol-1", false, Some(2)),
        ("img-1", false, Some(3)),
        ("cache-2", false, Some(4)),
        ("c-1", false, Some(5)),
        ("vol-2", false, Some(6)),
        ("dangling-1", false, Some(7)),
        ("c-2", false, Some(8)),
    ]);
    let request = Request {
        items: vec![
            typed_selection("cache-1", ResourceKind::BuildCache),
            typed_selection("vol-1", ResourceKind::Volume),
            typed_selection("img-1", ResourceKind::Image),
            typed_selection("cache-2", ResourceKind::BuildCache),
            typed_selection("c-1", ResourceKind::StoppedContainer),
            typed_selection("vol-2", ResourceKind::Volume),
            typed_selection("dangling-1", ResourceKind::DanglingLayer),
            typed_selection("c-2", ResourceKind::StoppedContainer),
        ],
        dry_run: false,
    };
    let outcome = run(&mut fake, &request, &no_cancel()).unwrap();
    assert_eq!(outcome.totals.removed, 8);
    assert_eq!(
        fake.removals,
        vec![
            "c-1",
            "c-2",
            "img-1",
            "dangling-1",
            "vol-1",
            "vol-2",
            "cache-1",
            "cache-2",
        ]
    );
    assert_eq!(
        outcome
            .results
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>(),
        vec![
            "c-1",
            "c-2",
            "img-1",
            "dangling-1",
            "vol-1",
            "vol-2",
            "cache-1",
            "cache-2",
        ]
    );
}

#[test]
fn a_bundle_removes_container_image_and_volume_in_one_job_when_container_succeeds() {
    let inner = Fake::with(&[
        ("vol", false, Some(100)),
        ("img", false, Some(200)),
        ("ctr", false, Some(50)),
    ]);
    let mut fake = DependencyFake::new(inner, &[("img", &["ctr"]), ("vol", &["ctr"])]);
    let request = Request {
        items: vec![
            typed_selection("vol", ResourceKind::Volume),
            typed_selection("img", ResourceKind::Image),
            typed_selection("ctr", ResourceKind::StoppedContainer),
        ],
        dry_run: false,
    };
    let outcome = run(&mut fake, &request, &no_cancel()).unwrap();
    assert_eq!(fake.inner.removals, vec!["ctr", "img", "vol"]);
    assert_eq!(outcome.totals.removed, 3);
    assert_eq!(outcome.totals.reclaimed_bytes, 350);
    assert!(fake.inner.world.is_empty());
}

#[test]
fn a_failed_or_protected_container_keeps_dependent_image_and_volume_as_skipped_in_use() {
    // Case 1: Container removal fails
    let mut failing = Fake::with(&[
        ("vol", false, Some(100)),
        ("img", false, Some(200)),
        ("ctr", false, Some(50)),
    ]);
    failing.fail_removal("ctr", vec![transient()]);
    let mut dep = DependencyFake::new(failing, &[("img", &["ctr"]), ("vol", &["ctr"])]);
    let request = Request {
        items: vec![
            typed_selection("vol", ResourceKind::Volume),
            typed_selection("img", ResourceKind::Image),
            typed_selection("ctr", ResourceKind::StoppedContainer),
        ],
        dry_run: false,
    };
    let outcome = run(&mut dep, &request, &no_cancel()).unwrap();
    assert_eq!(dep.probe_order, vec!["ctr", "ctr", "img", "vol"]);
    assert_eq!(status_of(&outcome, "ctr"), Status::Failed);
    assert_eq!(status_of(&outcome, "img"), Status::SkippedInUse);
    assert_eq!(status_of(&outcome, "vol"), Status::SkippedInUse);
    assert!(dep.inner.removals.is_empty());
    assert!(dep.inner.world.contains_key("ctr"));
    assert!(dep.inner.world.contains_key("img"));
    assert!(dep.inner.world.contains_key("vol"));

    // Case 2: Container is protected by keep label
    let mut protected = Fake::with(&[
        ("vol", false, Some(100)),
        ("img", false, Some(200)),
        ("ctr", false, Some(50)),
    ]);
    protected.protected.insert("ctr".to_owned());
    let mut dep = DependencyFake::new(protected, &[("img", &["ctr"]), ("vol", &["ctr"])]);
    let outcome = run(&mut dep, &request, &no_cancel()).unwrap();
    assert_eq!(status_of(&outcome, "ctr"), Status::Failed);
    assert!(!outcome.results[0].retryable);
    assert_eq!(status_of(&outcome, "img"), Status::SkippedInUse);
    assert_eq!(status_of(&outcome, "vol"), Status::SkippedInUse);
    assert!(dep.inner.removals.is_empty());
    assert!(dep.inner.world.contains_key("img"));
    assert!(dep.inner.world.contains_key("vol"));
}

#[test]
fn a_bundle_dry_run_simulates_release_in_dependency_order_and_respects_protection() {
    let mut inner = Fake::with(&[
        ("vol", false, Some(100)),
        ("img", false, Some(200)),
        ("ctr", false, Some(50)),
    ]);
    inner.protected.insert("vol".to_owned());
    let mut dep = DependencyFake::new(inner, &[("img", &["ctr"]), ("vol", &["ctr"])]);
    let request = Request {
        items: vec![
            typed_selection("vol", ResourceKind::Volume),
            typed_selection("img", ResourceKind::Image),
            typed_selection("ctr", ResourceKind::StoppedContainer),
        ],
        dry_run: true,
    };
    let outcome = run(&mut dep, &request, &no_cancel()).unwrap();
    assert_eq!(status_of(&outcome, "ctr"), Status::WouldRemove);
    assert_eq!(status_of(&outcome, "img"), Status::WouldRemove);
    assert_eq!(status_of(&outcome, "vol"), Status::Failed);
    assert!(!outcome.results[2].retryable);
    assert!(dep.inner.removals.is_empty());
}
