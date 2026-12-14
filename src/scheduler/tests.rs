use super::clock::ManualClock;
use super::*;
use std::{
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    time::Instant,
};

const MEDIUM: Duration = Duration::from_secs(10);
const WAIT_LIMIT: Duration = Duration::from_secs(5);

struct Counting {
    clock: Arc<ManualClock>,
    cost: Duration,
    calls: Arc<AtomicUsize>,
    panic_on: Option<usize>,
    availability: Arc<Mutex<Availability>>,
    grant: Arc<Mutex<Grant>>,
}

impl Provider for Counting {
    type Output = usize;

    fn grant(&self) -> Grant {
        *self.grant.lock().unwrap()
    }

    fn availability(&self) -> Availability {
        *self.availability.lock().unwrap()
    }

    fn collect(&mut self, _context: &Context) -> usize {
        let call = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        self.clock.advance(self.cost);
        if Some(call) == self.panic_on {
            panic!("provider failure");
        }
        call
    }
}

struct Fixture {
    clock: Arc<ManualClock>,
    worker: Worker<Counting>,
    handle: Handle<usize>,
    control: Arc<Control>,
    calls: Arc<AtomicUsize>,
    availability: Arc<Mutex<Availability>>,
    grant: Arc<Mutex<Grant>>,
}

impl Fixture {
    fn new(registration: Registration, cost: Duration, panic_on: Option<usize>) -> Self {
        let clock = ManualClock::new();
        let control = Arc::new(Control::new(
            [Duration::from_secs(1), MEDIUM, Duration::from_secs(300)],
            Control::default_bounds(),
        ));
        let slot = Arc::new(Slot::default());
        let calls = Arc::new(AtomicUsize::new(0));
        let availability = Arc::new(Mutex::new(Availability::Available));
        let grant = Arc::new(Mutex::new(Grant::Unconditional));
        let provider = Counting {
            clock: Arc::clone(&clock),
            cost,
            calls: Arc::clone(&calls),
            panic_on,
            availability: Arc::clone(&availability),
            grant: Arc::clone(&grant),
        };
        let worker = Worker::new(
            registration,
            provider,
            Arc::clone(&slot),
            Arc::clone(&control),
            clock.clone(),
        );
        let handle = Handle {
            registration,
            slot,
            control: Arc::clone(&control),
            clock: clock.clone(),
        };
        Self {
            clock,
            worker,
            handle,
            control,
            calls,
            availability,
            grant,
        }
    }

    fn set_grant(&self, grant: Grant) {
        *self.grant.lock().unwrap() = grant;
    }

    fn slow(cost: Duration) -> Self {
        Self::new(Registration::new("listeners", Tier::Slow), cost, None)
    }

    fn set_availability(&self, availability: Availability) {
        *self.availability.lock().unwrap() = availability;
    }

