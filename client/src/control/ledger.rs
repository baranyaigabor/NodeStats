//! The agent's memory of the commands it received: deduplication, progress and results.
//!
//! A command is deduplicated by its id and by its request id. A replayed command is never executed
//! twice: its acknowledgements and its result are sent again instead. A result stays in the ledger
//! until the server confirmed it with `stored`, so a reconnect can list it in `hello.resume` and
//! deliver it again. The ledger is bounded and never evicts a command that still runs.

use super::{
    outcome::Outcome,
    wire::{MAX_RESUME_INFLIGHT, MAX_RESUME_UNCONFIRMED, Resume},
};
use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard},
};

/// How far a command has come.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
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

struct Entry {
    id: String,
    request_id: Option<String>,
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

/// The bounded record of the commands of this agent run.
pub(crate) struct Ledger {
    capacity: usize,
    entries: Mutex<Vec<Entry>>,
}

impl Ledger {
    /// A ledger that remembers at most `capacity` commands.
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            capacity,
            entries: Mutex::new(Vec::new()),
        }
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

    /// Records a command that is going to be executed.
    pub(crate) fn accept(&self, id: &str, request_id: Option<&str>) {
        self.insert(Entry {
            id: id.to_owned(),
            request_id: request_id.map(str::to_owned),
            executed: true,
            phase: Phase::Accepted,
            outcome: None,
            stored: false,
        });
    }

    /// Records a command that is refused without being executed, with the outcome to report.
    pub(crate) fn refuse(&self, id: &str, request_id: Option<&str>, outcome: Outcome) {
        self.insert(Entry {
            id: id.to_owned(),
            request_id: request_id.map(str::to_owned),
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
    }

    /// Records that the execution started.
    pub(crate) fn mark_running(&self, id: &str) {
        self.update(id, |entry| {
            if entry.phase == Phase::Accepted {
                entry.phase = Phase::Running;
            }
        });
    }

    /// Records the outcome of an executed command.
    pub(crate) fn finish(&self, id: &str, outcome: Outcome) {
        self.update(id, |entry| {
            if entry.phase != Phase::Finished {
                entry.phase = Phase::Finished;
                entry.outcome = Some(outcome);
            }
        });
    }

    /// Records that the server persisted the result.
    pub(crate) fn mark_stored(&self, id: &str) {
        self.update(id, |entry| entry.stored = true);
    }

    /// Records that the server delivered the command again, so its messages are owed once more.
    pub(crate) fn note_replay(&self, id: &str) {
        self.update(id, |entry| entry.stored = false);
    }

    fn update(&self, id: &str, change: impl FnOnce(&mut Entry)) {
        if let Some(entry) = self.entries().iter_mut().find(|entry| entry.id == id) {
            change(entry);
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
        ledger.accept(&id(1), Some("request-a"));
        assert!(ledger.knows(&id(1), None));
        assert!(ledger.knows(&id(2), Some("request-a")));
        assert!(!ledger.knows(&id(2), Some("request-b")));
        assert!(!ledger.knows(&id(2), None));
    }

    #[test]
    fn progress_is_owed_step_by_step_and_a_result_follows_the_acknowledgements() {
        let ledger = Ledger::new(8);
        let first = id(1);
        ledger.accept(&first, None);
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
        ledger.refuse(&id(1), None, Outcome::expired());
        let owed = ledger.owed(&HashMap::new());
        assert_eq!(
            owed[0].steps,
            [(Phase::Finished, Step::Result(Outcome::expired()))]
        );
    }

    #[test]
    fn the_first_outcome_wins() {
        let ledger = Ledger::new(8);
        ledger.accept(&id(1), None);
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
        ledger.accept(&id(1), None);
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
            ledger.accept(&id(number), None);
            ledger.finish(&id(number), Outcome::succeeded());
        }
        for number in 100..120 {
            ledger.accept(&id(number), None);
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
        ledger.accept(&id(0), None);
        for number in 1..20 {
            ledger.accept(&id(number), None);
            ledger.finish(&id(number), Outcome::succeeded());
        }
        assert!(ledger.knows(&id(0), None));
        assert!(!ledger.knows(&id(1), None));
        assert!(ledger.knows(&id(19), None));
        assert_eq!(ledger.entries().len(), 4);
    }
}
