use super::*;
use crate::{
    config::{CONFIG_FILE, MEDIUM_INTERVAL_MAX, SLOW_INTERVAL_MAX, Sampling},
    engines::{EngineState, Engines},
    hardware,
    policy::{self, EntryPoint, Flags},
    scheduler::{Clock, ManualClock},
};
use serde_json::json;
use std::{
    fs,
    io::ErrorKind,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
};

const FAST: Duration = Duration::from_secs(1);
const NEARLY_FAST: Duration = Duration::from_millis(1001);
const ROUND: Duration = Duration::from_secs(2);
const WAIT_LIMIT: Duration = Duration::from_secs(5);

fn eventually(condition: impl Fn() -> bool) -> bool {
    let deadline = Instant::now() + WAIT_LIMIT;
    while Instant::now() < deadline {
        if condition() {
            return true;
        }
        thread::sleep(Duration::from_millis(2));
    }
    condition()
}

struct FixedEngines;

impl Provider for FixedEngines {
    type Output = Engines;

    fn collect(&mut self, _context: &Context) -> Engines {
        Engines {
            docker: EngineState::Available,
            kubernetes: EngineState::Unavailable,
            processes: EngineState::Available,
        }
    }
}

struct Script {
    name: &'static str,
    tier: Tier,
    partial: bool,
    delivery: Delivery,
    outcomes: mpsc::Receiver<Option<Value>>,
    availability: Arc<Mutex<Availability>>,
    granted: Arc<AtomicBool>,
}

impl SectionProvider for Script {
    fn name(&self) -> &'static str {
        self.name
    }

    fn tier(&self) -> Tier {
        self.tier
    }

    fn partial(&self) -> bool {
        self.partial
    }

    fn delivery(&self) -> Delivery {
        self.delivery
    }

    fn availability(&self) -> Availability {
        *self.availability.lock().unwrap()
    }

    fn grant(&self) -> Grant {
        Grant::of(self.granted.load(Ordering::SeqCst))
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        self.outcomes.recv().ok().flatten()
    }
}

fn script(
    name: &'static str,
    delivery: Delivery,
    partial: bool,
) -> (Script, mpsc::Sender<Option<Value>>) {
    let (sender, outcomes) = mpsc::channel();
    let provider = Script {
        name,
        tier: Tier::Fast,
        partial,
        delivery,
        outcomes,
        availability: Arc::new(Mutex::new(Availability::Available)),
        granted: Arc::new(AtomicBool::new(true)),
    };
    (provider, sender)
}

struct Harness {
    clock: Arc<ManualClock>,
    scheduler: Scheduler,
    registry: Sections,
    outcomes: mpsc::Sender<Option<Value>>,
    availability: Arc<Mutex<Availability>>,
    granted: Arc<AtomicBool>,
    rounds: u32,
}

impl Harness {
    fn new(name: &'static str, delivery: Delivery, partial: bool) -> Self {
        Self::granted(name, delivery, partial, true)
    }

    fn granted(name: &'static str, delivery: Delivery, partial: bool, granted: bool) -> Self {
        let clock = ManualClock::new();
        let scheduler = Scheduler::with_clock(clock.clone(), FAST, &Sampling::default());
        let (provider, outcomes) = script(name, delivery, partial);
        provider.granted.store(granted, Ordering::SeqCst);
        let availability = Arc::clone(&provider.availability);
        let granted = Arc::clone(&provider.granted);
        let mut registry = Sections::new();
        registry.register(&scheduler, provider).unwrap();
        Self {
            clock,
            scheduler,
            registry,
            outcomes,
            availability,
            granted,
            rounds: 0,
        }
    }

    fn set_availability(&self, availability: Availability) {
        *self.availability.lock().unwrap() = availability;
    }

    fn set_granted(&self, granted: bool) {
        self.granted.store(granted, Ordering::SeqCst);
    }

    fn collected_at(&self) -> Option<OffsetDateTime> {
        self.registry.entries[0].handle.read().report.collected_at
    }

