//! The `watchedProcesses` medium-tier section.
//!
//! Unlike `processSample` (top 25 busiest processes), this section inspects every process returned
//! by [`Tasks::snapshot`] for the exact watch names sent by the server in `processWatches`. It
//! stays idle and omits the section while no watches are configured, and emits one empty list if
//! the active watch list is cleared so the server sees the update.

use crate::{
    policy::{Capability, PolicyHandle},
    scheduler::{Context, Grant, Tier},
    sections::SectionProvider,
    tasks::{TaskProcess, Tasks},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

/// Section name used in the sample.
pub const SECTION: &str = "watchedProcesses";
/// Maximum number of process names watched on one node.
pub const MAX_WATCHES: usize = 20;
/// Maximum length of a watched process name (in UTF-16 code units, matching the server schema).
pub const MAX_NAME_LEN: usize = 120;

const MAX_JS_SAFE_INT: u64 = (1 << 53) - 1;

/// Default case-sensitivity for the current operating system: case-insensitive on macOS and
/// Windows, case-sensitive on Linux.
pub const CASE_INSENSITIVE_MATCH: bool = cfg!(any(target_os = "macos", target_os = "windows"));

/// Thread-safe handle holding the current watched process names received from the server.
#[derive(Default)]
pub struct ProcessWatchList {
    names: Mutex<Vec<String>>,
}

impl ProcessWatchList {
    /// Creates an empty watch list.
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns a snapshot of the currently watched names in stable order.
    pub fn get(&self) -> Vec<String> {
        self.names
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Replaces the watch list with deduplicated valid names capped at [`MAX_WATCHES`].
    pub fn set(&self, names: impl IntoIterator<Item = String>) {
        let normalized = normalize_watches(names);
        *self
            .names
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = normalized;
    }
}

/// Filters invalid entries, deduplicates preserving first-seen order, and caps at [`MAX_WATCHES`].
pub fn normalize_watches(names: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out = Vec::new();
    for name in names {
        if name.is_empty() || name.encode_utf16().count() > MAX_NAME_LEN {
            continue;
        }
        if out.iter().any(|existing: &String| existing == &name) {
            continue;
        }
        out.push(name);
        if out.len() >= MAX_WATCHES {
            break;
        }
    }
    out
}

/// Minimal process view read from [`TaskProcess::lean`] without modifying `tasks.rs`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProcessRow {
    pub(crate) pid: u32,
    pub(crate) started: String,
    pub(crate) name: String,
    pub(crate) cpu: f64,
    pub(crate) memory: u64,
    #[serde(default)]
    pub(crate) app_name: Option<String>,
}

impl ProcessRow {
    fn from_task_process(process: &TaskProcess) -> Option<Self> {
        let value = serde_json::to_value(process.lean()).ok()?;
        serde_json::from_value(value).ok()
    }
}

/// Aggregate entry for one watched process name.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchedProcessEntry {
    pub name: String,
    pub instances: u64,
    pub cpu: f64,
    pub memory: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oldest_started: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub newest_started: Option<String>,
    pub starts: u64,
}

/// Payload emitted by the `watchedProcesses` section.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchedProcessesPayload {
    pub complete: bool,
    pub processes: Vec<WatchedProcessEntry>,
}

/// Tracks previously observed `(pid, started)` pairs per watch name so restarts are counted once.
#[derive(Default)]
pub(crate) struct WatchTracker {
    seen: HashMap<String, BTreeSet<(u32, String)>>,
}

impl WatchTracker {
    pub(crate) fn clear(&mut self) {
        self.seen.clear();
    }

    fn retain_watches(&mut self, watches: &[String]) {
        self.seen
            .retain(|name, _| watches.iter().any(|watch| watch == name));
    }

