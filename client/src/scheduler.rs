//! Tiered sampling: every provider collects on its own thread and cadence into a timestamped slot.
//!
//! - The fast tier is about one second and never waits for a slower provider.
//! - The medium tier is 5 to 15 seconds and carries background processes, workloads and engines.
//! - The slow tier is 5 to 15 minutes and carries S.M.A.R.T., inventory and probes.
//!
//! A provider that blocks only delays its own slot. Readers always get the latest value with its
//! original `collectedAt`, flagged `stale` once it is older than the freshness window of its tier.
//! Ticks sit on a fixed grid, so a stuck provider never causes a burst of catch-up collections.
//!
//! A provider whose collecting depends on a switch outside it, such as an opt-in capability, reports
//! its [`Grant`]. The worker looks at the grant every few seconds between two ticks. It collects
//! after a short spread as soon as the grant is given, so a freshly enabled section reports within
//! seconds instead of after the next slow tick, and at once when the grant is withdrawn, so the
//! provider can retract what it reported.
//!
//! New providers implement [`Provider`] and are added with [`Scheduler::register`].

mod clock;
mod control;
mod pacer;
mod slot;
mod tier;

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) use clock::ManualClock;
pub(crate) use clock::{Clock, SystemClock};
pub(crate) use slot::{Availability, Reading, SectionReport, Status};
pub(crate) use tier::Tier;

use std::{
    panic::{self, AssertUnwindSafe},
    sync::{Arc, Condvar, Mutex, PoisonError},
    thread,
    time::{Duration, Instant},
};

/// How often the worker of a provider with a [`Grant`] looks at it between two ticks.
const GRANT_POLL: Duration = Duration::from_secs(5);
/// The largest delay before the first collection after a grant was given. Providers that are given
/// their grant at the same moment, for example from one `config.toml` edit, spread over this window
/// by name.
const OPENING_SPREAD_MS: u64 = 5_000;

use crate::config::Sampling;
use control::Control;
use pacer::Pacer;
use slot::Slot;

/// Whether a switch outside a provider lets it collect, such as a capability of the policy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Grant {
    /// Nothing outside the provider decides whether it collects.
    Unconditional,
    /// The switch is on, so the provider collects.
    Given,
    /// The switch is off, so the provider has nothing to collect.
    Withheld,
}

impl Grant {
    /// [`Grant::Given`] when the switch is on and [`Grant::Withheld`] otherwise.
    pub(crate) fn of(on: bool) -> Self {
        if on { Self::Given } else { Self::Withheld }
    }
}

/// What a provider learns about the tick that is being collected.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Context {
    /// The cadence of the tier at the time of the collection.
    pub(crate) interval: Duration,
}

/// A source of one section of a sample.
pub(crate) trait Provider: Send + 'static {
    /// The collected value, shared with every reader without copying.
    type Output: Send + Sync + 'static;

    /// Collects one value. May block; only this provider's own slot waits for it.
    fn collect(&mut self, context: &Context) -> Self::Output;

    /// What the latest [`Provider::collect`] found out about the source. Read right after each
    /// collection. The default is a source that was read.
    fn availability(&self) -> Availability {
        Availability::Available
    }

    /// Whether a switch outside the provider lets it collect, for example a capability of the
    /// policy. The worker looks at it more often than the tier cadence: it collects after a short
    /// spread when the grant is given and at once when it is withdrawn. The provider is still
    /// collected on its ticks, so it can say that it has nothing.
    fn grant(&self) -> Grant {
        Grant::Unconditional
    }
}

/// Static facts about a provider.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Registration {
    /// A stable section name, also used as the thread name.
    pub(crate) name: &'static str,
    /// The cadence family of the provider.
    pub(crate) tier: Tier,
    /// Whether the section is a bounded sample rather than the complete state.
    pub(crate) partial: bool,
}

impl Registration {
    /// A complete section.
    pub(crate) const fn new(name: &'static str, tier: Tier) -> Self {
        Self {
            name,
            tier,
            partial: false,
        }
    }

    /// Marks the section as a bounded sample.
    pub(crate) const fn partial(mut self) -> Self {
        self.partial = true;
        self
    }
}

/// The read side of one registered provider.
pub(crate) struct Handle<T> {
    registration: Registration,
    slot: Arc<Slot<T>>,
    control: Arc<Control>,
    clock: Arc<dyn Clock>,
}

impl<T> Clone for Handle<T> {
    fn clone(&self) -> Self {
        Self {
            registration: self.registration,
            slot: Arc::clone(&self.slot),
            control: Arc::clone(&self.control),
            clock: Arc::clone(&self.clock),
        }
    }
}

impl<T> Handle<T> {
    /// The section name.
    pub(crate) fn name(&self) -> &'static str {
        self.registration.name
    }

    /// The latest value with its status, never blocking on the provider.
    pub(crate) fn read(&self) -> Reading<T> {
        self.slot.read(
            self.registration.tier,
            self.registration.partial,
            self.control.interval(self.registration.tier),
            self.clock.now(),
        )
    }
}