    fn collect(&mut self, outcome: Option<Value>) {
        self.round(Some(outcome));
    }

    fn collect_without_provider(&mut self) {
        self.round(None);
    }

    fn round(&mut self, outcome: Option<Option<Value>>) {
        if self.rounds > 0 {
            self.clock.advance(ROUND);
            let wake = if self.rounds % 2 == 1 {
                NEARLY_FAST
            } else {
                FAST
            };
            self.scheduler.set_interval(Tier::Fast, wake);
        }
        self.rounds += 1;
        if let Some(outcome) = outcome {
            self.outcomes.send(outcome).unwrap();
        }
        let stored = self.clock.wall();
        assert!(eventually(|| self.collected_at() == Some(stored)));
    }

    fn pending(&self) -> Option<Value> {
        let mut batch = self.registry.pending(Instant::now());
        batch.take_sections().remove("inventory")
    }

    fn confirm(&mut self) {
        let batch = self.registry.pending(Instant::now());
        self.registry.confirm(&batch, Instant::now());
    }
}

fn at(seconds: i64) -> OffsetDateTime {
    OffsetDateTime::UNIX_EPOCH + time::Duration::seconds(seconds)
}

fn stamp(collected_at: i64, digest: Option<Digest>) -> Stamp {
    Stamp {
        index: 0,
        collected_at: Some(at(collected_at)),
        digest,
        status: Status::Ok,
    }
}

fn fingerprint(value: Value) -> Digest {
    Prepared::new(value, &[]).unwrap().digest
}

#[test]
fn names_are_camel_case_ascii_identifiers_within_the_length_limit() {
    const LONGEST: &str = "abcdefghijklmnopqrstuvwxyzabcdef";
    const TOO_LONG: &str = "abcdefghijklmnopqrstuvwxyzabcdefg";
    assert_eq!(LONGEST.len(), MAX_NAME_LEN);
    for name in ["inventory", "processSample", "a", "uptime2", LONGEST] {
        assert_eq!(validate(name, &[]), Ok(()), "{name}");
    }
    for name in [
        "",
        "Inventory",
        "9lives",
        "with-dash",
        "with space",
        "tör",
        TOO_LONG,
    ] {
        assert_eq!(
            validate(name, &[]),
            Err(RegisterError::InvalidName(name)),
            "{name}"
        );
    }
}

#[test]
fn the_fields_of_the_sample_are_reserved() {
    for name in RESERVED_NAMES {
        assert_eq!(
            validate(name, &[]),
            Err(RegisterError::Reserved(name)),
            "{name}"
        );
    }
}

#[test]
fn a_section_name_can_only_be_registered_once() {
    let scheduler = Scheduler::new(FAST, &Sampling::default());
    let mut registry = Sections::new();
    let (first, _keep_first) = script("inventory", Delivery::PerCollection, false);
    let (second, _keep_second) = script("inventory", Delivery::PerCollection, false);
    assert_eq!(registry.register(&scheduler, first), Ok(()));
    assert_eq!(
        registry.register(&scheduler, second),
        Err(RegisterError::Duplicate("inventory"))
    );
    assert_eq!(registry.names(), ["inventory"]);
    let (reserved, _keep_reserved) = script("metrics", Delivery::PerCollection, false);
    assert_eq!(
        registry.register(&scheduler, reserved),
        Err(RegisterError::Reserved("metrics"))
    );
    assert!(
        RegisterError::Duplicate("inventory")
            .to_string()
            .contains("already")
    );
}

#[test]
fn a_payload_has_to_be_an_object_within_the_size_limit() {
    assert_eq!(
        Prepared::new(json!([1, 2]), &[]).unwrap_err(),
        Rejected::NotAnObject
    );
    assert_eq!(
        Prepared::new(json!(7), &[]).unwrap_err(),
        Rejected::NotAnObject
    );
    let huge = "x".repeat(MAX_SECTION_BYTES);
    assert_eq!(
        Prepared::new(json!({"blob": huge}), &[]).unwrap_err(),
        Rejected::TooLarge
    );
    assert!(Prepared::new(json!({"blob": "x".repeat(1024)}), &[]).is_ok());
}

