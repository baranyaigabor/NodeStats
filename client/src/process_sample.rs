//! The background process sample of the medium tier.
//!
//! It is a bounded view of the busiest processes, always marked `partial`, so the server never
//! infers that a process exited because it is missing from a sample. The complete Task Manager list
//! stays a separate, on-demand path. Every sample is a self-contained snapshot, never a diff, so
//! nothing has to be replayed after a reconnect.

use crate::{
    policy::{Capability, PolicyHandle},
    scheduler::{Context, Tier},
    sections::SectionProvider,
    tasks::Tasks,
};
use serde_json::{Value, json};
use std::sync::Arc;

/// How many of the busiest processes a sample carries.
pub const PROCESS_SAMPLE_LIMIT: usize = 25;
/// The section name used in the sample.
pub const SECTION: &str = "processSample";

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

impl SectionProvider for ProcessSampler {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Medium
    }

    fn partial(&self) -> bool {
        true
    }

    /// Returns `None` while task sharing is not allowed. Nothing is enumerated in that case.
    fn collect(&mut self, _context: &Context) -> Option<Value> {
        if !self.policy.allows(Capability::TaskManagement) {
            self.tasks = None;
            return None;
        }
        let mut processes = self
            .tasks
            .get_or_insert_with(Tasks::new)
            .snapshot()
            .processes;
        processes.truncate(PROCESS_SAMPLE_LIMIT);
        let processes = serde_json::to_value(&processes).ok()?;
        Some(json!({"limit": PROCESS_SAMPLE_LIMIT, "processes": processes}))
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
        let section = sampler.collect(&context()).unwrap();
        let processes = section["processes"].as_array().unwrap();
        assert!(!processes.is_empty());
        assert!(processes.len() <= PROCESS_SAMPLE_LIMIT);
        assert_eq!(section["limit"], PROCESS_SAMPLE_LIMIT);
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
    fn the_sample_is_a_partial_medium_section_sent_once_per_collection() {
        let (_dir, policy) = policy::testing::handle(EntryPoint::Host, sharing());
        let sampler = ProcessSampler::new(policy);
        assert_eq!(sampler.name(), "processSample");
        assert_eq!(sampler.tier(), Tier::Medium);
        assert!(sampler.partial());
        assert_eq!(sampler.delivery(), Delivery::PerCollection);
    }
}