/// Number of shared worker threads in a scheduler's pool.
///
/// Using a compact bounded pool instead of one thread per provider (~34 threads) saves several MB
/// of stack/thread overhead while guaranteeing a stuck provider cannot block other providers on
/// the same or another tier.
const POOL_WORKERS: usize = 6;

/// Owns the cadences and the shared worker pool of every provider.
///
/// Clones share one pool of workers. The workers stop after the last clone is dropped.
#[derive(Clone)]
pub(crate) struct Scheduler {
    shared: Arc<Shared>,
}

trait TierTask: Send {
    fn tier(&self) -> Tier;
    fn step(&mut self) -> Duration;
}

struct TaskEntry {
    task: Box<dyn TierTask>,
    due_at: Instant,
    running: bool,
}

struct PoolState {
    started: usize,
    entries: Vec<TaskEntry>,
}

struct Shared {
    control: Arc<Control>,
    clock: Arc<dyn Clock>,
    pool: Arc<(Mutex<PoolState>, Condvar)>,
}

impl Drop for Shared {
    fn drop(&mut self) {
        self.control.stop();
        self.pool.1.notify_all();
    }
}

impl Scheduler {
    /// A scheduler on the system clock with the configured medium and slow cadences.
    pub(crate) fn new(fast: Duration, sampling: &Sampling) -> Self {
        let intervals = [fast, sampling.medium, sampling.slow];
        let control = Control::new(intervals, Control::default_bounds());
        Self::with_parts(Arc::new(SystemClock), control)
    }

    /// A scheduler on the given clock, so tests decide how old a collection is.
    #[cfg(test)]
    pub(crate) fn with_clock(clock: Arc<dyn Clock>, fast: Duration, sampling: &Sampling) -> Self {
        let intervals = [fast, sampling.medium, sampling.slow];
        Self::with_parts(clock, Control::new(intervals, Control::default_bounds()))
    }

    fn with_parts(clock: Arc<dyn Clock>, control: Control) -> Self {
        Self {
            shared: Arc::new(Shared {
                control: Arc::new(control),
                clock,
                pool: Arc::new((
                    Mutex::new(PoolState {
                        started: 0,
                        entries: Vec::new(),
                    }),
                    Condvar::new(),
                )),
            }),
        }
    }

    /// The current cadence of a tier.
    #[cfg(any(target_os = "macos", test))]
    pub(crate) fn interval(&self, tier: Tier) -> Duration {
        self.shared.control.interval(tier)
    }

    /// Changes the cadence of a tier. Every worker re-paces immediately.
    pub(crate) fn set_interval(&self, tier: Tier, interval: Duration) {
        self.shared.control.set_interval(tier, interval);
        // Pull every entry of this tier forward so workers re-evaluate immediately.
        let now = Instant::now();
        let (lock, cond) = &*self.shared.pool;
        let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
        for entry in &mut state.entries {
            if entry.task.tier() == tier && !entry.running && entry.due_at > now {
                entry.due_at = now;
            }
        }
        cond.notify_all();
    }

    /// Registers a provider on the scheduler's bounded worker pool and returns its slot handle.
    ///
    /// Workers are spawned lazily up to [`POOL_WORKERS`]. When a thread cannot be started the
    /// handle stays `unknown` and the failure is logged.
    pub(crate) fn register<P: Provider>(
        &self,
        registration: Registration,
        provider: P,
    ) -> Handle<P::Output> {
        let slot = Arc::new(Slot::default());
        let worker = Worker::new(
            registration,
            provider,
            Arc::clone(&slot),
            Arc::clone(&self.shared.control),
            Arc::clone(&self.shared.clock),
        );
        let (lock, cond) = &*self.shared.pool;
        let spawn_index = {
            let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
            state.entries.push(TaskEntry {
                task: Box::new(worker),
                due_at: Instant::now(),
                running: false,
            });
            if state.started < POOL_WORKERS {
                let idx = state.started;
                state.started += 1;
                Some(idx)
            } else {
                None
            }
        };
        if let Some(idx) = spawn_index {
            let pool = Arc::clone(&self.shared.pool);
            let control = Arc::clone(&self.shared.control);
            let name = format!("nodestats-worker-{idx}");
            let spawned = thread::Builder::new()
                .name(name.clone())
                .spawn(move || run_pool_worker(pool, control));
            if let Err(error) = spawned {
                eprintln!("cannot start the {name} thread: {error}");
            }
        }
        cond.notify_all();
        Handle {
            registration,
            slot,
            control: Arc::clone(&self.shared.control),
            clock: Arc::clone(&self.shared.clock),
        }
    }
}

