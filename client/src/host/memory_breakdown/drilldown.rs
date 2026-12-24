//! The drill-down below the partition: the largest processes and the containers.
//!
//! Both lists belong to the collection of the partition, so one `collectedAt` describes all of
//! them. A process of a container is not listed twice: it is counted in its container and only
//! tallied as excluded.

use serde::Serialize;
#[cfg(any(target_os = "linux", test))]
use std::{fs, path::Path};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};

/// The most processes the list carries.
pub(super) const TOP_PROCESSES: usize = 10;
/// The most containers the list carries.
#[cfg(any(target_os = "linux", test))]
pub(super) const MAX_CONTAINERS: usize = 50;
const MAX_EXAMINED: usize = 256;
#[cfg(any(target_os = "linux", test))]
const MAX_PIDS: usize = 32_768;
#[cfg(any(target_os = "linux", test))]
const ID_LENGTH: usize = 64;

/// One process of the list.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(super) struct Process {
    pid: u32,
    name: String,
    bytes: u64,
}

/// The process list. Resident memory counts shared pages in every process that maps them, so the
/// figures are never summable.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Processes {
    accounting: &'static str,
    summable: bool,
    #[serde(skip_serializing_if = "is_zero")]
    excluded_container_processes: u32,
    items: Vec<Process>,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

/// Whether a drill-down list is present, and if it is not, why. The frontend words the reason, an
/// old agent that sends no status makes it infer the reason from the platform.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Status {
    /// The list is part of the payload.
    Ok,
    /// The policy of the machine does not allow the list.
    Denied,
    /// The platform cannot produce the list, whatever the policy says.
    Unsupported,
}

/// The container runtime a control group belongs to. Only systems with control groups construct it.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Runtime {
    Docker,
    Containerd,
    Crio,
    Podman,
    Unknown,
}

/// One container of the list.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(super) struct Container {
    id: String,
    runtime: Runtime,
    bytes: u64,
}

/// The container list. A container is counted once, with its control group working set: the usage
/// minus the cache the kernel can reclaim.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Containers {
    accounting: &'static str,
    items: Vec<Container>,
}

/// The control group of a container found in `/proc/{pid}/cgroup`.
#[cfg(any(target_os = "linux", test))]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ContainerGroup {
    pub(crate) id: String,
    pub(crate) runtime: Runtime,
    pub(crate) path: String,
}

#[cfg(any(target_os = "linux", test))]
fn is_container_id(text: &str) -> bool {
    text.len() == ID_LENGTH
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(any(target_os = "linux", test))]
fn component_id(component: &str, parent: Option<&str>) -> Option<(Runtime, String)> {
    let name = component.strip_suffix(".scope").unwrap_or(component);
    for (prefix, runtime) in [
        ("docker-", Runtime::Docker),
        ("cri-containerd-", Runtime::Containerd),
        ("crio-", Runtime::Crio),
        ("libpod-", Runtime::Podman),
    ] {
        if let Some(id) = name.strip_prefix(prefix).filter(|id| is_container_id(id)) {
            return Some((runtime, id.to_owned()));
        }
    }
    if is_container_id(name) {
        let runtime = if parent == Some("docker") {
            Runtime::Docker
        } else {
            Runtime::Unknown
        };
        return Some((runtime, name.to_owned()));
    }
    None
}

/// Finds the container a process belongs to in the text of its `cgroup` file. Only the memory
/// controller line of version 1 and the unified line of version 2 are read.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn container_group(text: &str) -> Option<ContainerGroup> {
    text.lines().find_map(|line| {
        let mut fields = line.splitn(3, ':');
        let (_hierarchy, controllers, path) = (fields.next()?, fields.next()?, fields.next()?);
        if !controllers.is_empty() && !controllers.split(',').any(|name| name == "memory") {
            return None;
        }
        let components: Vec<&str> = path.split('/').collect();
        components
            .iter()
            .enumerate()
            .find_map(|(index, component)| {
                let parent = index.checked_sub(1).map(|previous| components[previous]);
                let (runtime, id) = component_id(component, parent)?;
                Some(ContainerGroup {
                    id,
                    runtime,
                    path: components[..=index].join("/"),
                })
            })
    })
}

#[cfg(any(target_os = "linux", test))]
fn read_number(path: &Path) -> Option<u64> {
    fs::read_to_string(path).ok()?.trim().parse().ok()
}

#[cfg(any(target_os = "linux", test))]
fn stat_field(path: &Path, key: &str) -> Option<u64> {
    fs::read_to_string(path).ok()?.lines().find_map(|line| {
        let (name, value) = line.split_once(' ')?;
        (name == key).then(|| value.trim().parse().ok()).flatten()
    })
}

