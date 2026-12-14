//! Registers the workload sections of the Docker and Kubernetes package.
//!
//! `sections::standard` calls [`register`] once, so a section of this package never needs another
//! edit of the shared registry.

use crate::{
    cleanup::CleanupInventory,
    image_freshness::ImageFreshness,
    policy::PolicyHandle,
    scheduler::Scheduler,
    sections::{Sections, log_registration},
    service_map::ServiceMap,
    workload_deep::WorkloadDeep,
    workload_inventory::WorkloadInventory,
};
use std::sync::Arc;

/// Registers every workload section. A section that cannot be registered is logged and skipped.
pub(crate) fn register(sections: &mut Sections, scheduler: &Scheduler, policy: &Arc<PolicyHandle>) {
    log_registration(sections.register(scheduler, WorkloadDeep::default()));
    log_registration(sections.register(scheduler, ImageFreshness::new(Arc::clone(policy))));
    log_registration(sections.register(scheduler, ServiceMap::default()));
    log_registration(sections.register(scheduler, CleanupInventory::default()));
    log_registration(sections.register(scheduler, WorkloadInventory::default()));
}
