//! The newest workload inventory, shared between the sampling loop and the executors.
//!
//! A workload command targets a container, deployment or pod that the latest sample reported. The
//! sampling loop publishes the inventory rows of every sample here, and the workload executors read
//! the newest copy together with its age, so a command never acts on a state older than allowed.

use serde_json::Value;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const WORKLOAD_PREFIX: &str = "workload.";
const PRESENT_SUFFIX: &str = ".present";
const CONTROL_SUFFIX: &str = ".control";

/// Whether a metric key belongs to the workload inventory that commands resolve targets with.
pub(crate) fn is_inventory_key(key: &str) -> bool {
    key.starts_with(WORKLOAD_PREFIX)
        && (key.ends_with(PRESENT_SUFFIX) || key.ends_with(CONTROL_SUFFIX))
}

/// The inventory rows of one sample and the moment it was taken.
#[derive(Clone)]
pub(crate) struct Snapshot {
    pub(crate) metrics: Arc<Vec<Value>>,
    pub(crate) age: Duration,
}

struct Stamped {
    metrics: Arc<Vec<Value>>,
    taken_at: Instant,
}

/// The latest published inventory.
#[derive(Default)]
pub(crate) struct WorkloadInventory {
    latest: Mutex<Option<Stamped>>,
}

impl WorkloadInventory {
    /// An inventory nobody published to yet.
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Replaces the inventory with the rows of the newest sample.
    pub(crate) fn publish(&self, metrics: Vec<Value>) {
        let stamped = Stamped {
            metrics: Arc::new(metrics),
            taken_at: Instant::now(),
        };
        *self
            .latest
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(stamped);
    }

    /// Publishes rows that were taken `age` ago.
    #[cfg(test)]
    pub(crate) fn publish_aged(&self, metrics: Vec<Value>, age: Duration) {
        let stamped = Stamped {
            metrics: Arc::new(metrics),
            taken_at: Instant::now().checked_sub(age).unwrap_or_else(Instant::now),
        };
        *self
            .latest
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(stamped);
    }

    /// The newest inventory with its age, or `None` when no sample has been published yet.
    pub(crate) fn latest(&self) -> Option<Snapshot> {
        let guard = self
            .latest
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.as_ref().map(|stamped| Snapshot {
            metrics: Arc::clone(&stamped.metrics),
            age: stamped.taken_at.elapsed(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_presence_and_control_rows_of_workloads_are_inventory() {
        assert!(is_inventory_key("workload.docker.0123456789ab.present"));
        assert!(is_inventory_key("workload.kubernetes.0123456789ab.control"));
        assert!(!is_inventory_key("workload.docker.0123456789ab.cpu"));
        assert!(!is_inventory_key("cpu.total.present"));
    }

    #[test]
    fn nothing_is_known_before_the_first_publication() {
        assert!(WorkloadInventory::new().latest().is_none());
    }

    #[test]
    fn the_newest_publication_replaces_the_older_one_and_ages() {
        let inventory = WorkloadInventory::new();
        inventory.publish(vec![json!({"key": "workload.docker.0123456789ab.present"})]);
        inventory.publish(vec![]);
        let snapshot = inventory.latest().unwrap();
        assert!(snapshot.metrics.is_empty());
        std::thread::sleep(Duration::from_millis(15));
        assert!(inventory.latest().unwrap().age >= Duration::from_millis(15));
    }
}
