//! Process names for the process ids a graphics source reports.

use std::collections::HashMap;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

const MAX_NAME_CHARS: usize = 64;

/// The names of the processes in `pids` that still exist.
///
/// A process that ended between the graphics query and this lookup is simply absent from the
/// result, so its entry keeps the id without a name.
pub(crate) fn resolve(pids: &[u32]) -> HashMap<u32, String> {
    if pids.is_empty() {
        return HashMap::new();
    }
    let targets: Vec<Pid> = pids.iter().map(|pid| Pid::from_u32(*pid)).collect();
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&targets),
        true,
        ProcessRefreshKind::nothing(),
    );
    targets
        .iter()
        .filter_map(|pid| {
            let name = system.process(*pid)?.name().to_string_lossy();
            let name: String = name.chars().take(MAX_NAME_CHARS).collect();
            (!name.is_empty()).then(|| (pid.as_u32(), name))
        })
        .collect()
}

#[cfg(test)]
mod tests;