    fn medium(cost: Duration) -> Self {
        Self::new(Registration::new("medium", Tier::Medium), cost, None)
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

fn seconds(value: u64) -> Duration {
    Duration::from_secs(value)
}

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

#[test]
fn a_provider_reads_unknown_until_its_first_collection() {
    let fixture = Fixture::medium(Duration::ZERO);
    let reading = fixture.handle.read();
    assert_eq!(reading.report.status, Status::Unknown);
    assert!(reading.value.is_none());
    assert!(reading.report.collected_at.is_none());
}

#[test]
fn the_first_step_collects_at_once_and_reports_ok_with_the_collection_time() {
    let mut fixture = Fixture::medium(Duration::ZERO);
    let wait = fixture.worker.step();
    let reading = fixture.handle.read();
    assert_eq!(reading.value.as_deref(), Some(&1));
    assert_eq!(reading.report.status, Status::Ok);
    assert_eq!(
        reading.report.collected_at,
        Some(time::OffsetDateTime::UNIX_EPOCH)
    );
    assert_eq!(wait, MEDIUM);
}

#[test]
fn a_step_before_the_next_tick_does_not_collect() {
    let mut fixture = Fixture::medium(Duration::ZERO);
    fixture.worker.step();
    fixture.clock.advance(seconds(4));
    assert_eq!(fixture.worker.step(), seconds(6));
    assert_eq!(fixture.calls(), 1);
    fixture.clock.advance(seconds(6));
    fixture.worker.step();
    assert_eq!(fixture.calls(), 2);
}

#[test]
fn a_collection_that_overruns_skips_the_missed_ticks_and_never_bursts() {
    let mut fixture = Fixture::medium(seconds(35));
    fixture.worker.step();
    assert_eq!(fixture.calls(), 1);
    assert_eq!(fixture.worker.step(), seconds(5));
    assert_eq!(fixture.calls(), 1);
    fixture.clock.advance(seconds(5));
    fixture.worker.step();
    assert_eq!(fixture.calls(), 2);
    assert_eq!(fixture.clock.elapsed(), seconds(75));
    assert_eq!(fixture.worker.step(), seconds(5));
    assert_eq!(fixture.calls(), 2);
}

#[test]
fn a_stuck_provider_goes_stale_with_its_original_time_and_then_drops_its_value() {
    let mut fixture = Fixture::medium(Duration::ZERO);
    fixture.worker.step();
    let collected_at = fixture.handle.read().report.collected_at;
    assert!(collected_at.is_some());

    fixture.clock.advance(seconds(30));
    let fresh = fixture.handle.read();
    assert_eq!(fresh.report.status, Status::Ok);

    fixture.clock.advance(seconds(1));
    let stale = fixture.handle.read();
    assert_eq!(stale.report.status, Status::Stale);
    assert_eq!(stale.value.as_deref(), Some(&1));
    assert_eq!(stale.report.collected_at, collected_at);

    fixture.clock.advance(seconds(70));
    let expired = fixture.handle.read();
    assert_eq!(expired.report.status, Status::Stale);
    assert!(expired.value.is_none());
    assert_eq!(expired.report.collected_at, collected_at);
}

#[test]
fn a_new_collection_after_a_stall_makes_the_section_fresh_again() {
    let mut fixture = Fixture::medium(Duration::ZERO);
    fixture.worker.step();
    fixture.clock.advance(seconds(500));
    assert_eq!(fixture.handle.read().report.status, Status::Stale);
    fixture.worker.step();
    let reading = fixture.handle.read();
    assert_eq!(reading.report.status, Status::Ok);
    assert_eq!(reading.value.as_deref(), Some(&2));
    assert_eq!(fixture.calls(), 2);
}

#[test]
fn a_provider_that_reports_denied_or_unsupported_says_so_with_the_collection_time() {
    for (availability, status) in [
        (Availability::Denied, Status::Denied),
        (Availability::Unsupported, Status::Unsupported),
    ] {
        let mut fixture = Fixture::medium(Duration::ZERO);
        fixture.set_availability(availability);
        fixture.worker.step();
        let reading = fixture.handle.read();
        assert_eq!(reading.report.status, status);
        assert_eq!(
            reading.report.collected_at,
            Some(time::OffsetDateTime::UNIX_EPOCH)
        );
        assert_eq!(reading.value.as_deref(), Some(&1));
    }
}

#[test]
fn a_denied_section_turns_stale_with_its_original_time_when_the_provider_stops() {
    let mut fixture = Fixture::medium(Duration::ZERO);
    fixture.set_availability(Availability::Denied);
    fixture.worker.step();
    let collected_at = fixture.handle.read().report.collected_at;
    fixture.clock.advance(seconds(30));
    assert_eq!(fixture.handle.read().report.status, Status::Denied);
    fixture.clock.advance(seconds(1));
    let stale = fixture.handle.read();
    assert_eq!(stale.report.status, Status::Stale);
    assert_eq!(stale.report.collected_at, collected_at);
}

#[test]
fn a_section_recovers_from_denied_when_access_is_granted() {
    let mut fixture = Fixture::medium(Duration::ZERO);
    fixture.set_availability(Availability::Denied);
    fixture.worker.step();
    assert_eq!(fixture.handle.read().report.status, Status::Denied);
    fixture.set_availability(Availability::Available);
    fixture.clock.advance(MEDIUM);
    fixture.worker.step();
    assert_eq!(fixture.handle.read().report.status, Status::Ok);
}

#[test]
fn denied_and_unsupported_reports_serialize_in_lowercase() {
    for (availability, name) in [
        (Availability::Denied, "denied"),
        (Availability::Unsupported, "unsupported"),
    ] {
        let mut fixture = Fixture::medium(Duration::ZERO);
        fixture.set_availability(availability);
        fixture.worker.step();
        let json = serde_json::to_value(fixture.handle.read().report).unwrap();
        assert_eq!(json["status"], name);
    }
}

#[test]
fn a_shorter_cadence_pulls_the_next_tick_in() {
    let mut fixture = Fixture::medium(Duration::ZERO);
    fixture.worker.step();
    fixture.clock.advance(seconds(1));
    fixture.control.set_interval(Tier::Medium, seconds(3));
    assert_eq!(fixture.worker.step(), seconds(3));
    assert_eq!(fixture.handle.read().report.interval_ms, 3_000);
}

#[test]
fn a_panicking_provider_keeps_its_last_value_and_keeps_ticking() {
    let mut fixture = Fixture::new(
        Registration::new("flaky", Tier::Medium),
        Duration::ZERO,
        Some(2),
    );
    fixture.worker.step();
    fixture.clock.advance(MEDIUM);
    fixture.worker.step();
    assert_eq!(fixture.handle.read().value.as_deref(), Some(&1));
    fixture.clock.advance(MEDIUM);
    fixture.worker.step();
    assert_eq!(fixture.handle.read().value.as_deref(), Some(&3));
}

#[test]
fn the_report_serializes_with_the_contract_field_names() {
    let mut fixture = Fixture::new(
        Registration::new("processes", Tier::Medium).partial(),
        Duration::ZERO,
        None,
    );
    fixture.worker.step();
    let json = serde_json::to_value(fixture.handle.read().report).unwrap();
    assert_eq!(
        json,
        serde_json::json!({
            "tier": "medium",
            "status": "ok",
            "collectedAt": "1970-01-01T00:00:00Z",
            "partial": true,
            "intervalMs": 10_000,
        })
    );
}

#[test]
fn an_unknown_report_omits_the_time_and_complete_sections_omit_partial() {
    let fixture = Fixture::medium(Duration::ZERO);
    let json = serde_json::to_value(fixture.handle.read().report).unwrap();
    assert_eq!(
        json,
        serde_json::json!({"tier": "medium", "status": "unknown", "intervalMs": 10_000})
    );
}

struct Gated {
    gate: Mutex<mpsc::Receiver<()>>,
}

impl Provider for Gated {
    type Output = &'static str;

    fn collect(&mut self, _context: &Context) -> &'static str {
        let _ = self.gate.lock().unwrap().recv();
        "released"
    }
}

struct Ticking {
    calls: Arc<AtomicUsize>,
}

impl Provider for Ticking {
    type Output = usize;