#[test]
fn metadata_fields_in_a_payload_are_replaced_by_the_registry() {
    let prepared = Prepared::new(
        json!({"status": "forged", "tier": "slow", "collectedAt": "never", "partial": true, "intervalMs": 1, "kept": 7}),
        &[],
    )
    .unwrap();
    assert_eq!(Value::Object(prepared.object.clone()), json!({"kept": 7}));
}

#[test]
fn the_fingerprint_ignores_only_the_listed_fields() {
    let first = Prepared::new(json!({"a": 1, "reportedAt": "t1"}), &["reportedAt"]).unwrap();
    let later = Prepared::new(json!({"a": 1, "reportedAt": "t2"}), &["reportedAt"]).unwrap();
    let changed = Prepared::new(json!({"a": 2, "reportedAt": "t1"}), &["reportedAt"]).unwrap();
    assert_eq!(first.digest.as_ref(), later.digest.as_ref());
    assert_ne!(first.digest.as_ref(), changed.digest.as_ref());
    assert_ne!(
        fingerprint(json!({"a": 1, "reportedAt": "t1"})).as_ref(),
        fingerprint(json!({"a": 1, "reportedAt": "t2"})).as_ref()
    );
}

#[test]
fn an_unconfirmed_section_is_due_every_time_and_a_confirmed_one_only_when_newer() {
    let mut ledger = Ledger::new(Delivery::PerCollection);
    let now = Instant::now();
    assert!(ledger.due(Some(at(0)), None, Status::Ok, now));
    assert!(ledger.due(Some(at(0)), None, Status::Ok, now));
    ledger.confirm(&stamp(0, None), now);
    assert!(!ledger.due(Some(at(0)), None, Status::Ok, now));
    assert!(ledger.due(Some(at(10)), None, Status::Ok, now));
}

#[test]
fn an_always_section_is_due_before_and_after_confirmation() {
    let mut ledger = Ledger::new(Delivery::Always);
    let now = Instant::now();
    assert!(ledger.due(Some(at(0)), None, Status::Ok, now));
    ledger.confirm(&stamp(0, None), now);
    assert!(ledger.due(Some(at(0)), None, Status::Ok, now));
}

#[test]
fn an_on_change_section_is_due_at_startup_on_change_and_after_the_refresh_period() {
    let refresh = Duration::from_secs(3600);
    let mut ledger = Ledger::new(Delivery::OnChange {
        ignore: &[],
        refresh,
    });
    let start = Instant::now();
    let first = fingerprint(json!({"a": 1}));
    let changed = fingerprint(json!({"a": 2}));
    let due =
        |ledger: &Ledger, collected: i64, digest: &Digest, status: Status, waited: Duration| {
            ledger.due(Some(at(collected)), Some(digest), status, start + waited)
        };
    let none = Duration::ZERO;
    assert!(due(&ledger, 0, &first, Status::Ok, none), "startup");
    assert!(
        due(&ledger, 1, &first, Status::Ok, none),
        "retried until confirmed"
    );
    ledger.confirm(&stamp(0, Some(first)), start);
    assert!(!due(
        &ledger,
        30,
        &first,
        Status::Ok,
        Duration::from_secs(30)
    ));
    assert!(due(
        &ledger,
        31,
        &changed,
        Status::Ok,
        Duration::from_secs(31)
    ));
    assert!(due(
        &ledger,
        32,
        &first,
        Status::Denied,
        Duration::from_secs(32)
    ));
    assert!(!due(
        &ledger,
        3599,
        &first,
        Status::Ok,
        refresh - Duration::from_secs(1)
    ));
    assert!(due(&ledger, 3600, &first, Status::Ok, refresh));
}

