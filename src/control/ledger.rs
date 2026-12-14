//! The agent's memory of the commands it received: deduplication, progress and results.
//!
//! A command is deduplicated by its id and by its request id. A replayed command is never executed
//! twice: its acknowledgements and its result are sent again instead. A result stays in the ledger
//! until the server confirmed it with `stored`, so a reconnect can list it in `hello.resume` and
//! deliver it again. The ledger is bounded and never evicts a command that still runs.
//!
//! A ledger made with [`Ledger::persistent`] keeps a copy of itself in the state directory, see
//! [`store`], so all of this also holds across a restart of the agent. A command that was running
//! when the agent stopped comes back as an [`Orphan`] that the dispatcher has to settle.

mod store;

use super::{
    outcome::Outcome,
    wire::{MAX_RESUME_INFLIGHT, MAX_RESUME_UNCONFIRMED, Resume},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard},
};

pub(crate) use self::store::Store;

/// How far a command has come.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Phase {
    /// Validated and queued locally.
    Accepted,
    /// The executor runs.
    Running,
    /// The outcome is known.
    Finished,
}

/// One message the agent still owes the server for a command.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Step {
    /// The command was accepted.
    Accepted,
    /// The execution started.
    Running,
    /// The final outcome.
    Result(Outcome),
}

/// The messages owed for one command, oldest first.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Owed {
    pub(crate) command_id: String,
    pub(crate) steps: Vec<(Phase, Step)>,
}

/// A command that was still running when the agent stopped.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Orphan {
    /// The identifier of the command.
    pub(crate) id: String,
    /// The command kind, which names the executor that may know what became of it.
    pub(crate) kind: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: String,
    request_id: Option<String>,
    kind: String,
    executed: bool,
    phase: Phase,
    outcome: Option<Outcome>,
    stored: bool,
}

impl Entry {
    fn owed(&self, announced: Option<Phase>) -> Vec<(Phase, Step)> {
        if self.stored {
            return Vec::new();
        }
        [Phase::Accepted, Phase::Running, Phase::Finished]
            .into_iter()
            .filter(|phase| *phase <= self.phase && Some(*phase) > announced)
            .filter_map(|phase| self.step(phase).map(|step| (phase, step)))
            .collect()
    }

    fn step(&self, phase: Phase) -> Option<Step> {
        match phase {
            Phase::Accepted => self.executed.then_some(Step::Accepted),
            Phase::Running => self.executed.then_some(Step::Running),
            Phase::Finished => self.outcome.clone().map(Step::Result),
        }
    }

    fn in_flight(&self) -> bool {
        self.phase != Phase::Finished
    }

    fn removable(&self) -> bool {
        self.phase == Phase::Finished
    }
}

/// The bounded record of the commands of this agent.
pub(crate) struct Ledger {
    capacity: usize,
    entries: Mutex<Vec<Entry>>,
    store: Option<Store>,
    orphans: Mutex<Vec<Orphan>>,
}

impl Ledger {
    /// A ledger that remembers at most `capacity` commands and forgets them when the agent stops.
    #[cfg(test)]
    pub(crate) fn new(capacity: usize) -> Self {
        Self::with(capacity, None, Vec::new())
    }

    /// A ledger that remembers at most `capacity` commands, also across a restart of the agent.
    ///
    /// It starts with what `store` holds. A file that cannot be used is set aside and the ledger
    /// starts empty. Every change is written back before the call that made it returns.
    pub(crate) fn persistent(capacity: usize, store: Store) -> Self {
        let entries = store.load(capacity);
        Self::with(capacity, Some(store), entries)
    }

    fn with(capacity: usize, store: Option<Store>, entries: Vec<Entry>) -> Self {
        let orphans = entries
            .iter()
            .filter(|entry| entry.in_flight())
            .map(|entry| Orphan {
                id: entry.id.clone(),
                kind: entry.kind.clone(),
            })
            .collect();
        Self {
            capacity,
            entries: Mutex::new(entries),
            store,
            orphans: Mutex::new(orphans),
        }
    }

    /// The commands that were running when the agent last stopped, each of them once.
    pub(crate) fn take_orphans(&self) -> Vec<Orphan> {
        std::mem::take(
            &mut *self
                .orphans
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        )
    }

    fn entries(&self) -> MutexGuard<'_, Vec<Entry>> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Whether a command with this id or request id is already known.
    pub(crate) fn knows(&self, id: &str, request_id: Option<&str>) -> bool {
        self.entries().iter().any(|entry| {
            entry.id == id || (request_id.is_some() && entry.request_id.as_deref() == request_id)
        })
    }