    fn collect(&mut self, _context: &Context) -> usize {
        self.calls.fetch_add(1, Ordering::SeqCst) + 1
    }
}

fn fast_scheduler(fast: Duration) -> Scheduler {
    let bounds = [(Duration::from_millis(5), seconds(10)); 3];
    let control = Control::new([fast, seconds(1), seconds(1)], bounds);
    Scheduler::with_parts(Arc::new(SystemClock), control)
}

#[test]
fn a_stuck_medium_provider_never_delays_the_fast_tier() {
    let scheduler = fast_scheduler(Duration::from_millis(5));
    let (release, gate) = mpsc::channel();
    let stuck = scheduler.register(
        Registration::new("stuck", Tier::Medium),
        Gated {
            gate: Mutex::new(gate),
        },
    );
    let calls = Arc::new(AtomicUsize::new(0));
    let fast = scheduler.register(
        Registration::new("fast", Tier::Fast),
        Ticking {
            calls: Arc::clone(&calls),
        },
    );

    assert!(eventually(|| calls.load(Ordering::SeqCst) >= 10));
    assert_eq!(fast.read().report.status, Status::Ok);
    assert_eq!(stuck.read().report.status, Status::Unknown);

    release.send(()).unwrap();
    assert!(eventually(|| stuck.read().report.status == Status::Ok));
    assert_eq!(stuck.read().value.as_deref(), Some(&"released"));
}

#[test]
fn a_running_worker_follows_a_new_cadence_without_waiting_for_the_old_one() {
    let scheduler = fast_scheduler(seconds(10));
    let calls = Arc::new(AtomicUsize::new(0));
    scheduler.register(
        Registration::new("ticks", Tier::Fast),
        Ticking {
            calls: Arc::clone(&calls),
        },
    );
    assert!(eventually(|| calls.load(Ordering::SeqCst) == 1));
    scheduler.set_interval(Tier::Fast, Duration::from_millis(5));
    assert!(eventually(|| calls.load(Ordering::SeqCst) >= 5));
    assert_eq!(scheduler.interval(Tier::Fast), Duration::from_millis(5));
}

struct Witness {
    dropped: mpsc::Sender<()>,
}

impl Provider for Witness {
    type Output = ();