#[test]
fn a_registered_section_carries_its_metadata_next_to_the_payload() {
    let mut harness = Harness::new("inventory", Delivery::PerCollection, false);
    assert!(
        harness.pending().is_none(),
        "nothing is due before the first collection"
    );
    harness.collect(Some(json!({"hosts": 3})));
    assert_eq!(
        harness.pending().unwrap(),
        json!({
            "hosts": 3,
            "tier": "fast",
            "status": "ok",
            "collectedAt": "1970-01-01T00:00:00Z",
            "intervalMs": 1000
        })
    );
}

#[test]
fn the_cadence_of_a_delivery_is_the_longest_gap_between_two_deliveries() {
    let collection = Duration::from_secs(10);
    let refresh = Duration::from_secs(3600);
    assert_eq!(Delivery::Always.cadence(collection), collection);
    assert_eq!(Delivery::PerCollection.cadence(collection), collection);
    let on_change = Delivery::OnChange {
        ignore: &[],
        refresh,
    };
    assert_eq!(on_change.cadence(collection), refresh);
    assert_eq!(on_change.cadence(refresh * 2), refresh * 2);
}

#[test]
fn a_section_that_waits_for_a_change_advertises_its_refresh_period() {
    let refresh = Duration::from_secs(3600);
    let mut harness = Harness::new(
        "inventory",
        Delivery::OnChange {
            ignore: &[],
            refresh,
        },
        false,
    );
    harness.collect(Some(json!({"hosts": 3})));
    assert_eq!(harness.pending().unwrap()["intervalMs"], 3_600_000);
}

#[test]
fn a_section_that_is_sent_every_collection_advertises_the_cadence_of_its_tier() {
    for delivery in [Delivery::Always, Delivery::PerCollection] {
        let mut harness = Harness::new("inventory", delivery, false);
        harness.collect(Some(json!({"hosts": 3})));
        assert_eq!(
            harness.pending().unwrap()["intervalMs"],
            1000,
            "{delivery:?}"
        );
    }
}

fn samplings() -> [Sampling; 2] {
    [
        Sampling::default(),
        Sampling {
            medium: MEDIUM_INTERVAL_MAX,
            slow: SLOW_INTERVAL_MAX,
            ..Sampling::default()
        },
    ]
}

#[test]
fn every_standard_section_arrives_before_the_server_calls_it_stale() {
    const SERVER_FRESHNESS_FACTOR: u64 = 3;
    const HORIZON_SECONDS: u64 = 3 * 24 * 3600;
    for sampling in samplings() {
        let scheduler = Scheduler::new(FAST, &sampling);
        let (_dir, handle) = policy::testing::handle(EntryPoint::Host, Flags::default());
        let registry = standard(&scheduler, &handle, true);
        assert!(!registry.entries.is_empty());
        for entry in &registry.entries {
            let report = entry.handle.read().report;
            let advertised = entry.advertised(&report).interval_ms;
            let collection = report.interval_ms;
            assert!(advertised >= collection, "{}", entry.name);
            let start = Instant::now();
            let digest = fingerprint(json!({"unchanged": true}));
            let mut ledger = Ledger::new(entry.ledger.delivery);
            let mut server_collected = 0u64;
            let mut worst_age = 0u64;
            for second in 0..HORIZON_SECONDS {
                let collected = second - second % (collection / 1000).max(1);
                let due = ledger.due(
                    Some(at(i64::try_from(collected).unwrap())),
                    Some(&digest),
                    Status::Ok,
                    start + Duration::from_secs(second),
                );
                if due {
                    server_collected = collected;
                    ledger.confirm(
                        &stamp(i64::try_from(collected).unwrap(), Some(digest)),
                        start + Duration::from_secs(second),
                    );
                }
                worst_age = worst_age.max(second - server_collected);
            }
            assert!(
                worst_age * 1000 <= SERVER_FRESHNESS_FACTOR * advertised,
                "{} would be called stale after {worst_age} s although it advertises {advertised} ms (collected every {collection} ms, {:?})",
                entry.name,
                entry.ledger.delivery,
            );
        }
    }
}

