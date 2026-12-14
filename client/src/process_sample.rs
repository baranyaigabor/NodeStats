//! The background process sample of the medium tier.
//!
//! It is a bounded view of the busiest processes, always marked `partial`, so the server never
//! infers that a process exited because it is missing from a sample. The complete Task Manager list
//! stays a separate, on-demand path. Every sample is a self-contained snapshot, never a diff, so
//! nothing has to be replayed after a reconnect.

use crate::{
    policy::{Capability, PolicyHandle},
    scheduler::{Context, Provider, Reading, SectionReport},
    tasks::{TaskProcess, Tasks},
};
use serde::{Serialize, Serializer};
use std::sync::Arc;
use time::OffsetDateTime;

/// How many of the busiest processes a sample carries.
pub const PROCESS_SAMPLE_LIMIT: usize = 25;
/// The section name used in the sample.
pub const SECTION: &str = "processes";

/// Collects the busiest processes while the policy allows sharing them.
pub struct ProcessSampler {
    policy: Arc<PolicyHandle>,
    tasks: Option<Tasks>,
}

impl ProcessSampler {
    /// Creates a sampler that follows the live policy.
    pub fn new(policy: Arc<PolicyHandle>) -> Self {
        Self {
            policy,
            tasks: None,
        }
    }
}

impl Provider for ProcessSampler {
    type Output = Option<Vec<TaskProcess>>;

    /// Returns `None` while task sharing is not allowed. Nothing is enumerated in that case.
    fn collect(&mut self, _context: &Context) -> Self::Output {
        if !self.policy.allows(Capability::TaskManagement) {
            self.tasks = None;
            return None;
        }
        let mut processes = self.tasks.get_or_insert_with(Tasks::new).snapshot();
        processes.truncate(PROCESS_SAMPLE_LIMIT);
        Some(processes)
    }
}

/// A process list that can be shared between readers and still be serialized.
pub struct SharedProcesses(Arc<Option<Vec<TaskProcess>>>);

impl Serialize for SharedProcesses {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.as_deref().unwrap_or_default().serialize(serializer)
    }
}

/// The `processSample` object of a sample.
#[derive(Serialize)]
pub struct ProcessSection {
    #[serde(flatten)]
    pub report: SectionReport,
    pub limit: usize,
    pub processes: SharedProcesses,
}

/// The section a reading contributes, or `None` while nothing is shared or collected.
pub fn section(reading: &Reading<Option<Vec<TaskProcess>>>) -> Option<ProcessSection> {
    let shared = Arc::clone(reading.value.as_ref()?);
    shared.is_some().then(|| ProcessSection {
        report: reading.report.clone(),
        limit: PROCESS_SAMPLE_LIMIT,
        processes: SharedProcesses(shared),
    })
}

/// Remembers which collection the server already has.
#[derive(Default)]
pub struct Delivery {
    confirmed: Option<OffsetDateTime>,
}

impl Delivery {
    /// The section when it is newer than the last confirmed one, so one collection is sent once.
    pub fn pending(&self, section: Option<ProcessSection>) -> Option<ProcessSection> {
        section.filter(|section| section.report.collected_at != self.confirmed)
    }

    /// Records that the server accepted the collection made at `collected_at`.
    pub fn confirm(&mut self, collected_at: Option<OffsetDateTime>) {
        self.confirmed = collected_at;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::CONFIG_FILE,
        policy::{self, EntryPoint, Flags},
        scheduler::{Status, Tier},
    };
    use std::fs;
    use time::Duration as TimeDuration;

    fn context() -> Context {
        Context {
            interval: std::time::Duration::from_secs(10),
        }
    }

    fn report(status: Status, collected_at: Option<OffsetDateTime>) -> SectionReport {
        SectionReport {
            tier: Tier::Medium,
            status,
            collected_at,
            partial: true,
            interval_ms: 10_000,
        }
    }

