//! The worker threads that run the checks and keep their state.
//!
//! A small fixed pool of threads takes the check that is due next, probes it and folds the result
//! into its state. The pool size is the concurrency cap, the number of checks is capped by the
//! configuration, and every probe is bounded by its own timeout, so the runner can never grow.

use super::{
    probe::Prober,
    state::{CheckState, Outcome},
};
use crate::network_config::UptimeCheck;
use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{
        Arc, Condvar, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use time::OffsetDateTime;

/// The most probes that run at the same time.
pub(crate) const MAX_CONCURRENT_PROBES: usize = 4;
const IDLE_WAIT: Duration = Duration::from_secs(1);
const MIN_WAIT: Duration = Duration::from_millis(20);
const STAGGER: Duration = Duration::from_millis(250);

struct Slot {
    serial: u64,
    check: UptimeCheck,
    next_due: Instant,
    in_flight: bool,
    state: CheckState,
}

#[derive(Default)]
struct Plan {
    slots: Vec<Slot>,
    next_serial: u64,
}

struct Shared {
    plan: Mutex<Plan>,
    wake: Condvar,
    stop: AtomicBool,
    prober: Prober,
}

fn locked(plan: &Mutex<Plan>) -> MutexGuard<'_, Plan> {
    plan.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Shared {
    fn next_job(&self) -> Option<(u64, UptimeCheck)> {
        let mut plan = locked(&self.plan);
        let now = Instant::now();
        let due = plan
            .slots
            .iter_mut()
            .filter(|slot| !slot.in_flight && slot.next_due <= now)
            .min_by_key(|slot| slot.next_due);
        if let Some(slot) = due {
            slot.in_flight = true;
            return Some((slot.serial, slot.check.clone()));
        }
        let wait = plan
            .slots
            .iter()
            .filter(|slot| !slot.in_flight)
            .map(|slot| slot.next_due.saturating_duration_since(now))
            .min()
            .map_or(IDLE_WAIT, |until| until.clamp(MIN_WAIT, IDLE_WAIT));
        drop(self.wake.wait_timeout(plan, wait));
        None
    }

    fn finish(&self, serial: u64, outcome: Outcome, started: Instant) {
        let mut plan = locked(&self.plan);
        if let Some(slot) = plan.slots.iter_mut().find(|slot| slot.serial == serial) {
            slot.state.apply(
                outcome,
                slot.check.failure_threshold,
                OffsetDateTime::now_utc(),
            );
            slot.in_flight = false;
            slot.next_due = (started + slot.check.interval).max(Instant::now());
        }
    }
}

fn work(shared: &Shared) {
    while !shared.stop.load(Ordering::Relaxed) {
        let Some((serial, check)) = shared.next_job() else {
            continue;
        };
        let started = Instant::now();
        let outcome = catch_unwind(AssertUnwindSafe(|| shared.prober.probe(&check)))
            .unwrap_or_else(|_| Outcome::failed("the probe stopped unexpectedly"));
        shared.finish(serial, outcome, started);
    }
}

/// Runs the configured checks on a bounded pool of threads.
pub(crate) struct Runner {
    shared: Arc<Shared>,
    started: usize,
}

impl Runner {
    /// A runner that has not started any thread yet.
    pub(crate) fn new(prober: Prober) -> Self {
        Self {
            shared: Arc::new(Shared {
                plan: Mutex::new(Plan::default()),
                wake: Condvar::new(),
                stop: AtomicBool::new(false),
                prober,
            }),
            started: 0,
        }
    }

    /// Makes the running checks match `checks`. A check that is unchanged keeps its state, a new or
    /// changed one starts fresh, and a removed one is dropped. Threads start with the first check.
    pub(crate) fn sync(&mut self, checks: &[UptimeCheck]) {
        let now = Instant::now();
        {
            let mut plan = locked(&self.shared.plan);
            let mut kept: Vec<Slot> = Vec::with_capacity(checks.len());
            for (index, check) in checks.iter().enumerate() {
                let existing = plan.slots.iter().position(|slot| slot.check == *check);
                kept.push(match existing {
                    Some(at) => plan.slots.swap_remove(at),
                    None => {
                        plan.next_serial += 1;
                        Slot {
                            serial: plan.next_serial,
                            check: check.clone(),
                            next_due: now + STAGGER * u32::try_from(index).unwrap_or(u32::MAX),
                            in_flight: false,
                            state: CheckState::default(),
                        }
                    }
                });
            }
            plan.slots = kept;
        }
        self.shared.wake.notify_all();
        if !checks.is_empty() {
            self.start_workers();
        }
    }

    fn start_workers(&mut self) {
        while self.started < MAX_CONCURRENT_PROBES {
            let shared = Arc::clone(&self.shared);
            let spawned = thread::Builder::new()
                .name(format!("nodestats-uptime-{}", self.started))
                .spawn(move || work(&shared));
            if spawned.is_err() {
                break;
            }
            self.started += 1;
        }
    }

    /// The checks in configured order with their current state.
    pub(crate) fn snapshot(&self) -> Vec<(UptimeCheck, CheckState)> {
        locked(&self.shared.plan)
            .slots
            .iter()
            .map(|slot| (slot.check.clone(), slot.state.clone()))
            .collect()
    }
}

impl Drop for Runner {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Relaxed);
        self.shared.wake.notify_all();
    }
}