#[test]
fn a_partial_section_is_marked_partial() {
    let mut harness = Harness::new("inventory", Delivery::PerCollection, true);
    harness.collect(Some(json!({"hosts": 3})));
    assert_eq!(harness.pending().unwrap()["partial"], true);
}

#[test]
fn a_collection_is_sent_until_the_upload_is_confirmed_and_a_newer_one_after_it() {
    let mut harness = Harness::new("inventory", Delivery::PerCollection, false);
    harness.collect(Some(json!({"hosts": 1})));
    assert!(harness.pending().is_some());
    assert!(
        harness.pending().is_some(),
        "an unconfirmed collection is retried"
    );
    harness.confirm();
    assert!(harness.pending().is_none());
    harness.collect(Some(json!({"hosts": 2})));
    let next = harness.pending().unwrap();
    assert_eq!(next["hosts"], 2);
    assert_eq!(next["collectedAt"], "1970-01-01T00:00:02Z");
}

#[test]
fn a_provider_that_returns_nothing_leaves_its_section_out() {
    let mut harness = Harness::new("inventory", Delivery::Always, false);
    harness.collect(None);
    assert!(harness.pending().is_none());
    harness.collect(Some(json!({"hosts": 1})));
    assert!(harness.pending().is_some());
    harness.collect(None);
    assert!(harness.pending().is_none());
}

#[test]
fn a_denied_or_unsupported_section_is_sent_as_metadata_even_without_a_payload() {
    for (availability, status) in [
        (Availability::Denied, "denied"),
        (Availability::Unsupported, "unsupported"),
    ] {
        for delivery in [Delivery::PerCollection, Delivery::Always] {
            let mut harness = Harness::new("inventory", delivery, false);
            harness.set_availability(availability);
            harness.collect(None);
            assert_eq!(
                harness.pending().unwrap(),
                json!({
                    "tier": "fast",
                    "status": status,
                    "collectedAt": "1970-01-01T00:00:00Z",
                    "intervalMs": 1000
                })
            );
        }
    }
}

#[test]
fn a_blocked_section_is_confirmed_like_any_other_and_not_repeated_per_collection() {
    let mut harness = Harness::new("inventory", Delivery::PerCollection, false);
    harness.set_availability(Availability::Denied);
    harness.collect(None);
    assert!(harness.pending().is_some());
    harness.confirm();
    assert!(harness.pending().is_none());
    harness.collect(None);
    assert_eq!(harness.pending().unwrap()["status"], "denied");
}

#[test]
fn an_on_change_section_is_sent_again_when_only_its_status_changes() {
    let delivery = Delivery::OnChange {
        ignore: &[],
        refresh: Duration::from_secs(3600),
    };
    let mut harness = Harness::new("inventory", delivery, false);
    harness.collect(Some(json!({"hosts": 3})));
    assert_eq!(harness.pending().unwrap()["status"], "ok");
    harness.confirm();
    harness.collect(Some(json!({"hosts": 3})));
    assert!(harness.pending().is_none(), "nothing changed");
    harness.set_availability(Availability::Denied);
    harness.collect(Some(json!({"hosts": 3})));
    let denied = harness.pending().unwrap();
    assert_eq!(denied["status"], "denied");
    assert_eq!(denied["hosts"], 3);
    harness.confirm();
    harness.set_availability(Availability::Available);
    harness.collect(Some(json!({"hosts": 3})));
    assert_eq!(harness.pending().unwrap()["status"], "ok");
}

#[test]
fn an_invalid_payload_is_dropped_and_the_section_stays_out() {
    let mut harness = Harness::new("inventory", Delivery::PerCollection, false);
    harness.collect(Some(json!([1, 2, 3])));
    assert!(harness.pending().is_none());
    harness.collect(Some(json!({"hosts": 1})));
    assert!(harness.pending().is_some());
}