    fn collect(&mut self, _context: &Context) {}
}

impl Drop for Witness {
    fn drop(&mut self) {
        let _ = self.dropped.send(());
    }
}

#[test]
fn dropping_the_last_scheduler_clone_stops_its_workers() {
    let scheduler = fast_scheduler(seconds(10));
    let (dropped, observed) = mpsc::channel();
    let handle = scheduler.register(
        Registration::new("witness", Tier::Slow),
        Witness { dropped },
    );
    let clone = scheduler.clone();
    drop(scheduler);
    assert!(observed.recv_timeout(Duration::from_millis(100)).is_err());
    drop(clone);
    assert!(observed.recv_timeout(WAIT_LIMIT).is_ok());
    assert_eq!(handle.name(), "witness");
}

#[test]
fn a_provider_with_a_grant_is_looked_at_every_few_seconds_but_collected_only_on_its_ticks() {
    for grant in [Grant::Withheld, Grant::Given] {
        let mut fixture = Fixture::slow(Duration::ZERO);
        fixture.set_grant(grant);
        assert_eq!(fixture.worker.step(), GRANT_POLL);
        assert_eq!(fixture.calls(), 1);
        fixture.clock.advance(GRANT_POLL);
        assert_eq!(fixture.worker.step(), GRANT_POLL);
        assert_eq!(fixture.calls(), 1);
        fixture.clock.advance(seconds(295));
        fixture.worker.step();
        assert_eq!(fixture.calls(), 2);
    }
}

#[test]
fn a_provider_whose_grant_is_given_collects_within_the_spread_and_not_at_its_slow_tick() {
    let mut fixture = Fixture::slow(Duration::ZERO);
    fixture.set_grant(Grant::Withheld);
    fixture.worker.step();
    fixture.clock.advance(seconds(7));
    fixture.set_grant(Grant::Given);
    let spread = opening_spread("listeners");
    assert!(spread < seconds(5));
    let wait = fixture.worker.step();
    if spread.is_zero() {
        assert_eq!(fixture.calls(), 2);
    } else {
        assert_eq!((wait, fixture.calls()), (spread, 1));
        fixture.clock.advance(spread);
        fixture.worker.step();
        assert_eq!(fixture.calls(), 2);
    }
    assert_eq!(fixture.worker.step(), GRANT_POLL);
    fixture.clock.advance(seconds(300));
    fixture.worker.step();
    assert_eq!(fixture.calls(), 3);
}

#[test]
fn a_provider_whose_grant_is_withdrawn_collects_at_once_and_not_at_its_slow_tick() {
    let mut fixture = Fixture::slow(Duration::ZERO);
    fixture.set_grant(Grant::Given);
    fixture.worker.step();
    fixture.clock.advance(seconds(3));
    assert_eq!(fixture.worker.step(), GRANT_POLL);
    assert_eq!(fixture.calls(), 1);
    fixture.set_grant(Grant::Withheld);
    fixture.worker.step();
    assert_eq!(fixture.calls(), 2);
    fixture.clock.advance(seconds(3));
    fixture.worker.step();
    assert_eq!(fixture.calls(), 2);
}

#[test]
fn an_unconditional_provider_changes_nothing_about_the_pacing() {
    let mut fixture = Fixture::medium(Duration::ZERO);
    assert_eq!(fixture.worker.step(), MEDIUM);
    fixture.clock.advance(seconds(4));
    assert_eq!(fixture.worker.step(), seconds(6));
    assert_eq!(fixture.calls(), 1);
}

#[test]
fn a_provider_that_starts_withheld_is_collected_once_at_startup() {
    let mut fixture = Fixture::slow(Duration::ZERO);
    fixture.set_grant(Grant::Withheld);
    fixture.worker.step();
    assert_eq!(fixture.calls(), 1);
    assert_eq!(fixture.handle.read().report.status, Status::Ok);
}

#[test]
fn the_opening_spread_is_stable_per_name_and_below_the_limit() {
    for name in [
        "listeners",
        "meshVpn",
        "authEvents",
        "uptimeChecks",
        "",
        "x",
    ] {
        assert_eq!(opening_spread(name), opening_spread(name));
        assert!(opening_spread(name) < Duration::from_millis(OPENING_SPREAD_MS));
    }
}