    /// Whether a command with this id is known.
    pub(crate) fn has_id(&self, id: &str) -> bool {
        self.entries().iter().any(|entry| entry.id == id)
    }

    /// The ids of the commands whose outcome is known.
    pub(crate) fn finished_ids(&self) -> Vec<String> {
        self.entries()
            .iter()
            .filter(|entry| entry.phase == Phase::Finished)
            .map(|entry| entry.id.clone())
            .collect()
    }

    /// The number of commands that were accepted and have not finished.
    pub(crate) fn in_flight(&self) -> usize {
        self.entries()
            .iter()
            .filter(|entry| entry.in_flight())
            .count()
    }

    /// Records a command of `kind` that is going to be executed.
    pub(crate) fn accept(&self, id: &str, request_id: Option<&str>, kind: &str) {
        self.insert(Entry {
            id: id.to_owned(),
            request_id: request_id.map(str::to_owned),
            kind: kind.to_owned(),
            executed: true,
            phase: Phase::Accepted,
            outcome: None,
            stored: false,
        });
    }

    /// Records a command of `kind` that is refused without being executed, with the outcome to report.
    pub(crate) fn refuse(&self, id: &str, request_id: Option<&str>, kind: &str, outcome: Outcome) {
        self.insert(Entry {
            id: id.to_owned(),
            request_id: request_id.map(str::to_owned),
            kind: kind.to_owned(),
            executed: false,
            phase: Phase::Finished,
            outcome: Some(outcome),
            stored: false,
        });
    }

    fn insert(&self, entry: Entry) {
        let mut entries = self.entries();
        entries.push(entry);
        while entries.len() > self.capacity {
            let Some(index) = entries.iter().position(Entry::removable) else {
                break;
            };
            entries.remove(index);
        }
        self.save(&entries);
    }

    /// Records that the execution started.
    pub(crate) fn mark_running(&self, id: &str) {
        self.update(id, false, |entry| {
            if entry.phase == Phase::Accepted {
                entry.phase = Phase::Running;
            }
        });
    }

    /// Records the outcome of an executed command.
    pub(crate) fn finish(&self, id: &str, outcome: Outcome) {
        self.update(id, true, |entry| {
            if entry.phase != Phase::Finished {
                entry.phase = Phase::Finished;
                entry.outcome = Some(outcome);
            }
        });
    }

    /// Records that the server persisted the result.
    pub(crate) fn mark_stored(&self, id: &str) {
        self.update(id, true, |entry| entry.stored = true);
    }

    /// Records that the server delivered the command again, so its messages are owed once more.
    pub(crate) fn note_replay(&self, id: &str) {
        self.update(id, false, |entry| entry.stored = false);
    }

    fn update(&self, id: &str, durable: bool, change: impl FnOnce(&mut Entry)) {
        let mut entries = self.entries();
        if let Some(entry) = entries.iter_mut().find(|entry| entry.id == id) {
            change(entry);
            if durable {
                self.save(&entries);
            }
        }
    }

    fn save(&self, entries: &[Entry]) {
        if let Some(store) = &self.store {
            store.save(entries);
        }
    }

    /// The messages owed to the server, given the phase already announced on this connection.
    pub(crate) fn owed(&self, announced: &HashMap<String, Phase>) -> Vec<Owed> {
        self.entries()
            .iter()
            .filter_map(|entry| {
                let steps = entry.owed(announced.get(&entry.id).copied());
                (!steps.is_empty()).then(|| Owed {
                    command_id: entry.id.clone(),
                    steps,
                })
            })
            .collect()
    }