#[test]
fn a_stale_section_keeps_its_original_time_and_then_loses_only_its_payload() {
    let mut harness = Harness::new("inventory", Delivery::Always, false);
    let before = harness.pending().unwrap();
    assert_eq!(before["status"], "unknown");
    assert!(before.get("collectedAt").is_none());
    assert!(before.get("hosts").is_none());

    harness.collect(Some(json!({"hosts": 3})));
    harness.clock.advance(Duration::from_secs(5));
    let stale = harness.pending().unwrap();
    assert_eq!(stale["status"], "stale");
    assert_eq!(stale["collectedAt"], "1970-01-01T00:00:00Z");
    assert_eq!(stale["hosts"], 3);

    harness.clock.advance(Duration::from_secs(60));
    let aged_out = harness.pending().unwrap();
    assert_eq!(aged_out["status"], "stale");
    assert_eq!(aged_out["collectedAt"], "1970-01-01T00:00:00Z");
    assert!(aged_out.get("hosts").is_none());
}

#[test]
fn a_stuck_provider_never_delays_the_sections_that_are_due() {
    let scheduler = Scheduler::new(FAST, &Sampling::default());
    let mut registry = Sections::new();
    let (stuck, _hold) = script("stuck", Delivery::Always, false);
    let (ready, release) = script("ready", Delivery::PerCollection, false);
    registry.register(&scheduler, stuck).unwrap();
    registry.register(&scheduler, ready).unwrap();
    release.send(Some(json!({"value": 1}))).unwrap();
    assert!(eventually(
        || registry.pending(Instant::now()).stamps.len() == 2
    ));
    let started = Instant::now();
    let mut batch = registry.pending(Instant::now());
    assert!(started.elapsed() < Duration::from_secs(1));
    let sections = batch.take_sections();
    assert_eq!(sections["stuck"]["status"], "unknown");
    assert_eq!(sections["ready"]["value"], 1);
}

struct Uptime;

impl SectionProvider for Uptime {
    fn name(&self) -> &'static str {
        "uptime"
    }

    fn tier(&self) -> Tier {
        Tier::Slow
    }

    fn delivery(&self) -> Delivery {
        Delivery::OnChange {
            ignore: &["sampledAt"],
            refresh: Duration::from_secs(3600),
        }
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        Some(json!({"bootedAt": "2026-01-01T00:00:00Z", "sampledAt": "2026-01-01T00:05:00Z"}))
    }
}

#[test]
fn a_new_provider_plugs_in_with_one_registration_as_the_readme_describes() {
    let scheduler = Scheduler::new(FAST, &Sampling::default());
    let mut registry = Sections::new();
    registry.register(&scheduler, Uptime).unwrap();
    let uptime = |registry: &Sections| {
        registry
            .pending(Instant::now())
            .take_sections()
            .remove("uptime")
    };
    assert!(eventually(|| uptime(&registry).is_some()));
    let section = uptime(&registry).unwrap();
    assert_eq!(section["bootedAt"], "2026-01-01T00:00:00Z");
    assert_eq!(section["tier"], "slow");
    assert_eq!(section["status"], "ok");
    assert_eq!(section["intervalMs"], 3_600_000);
}

struct Journal {
    availability: Availability,
}

impl SectionProvider for Journal {
    fn name(&self) -> &'static str {
        "journal"
    }

    fn tier(&self) -> Tier {
        Tier::Medium
    }

    fn availability(&self) -> Availability {
        self.availability
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        match fs::read_dir("/var/log/journal") {
            Ok(entries) => {
                self.availability = Availability::Available;
                Some(json!({"files": entries.count()}))
            }
            Err(error) if error.kind() == ErrorKind::PermissionDenied => {
                self.availability = Availability::Denied;
                None
            }
            Err(_) => {
                self.availability = Availability::Unsupported;
                None
            }
        }
    }
}