    fn reading(
        status: Status,
        value: Option<Option<Vec<TaskProcess>>>,
        collected_at: Option<OffsetDateTime>,
    ) -> Reading<Option<Vec<TaskProcess>>> {
        Reading {
            value: value.map(Arc::new),
            report: report(status, collected_at),
        }
    }

    fn sharing() -> Flags {
        Flags {
            allow_task_management: true,
            ..Flags::default()
        }
    }

    #[test]
    fn nothing_is_enumerated_while_task_sharing_is_not_allowed() {
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
        let mut sampler = ProcessSampler::new(policy);
        assert!(sampler.collect(&context()).is_none());
        assert!(sampler.tasks.is_none());
    }

    #[test]
    fn an_allowed_sampler_returns_at_most_the_limit_of_processes() {
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, sharing());
        let mut sampler = ProcessSampler::new(policy);
        let processes = sampler.collect(&context()).unwrap();
        assert!(!processes.is_empty());
        assert!(processes.len() <= PROCESS_SAMPLE_LIMIT);
    }

    #[test]
    fn revoking_task_sharing_stops_the_sampler_and_frees_its_state() {
        let (dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
        let config = dir.path().join(CONFIG_FILE);
        fs::write(&config, "allow_task_management = true\n").unwrap();
        policy.fresh();
        let mut sampler = ProcessSampler::new(policy.clone());
        assert!(sampler.collect(&context()).is_some());
        fs::write(&config, "allow_task_management = false\n").unwrap();
        policy.fresh();
        assert!(sampler.collect(&context()).is_none());
        assert!(sampler.tasks.is_none());
    }

    #[test]
    fn no_section_exists_for_missing_unshared_or_aged_out_readings() {
        assert!(section(&reading(Status::Unknown, None, None)).is_none());
        assert!(
            section(&reading(
                Status::Ok,
                Some(None),
                Some(OffsetDateTime::UNIX_EPOCH)
            ))
            .is_none()
        );
        assert!(
            section(&reading(
                Status::Stale,
                None,
                Some(OffsetDateTime::UNIX_EPOCH)
            ))
            .is_none()
        );
    }

    #[test]
    fn the_section_is_partial_and_carries_its_collection_time_and_limit() {
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, sharing());
        let processes = ProcessSampler::new(policy).collect(&context()).unwrap();
        let count = processes.len();
        let collected = OffsetDateTime::UNIX_EPOCH;
        let section = section(&reading(
            Status::Stale,
            Some(Some(processes)),
            Some(collected),
        ))
        .unwrap();
        let json = serde_json::to_value(&section).unwrap();
        assert_eq!(json["partial"], true);
        assert_eq!(json["status"], "stale");
        assert_eq!(json["tier"], "medium");
        assert_eq!(json["collectedAt"], "1970-01-01T00:00:00Z");
        assert_eq!(json["limit"], PROCESS_SAMPLE_LIMIT);
        assert_eq!(json["processes"].as_array().unwrap().len(), count);
    }

    #[test]
    fn a_collection_is_sent_until_it_is_confirmed_and_a_newer_one_is_sent_again() {
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, sharing());
        let mut sampler = ProcessSampler::new(policy);
        let first_time = OffsetDateTime::UNIX_EPOCH;
        let make = |sampler: &mut ProcessSampler, at| {
            let processes = sampler.collect(&context());
            section(&reading(Status::Ok, Some(processes), Some(at))).unwrap()
        };
        let mut delivery = Delivery::default();
        let first = delivery
            .pending(Some(make(&mut sampler, first_time)))
            .unwrap();
        assert!(
            delivery
                .pending(Some(make(&mut sampler, first_time)))
                .is_some()
        );
        delivery.confirm(first.report.collected_at);
        assert!(
            delivery
                .pending(Some(make(&mut sampler, first_time)))
                .is_none()
        );
        let later = first_time + TimeDuration::seconds(10);
        assert!(delivery.pending(Some(make(&mut sampler, later))).is_some());
        assert!(delivery.pending(None).is_none());
    }
}
