use std::{
    collections::{HashMap, HashSet, hash_map::Entry},
    fs,
    path::Path,
    time::{Duration, Instant},
};

use super::{ProcessReading, platform};

#[path = "tasks_linux/tcp.rs"]
mod tcp;

const SAMPLE_INTERVAL: Duration = Duration::from_secs(1);
const DESCRIPTOR_SCAN_BUDGET: Duration = Duration::from_millis(100);

#[derive(Default)]
pub(super) struct ProcessResources {
    previous: HashMap<u32, ProcessSample>,
    tcp_at: Option<Instant>,
    cached: HashMap<u32, ProcessReading>,
    sampled_at: Option<Instant>,
}

struct ProcessSample {
    identity: u64,
    at: Instant,
    gpu: HashMap<DrmClient, GpuEngines>,
    tcp: HashMap<tcp::Socket, tcp::Counters>,
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct DrmClient {
    device: String,
    id: u64,
}

type GpuEngines = HashMap<String, Engine>;

#[derive(Debug)]
struct Engine {
    capacity: u64,
    busy: BusyCounter,
}

#[derive(Debug)]
enum BusyCounter {
    Time(u64),
    Cycles { busy: u64, total: u64 },
}

#[derive(Default)]
struct EngineFields {
    ns: Option<u64>,
    cycles: Option<u64>,
    total: Option<u64>,
    capacity: Option<u64>,
}

impl ProcessResources {
    pub(super) fn sample(&mut self, pids: &[(u32, u64)]) -> HashMap<u32, ProcessReading> {
        let started = Instant::now();
        if self
            .sampled_at
            .is_some_and(|at| started.duration_since(at) < SAMPLE_INTERVAL)
        {
            return pids
                .iter()
                .filter_map(|&(pid, identity)| {
                    let previous = self.previous.get(&pid)?;
                    if previous.identity != identity {
                        return None;
                    }
                    Some((pid, *self.cached.get(&pid)?))
                })
                .collect();
        }
        self.sampled_at = Some(started);
        let deadline = started + DESCRIPTOR_SCAN_BUDGET;
        let mut current = HashMap::with_capacity(pids.len());
        let mut socket_owners = UniqueOwners::default();
        let mut gpu_owners = UniqueOwners::default();

        for &(pid, identity) in pids {
            if Instant::now() >= deadline {
                break;
            }
            let Some(descriptors) = read_descriptors(pid, identity, deadline) else {
                continue;
            };
            for socket in descriptors.sockets {
                socket_owners.record(socket, pid);
            }
            for client in descriptors.gpu.keys() {
                gpu_owners.record(client.clone(), pid);
            }
            current.insert(
                pid,
                ProcessSample {
                    identity,
                    at: descriptors.at,
                    gpu: descriptors.gpu,
                    tcp: HashMap::new(),
                },
            );
        }

        for (&pid, process) in &mut current {
            process.gpu.retain(|client, _| gpu_owners.owns(client, pid));
        }

        let tcp_at = Instant::now();
        if !socket_owners.entries.is_empty()
            && let Some(sockets) = tcp::snapshot()
        {
            for (socket, counters) in sockets {
                if let Some(pid) = socket_owners.owner(&socket.inode)
                    && let Some(process) = current.get_mut(&pid)
                {
                    process.tcp.insert(socket, counters);
                }
            }
            current.retain(|pid, process| platform::identity(*pid) == Some(process.identity));
        }

        let previous_tcp_at = self.tcp_at.replace(tcp_at);
        let mut readings = HashMap::new();
        for (&pid, process) in &mut current {
            let Some(previous) = self
                .previous
                .get(&pid)
                .filter(|previous| previous.identity == process.identity)
            else {
                continue;
            };
            let gpu_percent = gpu_percent(&mut process.gpu, previous, process.at);
            let elapsed = previous_tcp_at.map(|at| tcp_at.duration_since(at));
            let (network_received_per_sec, network_sent_per_sec) = elapsed
                .and_then(|elapsed| tcp::rates(&process.tcp, &previous.tcp, elapsed))
                .map_or((None, None), |(received, sent)| {
                    (Some(received), Some(sent))
                });
            if gpu_percent.is_some() || network_received_per_sec.is_some() {
                readings.insert(
                    pid,
                    ProcessReading {
                        gpu_percent,
                        network_received_per_sec,
                        network_sent_per_sec,
                    },
                );
            }
        }
        self.previous = current;
        self.cached.clone_from(&readings);
        readings
    }
}

struct Descriptors {
    at: Instant,
    gpu: HashMap<DrmClient, GpuEngines>,
    sockets: HashSet<u64>,
}

fn read_descriptors(pid: u32, identity: u64, deadline: Instant) -> Option<Descriptors> {
    let path = Path::new("/proc").join(pid.to_string());
    let mut gpu = HashMap::new();
    let mut sockets = HashSet::new();
    let at = Instant::now();
    for entry in fs::read_dir(path.join("fd")).ok()?.flatten() {
        if Instant::now() >= deadline {
            return None;
        }
        let Ok(target) = fs::read_link(entry.path()) else {
            continue;
        };
        if let Some(inode) = target.to_str().and_then(|target| {
            target
                .strip_prefix("socket:[")?
                .strip_suffix(']')?
                .parse()
                .ok()
        }) {
            sockets.insert(inode);
        } else if target.starts_with("/dev/dri")
            && let Ok(fdinfo) = fs::read_to_string(path.join("fdinfo").join(entry.file_name()))
            && let Some((client, engines)) = parse_fdinfo(&fdinfo)
        {
            gpu.entry(client).or_insert(engines);
        }
    }
    (platform::identity(pid) == Some(identity)).then_some(Descriptors { at, gpu, sockets })
}

struct UniqueOwners<K> {
    entries: HashMap<K, Option<u32>>,
}

impl<K: Eq + std::hash::Hash> Default for UniqueOwners<K> {
    fn default() -> Self {
        Self {
            entries: HashMap::new(),
        }
    }
}

impl<K: Eq + std::hash::Hash> UniqueOwners<K> {
    fn record(&mut self, resource: K, pid: u32) {
        match self.entries.entry(resource) {
            Entry::Vacant(entry) => {
                entry.insert(Some(pid));
            }
            Entry::Occupied(mut entry) if *entry.get() != Some(pid) => {
                entry.insert(None);
            }
            _ => {}
        }
    }