#[test]
fn a_provider_that_reports_its_availability_plugs_in_as_the_readme_describes() {
    let scheduler = Scheduler::new(FAST, &Sampling::default());
    let mut registry = Sections::new();
    let journal = Journal {
        availability: Availability::Available,
    };
    registry.register(&scheduler, journal).unwrap();
    let read = |registry: &Sections| {
        registry
            .pending(Instant::now())
            .take_sections()
            .remove("journal")
    };
    assert!(eventually(|| read(&registry).is_some()));
    let section = read(&registry).unwrap();
    assert_eq!(section["tier"], "medium");
    assert!(["ok", "denied", "unsupported"].contains(&section["status"].as_str().unwrap()));
    assert_eq!(section.get("files").is_some(), section["status"] == "ok");
}

#[test]
fn the_standard_sections_depend_on_the_entry_point() {
    let scheduler = Scheduler::new(FAST, &Sampling::default());
    let (_dir, handle) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let without = standard(&scheduler, &handle, false).names();
    assert_eq!(without.first(), Some(&"capabilities"));
    assert!(!without.contains(&"processSample"));
    let with = standard(&scheduler, &handle, true).names();
    assert_eq!(with[..2], ["capabilities", "processSample"]);
    for network in ["listeners", "meshVpn", "uptimeChecks", "inventory"] {
        assert!(without.contains(&network), "{network}");
    }
    assert_eq!(
        without.contains(&"authEvents"),
        cfg!(any(target_os = "linux", windows, target_os = "macos")),
        "authEvents has a source on Linux, Windows and macOS"
    );
    for name in hardware::section_names() {
        assert!(with.contains(&name), "{name}");
        assert!(without.contains(&name), "{name}");
    }
}

#[test]
fn the_workload_sections_are_part_of_the_standard_sections() {
    let scheduler = Scheduler::new(FAST, &Sampling::default());
    let (_dir, handle) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let names = standard(&scheduler, &handle, false).names();
    for section in [
        "workloadDeep",
        "imageFreshness",
        "serviceMap",
        "cleanupInventory",
        "workloadInventory",
        "benchmark",
    ] {
        assert!(names.contains(&section), "{section}");
    }
}

#[test]
fn capabilities_go_out_with_the_first_sample_and_again_after_a_policy_change() {
    let scheduler = Scheduler::new(Duration::from_millis(200), &Sampling::default());
    let (dir, handle) = policy::testing::handle(
        EntryPoint::Host,
        Flags {
            allow_workload_management: true,
            ..Flags::default()
        },
    );
    let engines = scheduler.register(
        Registration::new(engines::SECTION, Tier::Medium),
        FixedEngines,
    );
    assert!(eventually(|| engines.read().value.is_some()));
    let mut registry = Sections::new();
    registry
        .register(
            &scheduler,
            CapabilitiesSection::new(handle.clone(), engines),
        )
        .unwrap();
    let capabilities = |registry: &Sections| {
        registry
            .pending(Instant::now())
            .take_sections()
            .remove("capabilities")
    };
    assert!(eventually(|| capabilities(&registry).is_some()));
    let first = capabilities(&registry).unwrap();
    assert_eq!(first["readOnly"], false);
    assert_eq!(first["tier"], "fast");
    assert_eq!(first["status"], "ok");
    assert!(first["collectedAt"].is_string());
    assert!(first["reportedAt"].is_string());

    let batch = registry.pending(Instant::now());
    registry.confirm(&batch, Instant::now());
    thread::sleep(Duration::from_millis(500));
    assert!(
        capabilities(&registry).is_none(),
        "an unchanged report stays quiet"
    );

    fs::write(dir.path().join(CONFIG_FILE), "read_only = true\n").unwrap();
    handle.fresh();
    assert!(eventually(|| capabilities(&registry).is_some()));
    assert_eq!(capabilities(&registry).unwrap()["readOnly"], true);
}

const ON_CHANGE: Delivery = Delivery::OnChange {
    ignore: &[],
    refresh: Duration::from_secs(3600),
};