fn run_pool_worker(pool: Arc<(Mutex<PoolState>, Condvar)>, control: Arc<Control>) {
    let (lock, cond) = &*pool;
    loop {
        let picked = {
            let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
            if control.is_stopped() {
                state.entries.clear();
                return;
            }
            let now = Instant::now();
            // Pick the earliest due idle task, preferring faster tiers on ties.
            let mut best: Option<(usize, Tier, Instant)> = None;
            let mut next_wake: Option<Instant> = None;
            for (idx, entry) in state.entries.iter().enumerate() {
                if entry.running {
                    continue;
                }
                if entry.due_at <= now {
                    let tier = entry.task.tier();
                    let replace = match best {
                        None => true,
                        Some((_, best_tier, best_due)) => {
                            (tier.index(), entry.due_at) < (best_tier.index(), best_due)
                        }
                    };
                    if replace {
                        best = Some((idx, tier, entry.due_at));
                    }
                } else {
                    next_wake = Some(match next_wake {
                        None => entry.due_at,
                        Some(earliest) => earliest.min(entry.due_at),
                    });
                }
            }
            if let Some((idx, _, _)) = best {
                // Swap-pop out of the vec while executing? No, keep placeholder slot so indices
                // aren't invalidated; mark running and temporarily take the Box via an Option?
                // Even simpler: swap_remove the entry, run it, and push it back when finished!
                let mut entry = state.entries.swap_remove(idx);
                entry.running = true;
                Some(entry)
            } else {
                let wait = next_wake
                    .map(|due| due.saturating_duration_since(now))
                    .unwrap_or(Duration::from_secs(60));
                let _ = cond
                    .wait_timeout(state, wait)
                    .unwrap_or_else(PoisonError::into_inner);
                None
            }
        };

        let Some(mut entry) = picked else {
            continue;
        };
        if control.is_stopped() {
            drop(entry);
            let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
            state.entries.clear();
            return;
        }
        let wait = entry.task.step();
        let next_due = Instant::now() + wait;
        entry.due_at = next_due;
        entry.running = false;
        let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
        if control.is_stopped() {
            drop(entry);
            state.entries.clear();
            return;
        }
        state.entries.push(entry);
        cond.notify_all();
    }
}

/// A stable delay below [`OPENING_SPREAD_MS`] derived from the section name.
fn opening_spread(name: &str) -> Duration {
    let sum: u64 = name.bytes().map(u64::from).sum();
    Duration::from_millis(sum * 97 % OPENING_SPREAD_MS)
}

struct Worker<P: Provider> {
    registration: Registration,
    provider: P,
    slot: Arc<Slot<P::Output>>,
    control: Arc<Control>,
    clock: Arc<dyn Clock>,
    pacer: Pacer,
    grant: Grant,
    panic_reported: bool,
}

impl<P: Provider> TierTask for Worker<P> {
    fn tier(&self) -> Tier {
        self.registration.tier
    }

    fn step(&mut self) -> Duration {
        Worker::step(self)
    }
}

impl<P: Provider> Worker<P> {
    fn new(
        registration: Registration,
        provider: P,
        slot: Arc<Slot<P::Output>>,
        control: Arc<Control>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        let pacer = Pacer::new(clock.now());
        Self {
            registration,
            provider,
            slot,
            control,
            clock,
            pacer,
            grant: Grant::Unconditional,
            panic_reported: false,
        }
    }

    /// Collects when due and returns how long to wait for the next tick.
    fn step(&mut self) -> Duration {
        let tier = self.registration.tier;
        let interval = self.control.interval(tier);
        self.follow_grant();
        if self.pacer.is_due(self.clock.now()) {
            self.collect(Context { interval });
            self.pacer.finish(interval, self.clock.now());
        } else {
            self.pacer.retune(interval, self.clock.now());
        }
        let wait = self.pacer.until_due(self.clock.now());
        if self.grant == Grant::Unconditional {
            wait
        } else {
            wait.min(GRANT_POLL)
        }
    }

    fn follow_grant(&mut self) {
        let grant = self.provider.grant();
        let now = self.clock.now();
        if self.grant == Grant::Withheld && grant == Grant::Given {
            self.pacer = Pacer::new(now + opening_spread(self.registration.name));
        } else if self.grant == Grant::Given && grant == Grant::Withheld {
            self.pacer = Pacer::new(now);
        }
        self.grant = grant;
    }

    fn collect(&mut self, context: Context) {
        let collected = panic::catch_unwind(AssertUnwindSafe(|| self.provider.collect(&context)));
        match collected {
            Ok(value) => self.slot.store(
                value,
                self.clock.now(),
                self.clock.wall(),
                self.provider.availability(),
            ),
            Err(_) => self.report_panic(),
        }
    }

    fn report_panic(&mut self) {
        if !self.panic_reported {
            self.panic_reported = true;
            eprintln!(
                "the {} sampler failed; keeping its last value",
                self.registration.name
            );
        }
    }
}