    /// The lists for `hello.resume`: commands still held and results without a `stored`.
    pub(crate) fn resume(&self) -> Resume {
        let entries = self.entries();
        let newest = |keep: fn(&Entry) -> bool, limit: usize| {
            let mut ids: Vec<String> = entries
                .iter()
                .rev()
                .filter(|entry| keep(entry))
                .take(limit)
                .map(|entry| entry.id.clone())
                .collect();
            ids.reverse();
            ids
        };
        Resume {
            inflight: newest(|entry| entry.in_flight(), MAX_RESUME_INFLIGHT),
            unconfirmed: newest(
                |entry| entry.phase == Phase::Finished && !entry.stored,
                MAX_RESUME_UNCONFIRMED,
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KIND: &str = "cleanup";

    fn id(number: usize) -> String {
        format!("00000000-0000-4000-8000-{number:012}")
    }

    fn announced(pairs: &[(&str, Phase)]) -> HashMap<String, Phase> {
        pairs
            .iter()
            .map(|(id, phase)| ((*id).to_owned(), *phase))
            .collect()
    }

    #[test]
    fn a_command_is_known_by_its_id_and_by_its_request_id() {
        let ledger = Ledger::new(8);
        ledger.accept(&id(1), Some("request-a"), KIND);
        assert!(ledger.knows(&id(1), None));
        assert!(ledger.knows(&id(2), Some("request-a")));
        assert!(!ledger.knows(&id(2), Some("request-b")));
        assert!(!ledger.knows(&id(2), None));
    }

    #[test]
    fn progress_is_owed_step_by_step_and_a_result_follows_the_acknowledgements() {
        let ledger = Ledger::new(8);
        let first = id(1);
        ledger.accept(&first, None, KIND);
        let owed = ledger.owed(&HashMap::new());
        assert_eq!(owed[0].steps, [(Phase::Accepted, Step::Accepted)]);

        ledger.mark_running(&first);
        let owed = ledger.owed(&announced(&[(&first, Phase::Accepted)]));
        assert_eq!(owed[0].steps, [(Phase::Running, Step::Running)]);

        ledger.finish(&first, Outcome::succeeded());
        let owed = ledger.owed(&announced(&[(&first, Phase::Accepted)]));
        assert_eq!(
            owed[0].steps,
            [
                (Phase::Running, Step::Running),
                (Phase::Finished, Step::Result(Outcome::succeeded()))
            ]
        );
        assert!(
            ledger
                .owed(&announced(&[(&first, Phase::Finished)]))
                .is_empty()
        );
    }

    #[test]
    fn a_refused_command_owes_only_its_result() {
        let ledger = Ledger::new(8);
        ledger.refuse(&id(1), None, KIND, Outcome::expired());
        let owed = ledger.owed(&HashMap::new());
        assert_eq!(
            owed[0].steps,
            [(Phase::Finished, Step::Result(Outcome::expired()))]
        );
    }

    #[test]
    fn the_first_outcome_wins() {
        let ledger = Ledger::new(8);
        ledger.accept(&id(1), None, KIND);
        ledger.finish(&id(1), Outcome::succeeded());
        ledger.finish(&id(1), Outcome::failed("late", "late"));
        let owed = ledger.owed(&HashMap::new());
        assert!(matches!(
            owed[0].steps.last(),
            Some((_, Step::Result(outcome))) if *outcome == Outcome::succeeded()
        ));
    }

    #[test]
    fn a_stored_result_is_no_longer_owed_until_the_command_is_replayed() {
        let ledger = Ledger::new(8);
        ledger.accept(&id(1), None, KIND);
        ledger.finish(&id(1), Outcome::succeeded());
        ledger.mark_stored(&id(1));
        assert!(ledger.owed(&HashMap::new()).is_empty());
        assert!(ledger.resume().unconfirmed.is_empty());
        assert!(ledger.knows(&id(1), None));

        ledger.note_replay(&id(1));
        assert_eq!(ledger.owed(&HashMap::new())[0].steps.len(), 3);
    }

    #[test]
    fn resume_lists_are_bounded_and_keep_the_newest_ids() {
        let ledger = Ledger::new(512);
        for number in 0..100 {
            ledger.accept(&id(number), None, KIND);
            ledger.finish(&id(number), Outcome::succeeded());
        }
        for number in 100..120 {
            ledger.accept(&id(number), None, KIND);
        }
        let resume = ledger.resume();
        assert_eq!(resume.inflight.len(), MAX_RESUME_INFLIGHT);
        assert_eq!(resume.inflight.last(), Some(&id(119)));
        assert_eq!(resume.unconfirmed.len(), MAX_RESUME_UNCONFIRMED);
        assert_eq!(resume.unconfirmed.last(), Some(&id(99)));
        assert_eq!(ledger.in_flight(), 20);
    }

    #[test]
    fn the_ledger_is_bounded_and_never_evicts_a_running_command() {
        let ledger = Ledger::new(4);
        ledger.accept(&id(0), None, KIND);
        for number in 1..20 {
            ledger.accept(&id(number), None, KIND);
            ledger.finish(&id(number), Outcome::succeeded());
        }
        assert!(ledger.knows(&id(0), None));
        assert!(!ledger.knows(&id(1), None));
        assert!(ledger.knows(&id(19), None));
        assert_eq!(ledger.entries().len(), 4);
    }

    fn persistent(directory: &tempfile::TempDir, capacity: usize) -> Ledger {
        Ledger::persistent(capacity, Store::in_directory(directory.path()))
    }

    #[test]
    fn a_persistent_ledger_still_knows_its_commands_after_a_restart() {
        let directory = tempfile::tempdir().unwrap();
        let first = persistent(&directory, 8);
        first.accept(&id(1), Some("request-a"), KIND);
        first.finish(&id(1), Outcome::succeeded());
        first.refuse(&id(2), None, KIND, Outcome::expired());
        drop(first);

        let second = persistent(&directory, 8);
        assert!(second.knows(&id(1), None));
        assert!(second.knows(&id(9), Some("request-a")));
        assert!(second.knows(&id(2), None));
        assert!(second.take_orphans().is_empty());
        assert_eq!(
            second.resume().unconfirmed,
            [id(1), id(2)],
            "results the server never confirmed are listed again"
        );
        let owed = second.owed(&HashMap::new());
        assert_eq!(
            owed[0].steps.last(),
            Some(&(Phase::Finished, Step::Result(Outcome::succeeded())))
        );
        assert_eq!(
            owed[1].steps,
            [(Phase::Finished, Step::Result(Outcome::expired()))]
        );
    }

    #[test]
    fn a_command_that_was_running_returns_as_an_orphan_exactly_once() {
        let directory = tempfile::tempdir().unwrap();
        let first = persistent(&directory, 8);
        first.accept(&id(1), None, "selfUpdate");
        first.mark_running(&id(1));
        first.accept(&id(2), None, KIND);
        first.finish(&id(2), Outcome::succeeded());
        drop(first);

        let second = persistent(&directory, 8);
        assert_eq!(
            second.take_orphans(),
            [Orphan {
                id: id(1),
                kind: String::from("selfUpdate")
            }]
        );
        assert!(second.take_orphans().is_empty());
        assert_eq!(second.in_flight(), 1);
        assert_eq!(second.resume().inflight, [id(1)]);
        second.finish(&id(1), Outcome::failed("agentRestarted", "x"));
        assert_eq!(second.in_flight(), 0);
    }

    #[test]
    fn a_settled_orphan_is_final_after_the_next_restart() {
        let directory = tempfile::tempdir().unwrap();
        let first = persistent(&directory, 8);
        first.accept(&id(1), None, KIND);
        drop(first);
        let second = persistent(&directory, 8);
        second.finish(&id(1), Outcome::succeeded());
        drop(second);
        let third = persistent(&directory, 8);
        assert!(third.take_orphans().is_empty());
        assert!(third.knows(&id(1), None));
    }

    #[test]
    fn a_confirmed_result_stays_confirmed_after_a_restart() {
        let directory = tempfile::tempdir().unwrap();
        let first = persistent(&directory, 8);
        first.accept(&id(1), None, KIND);
        first.finish(&id(1), Outcome::succeeded_with_logs("lines".into()));
        first.mark_stored(&id(1));
        drop(first);

        let second = persistent(&directory, 8);
        assert!(second.resume().unconfirmed.is_empty());
        assert!(second.owed(&HashMap::new()).is_empty());
        second.note_replay(&id(1));
        let owed = second.owed(&HashMap::new());
        assert!(matches!(
            owed[0].steps.last(),
            Some((_, Step::Result(outcome))) if outcome.log_chars().is_none()
        ));
    }

    #[test]
    fn the_restored_ledger_is_bounded_like_a_fresh_one() {
        let directory = tempfile::tempdir().unwrap();
        let first = persistent(&directory, 64);
        for number in 0..20 {
            first.accept(&id(number), None, KIND);
            first.finish(&id(number), Outcome::succeeded());
        }
        drop(first);
        let second = persistent(&directory, 5);
        assert!(!second.knows(&id(14), None));
        assert!(second.knows(&id(15), None));
        assert!(second.knows(&id(19), None));
    }

    #[test]
    fn a_damaged_file_starts_an_empty_ledger_that_works() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(directory.path().join(store::FILE_NAME), b"\x00\x01 garbage").unwrap();
        let ledger = persistent(&directory, 8);
        assert!(!ledger.knows(&id(1), None));
        ledger.accept(&id(1), None, KIND);
        ledger.finish(&id(1), Outcome::succeeded());
        drop(ledger);
        assert!(persistent(&directory, 8).knows(&id(1), None));
        assert!(directory.path().join(store::CORRUPT_NAME).exists());
    }

    #[test]
    fn a_ledger_that_cannot_write_still_deduplicates_in_memory() {
        let directory = tempfile::tempdir().unwrap();
        let ledger = Ledger::persistent(8, Store::in_directory(&directory.path().join("gone")));
        ledger.accept(&id(1), None, KIND);
        ledger.finish(&id(1), Outcome::succeeded());
        assert!(ledger.knows(&id(1), None));
        assert_eq!(ledger.resume().unconfirmed, [id(1)]);
    }
}