    fn record(&mut self, watch: &str, current: BTreeSet<(u32, String)>, complete: bool) -> u64 {
        match self.seen.get_mut(watch) {
            None => {
                // Establish the baseline on the first observation so already-running processes do
                // not report spurious starts.
                self.seen.insert(watch.to_owned(), current);
                0
            }
            Some(previous) => {
                let mut starts = 0u64;
                for identity in &current {
                    if !previous.contains(identity) {
                        starts = starts.saturating_add(1);
                    }
                }
                if complete {
                    *previous = current;
                } else {
                    previous.extend(current);
                }
                starts
            }
        }
    }
}

fn names_match(candidate: &str, watch: &str, case_insensitive: bool) -> bool {
    if !case_insensitive {
        candidate == watch
    } else if candidate.is_ascii() && watch.is_ascii() {
        candidate.eq_ignore_ascii_case(watch)
    } else {
        candidate.to_lowercase() == watch.to_lowercase()
    }
}

fn process_matches(process: &ProcessRow, watch: &str, case_insensitive: bool) -> bool {
    names_match(&process.name, watch, case_insensitive)
        || process
            .app_name
            .as_deref()
            .is_some_and(|app| names_match(app, watch, case_insensitive))
}

fn parse_started(started: &str) -> Option<u128> {
    if started.is_empty() || started.len() > 24 || !started.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    started.parse::<u128>().ok()
}

/// Evaluates all `watches` across `processes` and updates `tracker`.
pub(crate) fn evaluate_snapshot(
    processes: &[ProcessRow],
    complete: bool,
    watches: &[String],
    tracker: &mut WatchTracker,
    case_insensitive: bool,
) -> WatchedProcessesPayload {
    tracker.retain_watches(watches);
    let mut entries = Vec::with_capacity(watches.len());
    for watch in watches {
        let mut instances = 0u64;
        let mut cpu = 0f64;
        let mut memory = 0u64;
        let mut oldest: Option<(u128, &str)> = None;
        let mut newest: Option<(u128, &str)> = None;
        let mut current_identities = BTreeSet::new();

        for process in processes {
            if !process_matches(process, watch, case_insensitive) {
                continue;
            }
            instances = instances.saturating_add(1);
            if process.cpu.is_finite() && process.cpu >= 0.0 {
                cpu += process.cpu;
            }
            memory = memory.saturating_add(process.memory).min(MAX_JS_SAFE_INT);
            if let Some(value) = parse_started(&process.started) {
                if oldest.is_none_or(|(best, _)| value < best) {
                    oldest = Some((value, process.started.as_str()));
                }
                if newest.is_none_or(|(best, _)| value > best) {
                    newest = Some((value, process.started.as_str()));
                }
                current_identities.insert((process.pid, process.started.clone()));
            }
        }

        let starts = tracker.record(watch, current_identities, complete);
        entries.push(WatchedProcessEntry {
            name: watch.clone(),
            instances,
            cpu,
            memory,
            oldest_started: oldest.map(|(_, raw)| raw.to_owned()),
            newest_started: newest.map(|(_, raw)| raw.to_owned()),
            starts,
        });
    }

    WatchedProcessesPayload {
        complete,
        processes: entries,
    }
}

/// Collects per-watch process aggregates over the full process snapshot while task sharing is
/// allowed.
pub struct WatchedProcesses {
    policy: Arc<PolicyHandle>,
    watches: Arc<ProcessWatchList>,
    tasks: Option<Tasks>,
    tracker: WatchTracker,
    reported_watches: bool,
    was_withheld: AtomicBool,
}

impl WatchedProcesses {
    /// Creates a provider backed by the live policy and server-supplied watch list.
    pub fn new(policy: Arc<PolicyHandle>, watches: Arc<ProcessWatchList>) -> Self {
        Self {
            policy,
            watches,
            tasks: None,
            tracker: WatchTracker::default(),
            reported_watches: false,
            was_withheld: AtomicBool::new(false),
        }
    }
}