/// The working set of a control group below `root`, normally `/sys/fs/cgroup`: version 2
/// `memory.current` or version 1 `memory.usage_in_bytes`, minus the inactive file cache.
#[cfg(any(target_os = "linux", test))]
pub(super) fn working_set(root: &Path, group: &str) -> Option<u64> {
    let relative = group.trim_start_matches('/');
    let unified = root.join(relative);
    if let Some(current) = read_number(&unified.join("memory.current")) {
        let inactive = stat_field(&unified.join("memory.stat"), "inactive_file").unwrap_or(0);
        return Some(current.saturating_sub(inactive));
    }
    let legacy = root.join("memory").join(relative);
    let usage = read_number(&legacy.join("memory.usage_in_bytes"))?;
    let inactive = stat_field(&legacy.join("memory.stat"), "total_inactive_file").unwrap_or(0);
    Some(usage.saturating_sub(inactive))
}

/// Lists the containers found below `proc_root`, largest first.
#[cfg(any(target_os = "linux", test))]
pub(super) fn discover(proc_root: &Path, cgroup_root: &Path) -> Vec<Container> {
    let mut found: Vec<ContainerGroup> = Vec::new();
    let pids = fs::read_dir(proc_root).into_iter().flatten().flatten();
    for entry in pids.take(MAX_PIDS) {
        let is_pid = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.bytes().all(|byte| byte.is_ascii_digit()));
        let group = is_pid
            .then(|| fs::read_to_string(entry.path().join("cgroup")).ok())
            .flatten()
            .and_then(|text| container_group(&text));
        if let Some(group) = group
            && !found.iter().any(|known| known.id == group.id)
        {
            found.push(group);
        }
    }
    let mut containers: Vec<Container> = found
        .into_iter()
        .filter_map(|group| {
            Some(Container {
                bytes: working_set(cgroup_root, &group.path)?,
                id: group.id,
                runtime: group.runtime,
            })
        })
        .collect();
    containers.sort_by(|left, right| right.bytes.cmp(&left.bytes).then(left.id.cmp(&right.id)));
    containers.truncate(MAX_CONTAINERS);
    containers
}

/// Takes the largest processes that are not in a container. `candidates` must be sorted by size,
/// largest first, and `in_container` answers for one process id.
pub(super) fn select(
    candidates: Vec<(u32, String, u64)>,
    mut in_container: impl FnMut(u32) -> bool,
) -> Processes {
    let mut items = Vec::new();
    let mut excluded = 0u32;
    for (pid, name, bytes) in candidates.into_iter().take(MAX_EXAMINED) {
        if items.len() >= TOP_PROCESSES {
            break;
        }
        if in_container(pid) {
            excluded += 1;
        } else {
            items.push(Process { pid, name, bytes });
        }
    }
    Processes {
        accounting: "rss",
        summable: false,
        excluded_container_processes: excluded,
        items,
    }
}

/// Reads processes and containers of the running machine.
pub(super) struct Drilldown {
    system: System,
}

impl Drilldown {
    pub(super) fn new() -> Self {
        Self {
            system: System::new(),
        }
    }

    /// Every process with its name and resident memory, largest first. The tasks of Linux, which
    /// are threads that the process table lists next to processes with the memory of their
    /// process, are not read.
    pub(super) fn listing(&mut self) -> Vec<(u32, String, u64)> {
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().without_tasks().with_memory(),
        );
        let mut candidates: Vec<(u32, String, u64)> = self
            .system
            .processes()
            .iter()
            .map(|(pid, process)| {
                (
                    pid.as_u32(),
                    process.name().to_string_lossy().into_owned(),
                    process.memory(),
                )
            })
            .collect();
        candidates.sort_by(|left, right| right.2.cmp(&left.2).then(left.0.cmp(&right.0)));
        candidates
    }

    /// The largest processes outside containers.
    pub(super) fn processes(&mut self) -> Processes {
        select(self.listing(), process_in_container)
    }

    /// Whether the platform can attribute memory to containers: only systems with control groups.
    pub(super) const fn containers_supported() -> bool {
        cfg!(target_os = "linux")
    }

    /// The containers of this machine, or `None` where the platform has no control groups.
    pub(super) fn containers(&self) -> Option<Containers> {
        platform_containers().map(|items| Containers {
            accounting: "cgroupWorkingSet",
            items,
        })
    }
}

#[cfg(target_os = "linux")]
fn process_in_container(pid: u32) -> bool {
    fs::read_to_string(format!("/proc/{pid}/cgroup"))
        .ok()
        .is_some_and(|text| container_group(&text).is_some())
}

#[cfg(not(target_os = "linux"))]
fn process_in_container(_pid: u32) -> bool {
    false
}

#[cfg(target_os = "linux")]
fn platform_containers() -> Option<Vec<Container>> {
    Some(discover(Path::new("/proc"), Path::new("/sys/fs/cgroup")))
}

#[cfg(not(target_os = "linux"))]
fn platform_containers() -> Option<Vec<Container>> {
    None
}