#[test]
fn a_section_that_was_never_granted_stays_out_without_a_denial() {
    let mut harness = Harness::granted("inventory", ON_CHANGE, false, false);
    harness.collect_without_provider();
    assert!(harness.pending().is_none());
    harness.collect_without_provider();
    assert!(harness.pending().is_none());
}

#[test]
fn a_section_that_loses_its_grant_is_sent_once_as_denied_with_the_policy_reason() {
    let mut harness = Harness::new("inventory", ON_CHANGE, false);
    harness.collect(Some(json!({"hosts": 3})));
    assert_eq!(harness.pending().unwrap()["status"], "ok");
    harness.confirm();

    harness.set_granted(false);
    harness.collect_without_provider();
    assert_eq!(
        harness.pending().unwrap(),
        json!({
            "reason": "policy",
            "tier": "fast",
            "status": "denied",
            "collectedAt": "1970-01-01T00:00:02Z",
            "intervalMs": 3_600_000
        })
    );
    harness.confirm();
    harness.collect_without_provider();
    assert!(harness.pending().is_none(), "the denial is sent once");
}

#[test]
fn a_denial_that_was_not_confirmed_is_repeated_until_the_server_accepted_it() {
    let mut harness = Harness::new("inventory", ON_CHANGE, false);
    harness.collect(Some(json!({"hosts": 3})));
    harness.confirm();
    harness.set_granted(false);
    harness.collect_without_provider();
    assert_eq!(harness.pending().unwrap()["status"], "denied");
    harness.collect_without_provider();
    assert_eq!(harness.pending().unwrap()["status"], "denied");
}

struct Switchable {
    granted: Arc<AtomicBool>,
}

impl SectionProvider for Switchable {
    fn name(&self) -> &'static str {
        "inventory"
    }

    fn tier(&self) -> Tier {
        Tier::Slow
    }

    fn grant(&self) -> Grant {
        Grant::of(self.granted.load(Ordering::SeqCst))
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        Some(json!({"hosts": 3}))
    }
}

fn adapter() -> (Adapter<Switchable>, Arc<AtomicBool>) {
    let granted = Arc::new(AtomicBool::new(true));
    let adapter = Adapter {
        provider: Switchable {
            granted: Arc::clone(&granted),
        },
        name: "inventory",
        ignore: &[],
        reported: false,
        delivered: false,
        revoked: false,
    };
    (adapter, granted)
}

fn context() -> Context {
    Context {
        interval: Duration::from_secs(300),
    }
}

#[test]
fn a_regranted_provider_collects_again_and_can_be_revoked_again() {
    let (mut adapter, granted) = adapter();
    assert_eq!(adapter.grant(), Grant::Given);
    assert!(adapter.collect(&context()).is_some());
    assert_eq!(adapter.availability(), Availability::Available);

    granted.store(false, Ordering::SeqCst);
    assert_eq!(adapter.grant(), Grant::Withheld);
    let denial = adapter.collect(&context()).unwrap();
    assert_eq!(denial.object["reason"], "policy");
    assert_eq!(adapter.availability(), Availability::Denied);

    granted.store(true, Ordering::SeqCst);
    assert_eq!(adapter.grant(), Grant::Given);
    let back = adapter.collect(&context()).unwrap();
    assert_eq!(back.object["hosts"], 3);
    assert!(back.object.get("reason").is_none());
    assert_eq!(adapter.availability(), Availability::Available);

    granted.store(false, Ordering::SeqCst);
    assert!(adapter.collect(&context()).is_some());
    assert_eq!(adapter.availability(), Availability::Denied);
}

#[test]
fn a_provider_that_never_collected_has_nothing_to_revoke() {
    let (mut adapter, granted) = adapter();
    granted.store(false, Ordering::SeqCst);
    assert!(adapter.collect(&context()).is_none());
    assert_eq!(adapter.availability(), Availability::Available);
}
