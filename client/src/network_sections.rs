//! Network, VPN, audit, uptime and inventory sections.
//!
//! The package modules stay independent: each one owns its collection, its tests and its section
//! name, and this module only plugs them into the registry. A provider that is not granted by the
//! capability policy, or has nothing configured, collects nothing and emits no section.

use crate::{
    listeners, mesh_vpn,
    policy::PolicyHandle,
    scheduler::Scheduler,
    sections::{Sections, log_registration},
    system_inventory, uptime_checks,
};
use std::sync::Arc;

/// Registers every network section. `authEvents` has a source on Linux, Windows and macOS.
pub(crate) fn register(sections: &mut Sections, scheduler: &Scheduler, policy: &Arc<PolicyHandle>) {
    log_registration(sections.register(scheduler, listeners::Listeners::new(Arc::clone(policy))));
    log_registration(sections.register(scheduler, mesh_vpn::MeshVpn::new(Arc::clone(policy))));
    #[cfg(any(target_os = "linux", windows, target_os = "macos"))]
    log_registration(sections.register(
        scheduler,
        crate::auth_events::AuthEvents::new(Arc::clone(policy)),
    ));
    log_registration(sections.register(
        scheduler,
        uptime_checks::UptimeChecks::new(Arc::clone(policy)),
    ));
    log_registration(sections.register(scheduler, system_inventory::SystemInventory::new()));
}