    fn owner(&self, resource: &K) -> Option<u32> {
        self.entries.get(resource).copied().flatten()
    }

    fn owns(&self, resource: &K, pid: u32) -> bool {
        self.owner(resource) == Some(pid)
    }
}

fn parse_fdinfo(info: &str) -> Option<(DrmClient, GpuEngines)> {
    let mut driver = None;
    let mut device = None;
    let mut id = None;
    let mut fields = HashMap::<&str, EngineFields>::new();
    for (key, value) in info.lines().filter_map(|line| line.split_once(':')) {
        let value = value.trim();
        match key {
            "drm-driver" => driver = Some(value),
            "drm-pdev" => device = Some(value),
            "drm-client-id" => id = value.parse().ok(),
            _ => {}
        }
        if let Some(engine) = key.strip_prefix("drm-engine-capacity-") {
            fields.entry(engine).or_default().capacity = value.parse().ok();
        } else if let Some(engine) = key.strip_prefix("drm-engine-") {
            fields.entry(engine).or_default().ns = value
                .strip_suffix(" ns")
                .and_then(|value| value.trim().parse().ok());
        } else if let Some(engine) = key.strip_prefix("drm-cycles-") {
            fields.entry(engine).or_default().cycles = value.parse().ok();
        } else if let Some(engine) = key.strip_prefix("drm-total-cycles-") {
            fields.entry(engine).or_default().total = value.parse().ok();
        }
    }
    let driver = driver.filter(|value| !value.is_empty())?;
    let client = DrmClient {
        device: device.unwrap_or(driver).to_owned(),
        id: id?,
    };
    let engines: GpuEngines = fields
        .into_iter()
        .filter_map(|(name, fields)| {
            let capacity = fields.capacity.unwrap_or(1);
            if capacity == 0 || name.is_empty() {
                return None;
            }
            let busy = if let Some(ns) = fields.ns {
                BusyCounter::Time(ns)
            } else {
                BusyCounter::Cycles {
                    busy: fields.cycles?,
                    total: fields.total?,
                }
            };
            Some((name.to_owned(), Engine { capacity, busy }))
        })
        .collect();
    (!engines.is_empty()).then_some((client, engines))
}

fn gpu_percent(
    current: &mut HashMap<DrmClient, GpuEngines>,
    previous: &ProcessSample,
    at: Instant,
) -> Option<f64> {
    let elapsed = at.duration_since(previous.at);
    let mut utilization = HashMap::<(&str, &str), f64>::new();
    for (client, engines) in current {
        let Some(old_engines) = previous.gpu.get(client) else {
            continue;
        };
        for (engine, counter) in engines {
            if let Some(old) = old_engines.get(engine)
                && let Some(usage) = counter.delta(old, elapsed)
            {
                *utilization.entry((&client.device, engine)).or_default() += usage;
            }
        }
    }
    utilization
        .into_values()
        .reduce(f64::max)
        .map(|ratio| (ratio * 100.).clamp(0., 100.))
}

impl Engine {
    fn delta(&mut self, previous: &Self, elapsed: Duration) -> Option<f64> {
        let capacity = self.capacity as f64;
        if self.capacity != previous.capacity {
            return None;
        }
        match (&mut self.busy, &previous.busy) {
            (BusyCounter::Time(busy), BusyCounter::Time(old)) if !elapsed.is_zero() => {
                let delta = unsigned_delta(busy, *old)?;
                Some(delta as f64 / (elapsed.as_secs_f64() * 1e9 * capacity))
            }
            (
                BusyCounter::Cycles { busy, total },
                BusyCounter::Cycles {
                    busy: old_busy,
                    total: old_total,
                },
            ) => {
                let busy_delta = unsigned_delta(busy, *old_busy);
                let total_delta = total.checked_sub(*old_total).filter(|delta| *delta > 0)?;
                Some(busy_delta? as f64 / (total_delta as f64 * capacity))
            }
            _ => None,
        }
    }
}

fn unsigned_delta(current: &mut u64, previous: u64) -> Option<u64> {
    // The DRM ABI permits transiently decreasing busy counters.
    let delta = current.checked_sub(previous);
    *current = (*current).max(previous);
    delta
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_clients_per_device_and_engine_and_normalizes_capacity() {
        let at = Instant::now();
        let sample = |id, time| {
            format!(
                "drm-driver: i915\ndrm-pdev: 0000:00:02.0\ndrm-client-id: {id}\ndrm-engine-capacity-render: 2\ndrm-engine-render: {time} ns\n"
            )
        };
        let make_gpu = |one, two| {
            HashMap::from([
                parse_fdinfo(&sample(1, one)).unwrap(),
                parse_fdinfo(&sample(2, two)).unwrap(),
            ])
        };
        let previous = ProcessSample {
            identity: 1,
            at,
            gpu: make_gpu(100, 100),
            tcp: HashMap::new(),
        };
        let mut current = make_gpu(300_000_100, 100_000_100);
        assert_eq!(
            gpu_percent(&mut current, &previous, at + Duration::from_secs(1)),
            Some(20.0)
        );
    }

    #[test]
    fn uses_gpu_clock_counter_for_xe_and_preserves_a_measured_zero() {
        let (_, mut current) = parse_fdinfo(
            "drm-driver: xe\ndrm-client-id: 7\ndrm-cycles-rcs: 60\ndrm-total-cycles-rcs: 600\n",
        )
        .unwrap();
        let (_, old) = parse_fdinfo(
            "drm-driver: xe\ndrm-client-id: 7\ndrm-cycles-rcs: 60\ndrm-total-cycles-rcs: 400\n",
        )
        .unwrap();
        assert_eq!(
            current
                .get_mut("rcs")
                .unwrap()
                .delta(&old["rcs"], Duration::ZERO),
            Some(0.0)
        );
    }

    #[test]
    fn leaves_unsupported_and_decreasing_counters_unavailable() {
        assert!(
            parse_fdinfo("drm-driver: amdgpu\ndrm-client-id: 7\ndrm-memory-vram: 123 KiB\n")
                .is_none()
        );
        let mut current = Engine {
            capacity: 1,
            busy: BusyCounter::Time(90),
        };
        let old = Engine {
            capacity: 1,
            busy: BusyCounter::Time(100),
        };
        assert_eq!(current.delta(&old, Duration::from_secs(1)), None);
        assert!(matches!(current.busy, BusyCounter::Time(100)));
    }

    #[test]
    fn drops_descriptors_shared_by_different_processes() {
        let mut owners = UniqueOwners::default();
        owners.record(99, 1);
        owners.record(99, 1);
        assert!(owners.owns(&99, 1));
        owners.record(99, 2);
        owners.record(99, 1);
        assert_eq!(owners.owner(&99), None);
    }
}
