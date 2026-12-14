//! Host level telemetry sections.
//!
//! Every package lives in its own module and plugs into the section registry. A package that
//! needs a platform source reads it through small pure parsers, so the fixtures in the tests run
//! on every development machine. A package that has no source on the running platform reports the
//! `unsupported` status instead of an empty value.

use crate::{
    policy::PolicyHandle,
    scheduler::Scheduler,
    sections::{Sections, log_registration},
};
use std::sync::Arc;

pub(crate) mod cpu_topology;
pub(crate) mod failed_services;
pub(crate) mod memory_breakdown;
pub(crate) mod os_limits;
pub(crate) mod power_sources;

/// Registers every host section. Each provider decides for itself whether the platform supports it.
pub(crate) fn register(sections: &mut Sections, scheduler: &Scheduler, policy: &Arc<PolicyHandle>) {
    log_registration(sections.register(scheduler, cpu_topology::CpuTopology));
    log_registration(sections.register(scheduler, os_limits::OsLimits));
    log_registration(sections.register(scheduler, failed_services::FailedServices::new()));
    log_registration(sections.register(
        scheduler,
        memory_breakdown::MemoryBreakdown::new(Arc::clone(policy)),
    ));
    log_registration(sections.register(scheduler, power_sources::PowerSources::new()));
}