impl SectionProvider for WatchedProcesses {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Medium
    }

    fn partial(&self) -> bool {
        false
    }

    fn grant(&self) -> Grant {
        if self.policy.allows(Capability::TaskManagement) {
            Grant::Given
        } else {
            self.was_withheld.store(true, Ordering::Relaxed);
            Grant::Withheld
        }
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        let allowed = self.policy.allows(Capability::TaskManagement);
        if !allowed || self.was_withheld.swap(false, Ordering::Relaxed) {
            self.tasks = None;
            self.tracker.clear();
            self.reported_watches = false;
            if !allowed {
                return None;
            }
        }
        let watches = self.watches.get();
        if watches.is_empty() {
            if self.reported_watches {
                self.reported_watches = false;
                self.tasks = None;
                self.tracker.clear();
                return Some(json!({ "complete": true, "processes": [] }));
            }
            return None;
        }
        self.reported_watches = true;
        let snapshot = self.tasks.get_or_insert_with(Tasks::new).snapshot();
        let rows: Vec<ProcessRow> = snapshot
            .processes
            .iter()
            .filter_map(ProcessRow::from_task_process)
            .collect();
        let payload = evaluate_snapshot(
            &rows,
            !snapshot.truncated,
            &watches,
            &mut self.tracker,
            CASE_INSENSITIVE_MATCH,
        );
        serde_json::to_value(payload).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::CONFIG_FILE,
        policy::{self, EntryPoint, Flags},
        sections::Delivery,
    };
    use std::{fs, time::Duration};

    fn context() -> Context {
        Context {
            interval: Duration::from_secs(10),
        }
    }

    fn sharing() -> Flags {
        Flags {
            allow_task_management: true,
            ..Flags::default()
        }
    }

    fn row(pid: u32, started: &str, name: &str, cpu: f64, memory: u64) -> ProcessRow {
        ProcessRow {
            pid,
            started: started.to_owned(),
            name: name.to_owned(),
            cpu,
            memory,
            app_name: None,
        }
    }

    fn row_with_app(
        pid: u32,
        started: &str,
        name: &str,
        app_name: &str,
        cpu: f64,
        memory: u64,
    ) -> ProcessRow {
        ProcessRow {
            app_name: Some(app_name.to_owned()),
            ..row(pid, started, name, cpu, memory)
        }
    }

    #[test]
    fn normalizes_deduplicates_and_caps_watches_at_twenty() {
        let mut input = vec![
            "".to_owned(),
            "x".repeat(MAX_NAME_LEN + 1),
            "postgres".to_owned(),
            "postgres".to_owned(),
        ];
        for i in 0..25 {
            input.push(format!("svc-{i}"));
        }
        let normalized = normalize_watches(input);
        assert_eq!(normalized.len(), MAX_WATCHES);
        assert_eq!(normalized[0], "postgres");
        assert_eq!(normalized[1], "svc-0");
        assert_eq!(normalized[19], "svc-18");
    }

    #[test]
    fn matches_idle_process_outside_top_200_and_aggregates_instances() {
        let mut rows: Vec<ProcessRow> = (1..=250)
            .map(|pid| row(pid, &format!("{}", 1000 + pid), "busy", 10.0, 100))
            .collect();
        rows.push(row(900, "500", "postgres", 0.5, 4096));
        rows.push(row(901, "90", "postgres", 1.25, 2048));
        rows.push(row(902, "1200", "postgres", 0.25, 1024));

        let watches = vec!["postgres".to_owned(), "absent".to_owned()];
        let mut tracker = WatchTracker::default();
        let payload = evaluate_snapshot(&rows, true, &watches, &mut tracker, false);
        assert!(payload.complete);
        assert_eq!(payload.processes.len(), 2);

        let pg = &payload.processes[0];
        assert_eq!(pg.name, "postgres");
        assert_eq!(pg.instances, 3);
        assert!((pg.cpu - 2.0).abs() < 1e-9);
        assert_eq!(pg.memory, 7168);
        // Numeric comparison: 90 < 500 < 1200 (not lexicographical).
        assert_eq!(pg.oldest_started.as_deref(), Some("90"));
        assert_eq!(pg.newest_started.as_deref(), Some("1200"));
        assert_eq!(pg.starts, 0);

        let absent = &payload.processes[1];
        assert_eq!(absent.name, "absent");
        assert_eq!(absent.instances, 0);
        assert_eq!(absent.cpu, 0.0);
        assert_eq!(absent.memory, 0);
        assert!(absent.oldest_started.is_none());
        assert!(absent.newest_started.is_none());
        assert_eq!(absent.starts, 0);
    }

    #[test]
    fn enforces_case_sensitivity_and_app_name_exact_matching() {
        let rows = vec![
            row_with_app(10, "100", "helper", "Postgres", 2.0, 1024),
            row(11, "101", "postgres-worker", 5.0, 2048),
        ];
        let watches = vec!["postgres".to_owned()];

        let mut sensitive = WatchTracker::default();
        let linux = evaluate_snapshot(&rows, true, &watches, &mut sensitive, false);
        assert_eq!(linux.processes[0].instances, 0);

        let mut insensitive = WatchTracker::default();
        let mac_win = evaluate_snapshot(&rows, true, &watches, &mut insensitive, true);
        assert_eq!(mac_win.processes[0].instances, 1);
        assert_eq!(mac_win.processes[0].memory, 1024);
    }

    #[test]
    fn marks_complete_false_when_snapshot_truncated_and_preserves_baseline() {
        let watches = vec!["worker".to_owned()];
        let mut tracker = WatchTracker::default();

        // Tick 1: complete baseline with pid 10 and pid 20.
        let r1 = evaluate_snapshot(
            &[
                row(10, "100", "worker", 1.0, 500),
                row(20, "101", "worker", 1.0, 500),
            ],
            true,
            &watches,
            &mut tracker,
            false,
        );
        assert!(r1.complete);
        assert_eq!(r1.processes[0].starts, 0);

        // Tick 2: truncated snapshot misses pid 20.
        let r2 = evaluate_snapshot(
            &[row(10, "100", "worker", 1.0, 500)],
            false,
            &watches,
            &mut tracker,
            false,
        );
        assert!(!r2.complete);
        assert_eq!(r2.processes[0].starts, 0);

        // Tick 3: pid 20 is visible again with same start identity; must not count as restart.
        let r3 = evaluate_snapshot(
            &[
                row(10, "100", "worker", 1.0, 500),
                row(20, "101", "worker", 1.0, 500),
            ],
            true,
            &watches,
            &mut tracker,
            false,
        );
        assert!(r3.complete);
        assert_eq!(r3.processes[0].starts, 0);
    }

    #[test]
    fn counts_start_identity_changes_without_double_counting() {
        let watches = vec!["worker".to_owned()];
        let mut tracker = WatchTracker::default();

        // Initial baseline: 2 instances.
        let r0 = evaluate_snapshot(
            &[
                row(10, "100", "worker", 1.0, 100),
                row(11, "101", "worker", 1.0, 100),
            ],
            true,
            &watches,
            &mut tracker,
            false,
        );
        assert_eq!(r0.processes[0].starts, 0);

        // Duplicate entry in same snapshot is not double-counted; same identities -> 0 starts.
        let r1 = evaluate_snapshot(
            &[
                row(10, "100", "worker", 1.0, 100),
                row(10, "100", "worker", 0.0, 0),
                row(11, "101", "worker", 1.0, 100),
            ],
            true,
            &watches,
            &mut tracker,
            false,
        );
        assert_eq!(r1.processes[0].starts, 0);

        // Same pid 10 restarted with new start identity 200 (instances dropped 2 -> 1).
        let r2 = evaluate_snapshot(
            &[row(10, "200", "worker", 1.0, 100)],
            true,
            &watches,
            &mut tracker,
            false,
        );
        assert_eq!(r2.processes[0].instances, 1);
        assert_eq!(r2.processes[0].starts, 1);

        // Replaced by pid 12 with start identity 300 (instances stayed 1).
        let r3 = evaluate_snapshot(
            &[row(12, "300", "worker", 1.0, 100)],
            true,
            &watches,
            &mut tracker,
            false,
        );
        assert_eq!(r3.processes[0].instances, 1);
        assert_eq!(r3.processes[0].starts, 1);

        // Unchanged on next tick -> 0 starts.
        let r4 = evaluate_snapshot(
            &[row(12, "300", "worker", 1.0, 100)],
            true,
            &watches,
            &mut tracker,
            false,
        );
        assert_eq!(r4.processes[0].starts, 0);

        // Stopped -> 0 starts.
        let r5 = evaluate_snapshot(&[], true, &watches, &mut tracker, false);
        assert_eq!(r5.processes[0].instances, 0);
        assert_eq!(r5.processes[0].starts, 0);

        // Started again -> 1 start.
        let r6 = evaluate_snapshot(
            &[row(13, "400", "worker", 1.0, 100)],
            true,
            &watches,
            &mut tracker,
            false,
        );
        assert_eq!(r6.processes[0].instances, 1);
        assert_eq!(r6.processes[0].starts, 1);
    }

    #[test]
    fn skips_when_empty_reports_clear_once_and_gates_on_policy() {
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
        let watches = Arc::new(ProcessWatchList::new());
        watches.set(["nonexistent-watch-xyz".to_owned()]);
        let mut provider = WatchedProcesses::new(policy, Arc::clone(&watches));
        assert_eq!(provider.grant(), Grant::Withheld);
        assert!(provider.collect(&context()).is_none());
        assert!(provider.tasks.is_none());

        let (dir, live_policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
        let config = dir.path().join(CONFIG_FILE);
        fs::write(&config, "allow_task_management = true\n").unwrap();
        live_policy.fresh();

        let live_watches = Arc::new(ProcessWatchList::new());
        let mut live = WatchedProcesses::new(live_policy.clone(), Arc::clone(&live_watches));
        assert_eq!(live.name(), "watchedProcesses");
        assert_eq!(live.tier(), Tier::Medium);
        assert!(!live.partial());
        assert_eq!(live.delivery(), Delivery::PerCollection);
        assert_eq!(live.grant(), Grant::Given);

        // No watches yet -> skipped without enumerating tasks.
        assert!(live.collect(&context()).is_none());
        assert!(live.tasks.is_none());

        // Set a watch -> emits section with one entry.
        live_watches.set(["nonexistent-watch-xyz".to_owned()]);
        let active = live.collect(&context()).expect("active watch emits");
        assert_eq!(active["processes"].as_array().unwrap().len(), 1);
        assert_eq!(active["processes"][0]["name"], "nonexistent-watch-xyz");
        assert_eq!(active["processes"][0]["instances"], 0);

        // Clear watches -> emits empty list once, then skips again.
        live_watches.set(Vec::<String>::new());
        let cleared = live.collect(&context()).expect("clear emits empty list");
        assert_eq!(cleared, json!({ "complete": true, "processes": [] }));
        assert!(live.collect(&context()).is_none());

        // Revoking task sharing clears state and withholds grant.
        live_watches.set(["nonexistent-watch-xyz".to_owned()]);
        assert!(live.collect(&context()).is_some());
        fs::write(&config, "allow_task_management = false\n").unwrap();
        live_policy.fresh();
        assert_eq!(live.grant(), Grant::Withheld);
        assert!(live.collect(&context()).is_none());
        assert!(live.tasks.is_none());

        let (_dir2, sharing_policy) = policy::testing::handle(EntryPoint::Host, sharing());
        let provider2 = WatchedProcesses::new(sharing_policy, Arc::new(ProcessWatchList::new()));
        assert_eq!(provider2.grant(), Grant::Given);
    }
}
