use crate::scheduler::{Availability, Context, Provider};
use crate::workload_control::Engine;
use crate::{disk_activity::Baselines, metrics::Metric, platform::probe};
use serde_json::Value;

mod storage;
use std::{
    collections::HashMap,
    path::Path,
    time::{Duration, Instant},
};

mod activity;

use activity::{Activity, KubernetesCounters, Signal};

struct Usage {
    cpu: Option<f64>,
    cpu_limit: Option<f64>,
    memory: Option<f64>,
    memory_limit: Option<f64>,
    storage: storage::Reading,
    activity: Activity,
    network: Activity,
    control: bool,
}

impl Default for Usage {
    fn default() -> Self {
        Self {
            cpu: None,
            cpu_limit: None,
            memory: None,
            memory_limit: None,
            storage: storage::Reading::default(),
            activity: Activity::default(),
            network: Activity::empty(Signal::Network),
            control: false,
        }
    }
}

struct Workload {
    kind: &'static str,
    id: String,
    name: String,
    running: bool,
    compose_project: Option<String>,
    compose_service: Option<String>,
    usage: Usage,
}

impl Workload {
    fn readings(self, host_cpu: f64, host_memory: f64) -> Vec<Metric> {
        let (kind, scope, aggregate) = match self.kind {
            "docker-runtime" => ("docker", "Docker runtime", true),
            "docker-project" => ("docker", "Docker Compose project", true),
            "docker-service" => ("docker", "Docker service", true),
            "kube-cluster" => ("kubernetes", "Kubernetes cluster", true),
            "kube-namespace" => ("kubernetes", "Kubernetes namespace", true),
            "kube-service" => ("kubernetes", "Kubernetes service", true),
            "deployment" => ("kubernetes", "Kubernetes deployment", true),
            "kube-container" => ("kubernetes", "Kubernetes container", false),
            kind => (kind, "Workload inventory", false),
        };
        let prefix = format!("workload.{kind}.{}", self.id);
        let u = self.usage;
        let percent =
            |used: Option<f64>, limit: Option<f64>| Some(100. * used? / limit.filter(|v| *v > 0.)?);
        let mut inventory = Metric::new(
            format!("{prefix}.present"),
            self.name.chars().take(160).collect::<String>(),
            "system",
            "",
            if self.running { 1. } else { 0. },
            scope,
        );
        inventory.compose_project = self.compose_project;
        inventory.compose_service = self.compose_service;
        let mut metrics = vec![inventory];
        if u.control || matches!(self.kind, "docker-project" | "docker-service") {
            metrics.push(Metric::new(
                format!("{prefix}.control"),
                "Workload controls",
                "system",
                "",
                1.,
                scope,
            ));
        }
        for (suffix, label, value) in [
            ("used", "Storage used", u.storage.used),
            ("capacity", "Storage capacity", u.storage.capacity),
        ] {
            if let Some(value) = value {
                metrics.push(Metric::new(
                    format!("{prefix}.storage.{suffix}"),
                    label,
                    "storage",
                    "B",
                    value as f64,
                    scope,
                ));
            }
        }
        if matches!(kind, "docker" | "kubernetes") {
            for (index, (direction, label)) in [
                ("read", "Disk read throughput"),
                ("write", "Disk write throughput"),
            ]
            .into_iter()
            .enumerate()
            {
                let key = format!("{prefix}.storage.{direction}");
                metrics.push(match u.activity.rates.filter(|_| self.running) {
                    Some(rates) => Metric::new(key, label, "storage", "B/s", rates[index], scope),
                    None => Metric::missing(
                        &key,
                        label,
                        "storage",
                        "B/s",
                        scope,
                        if self.running {
                            u.activity
                                .reason
                                .unwrap_or("Disk I/O counters are unavailable from this runtime.")
                        } else {
                            "Workload is stopped."
                        },
                    ),
                });
            }
            if u.activity.expected > 0 && (aggregate || self.kind == "kubernetes") {
                for (field, label, count) in [
                    ("represented", "Measured containers", u.activity.represented),
                    ("expected", "Running containers", u.activity.expected),
                ] {
                    metrics.push(Metric::new(
                        format!("{prefix}.storage.coverage.{field}"),
                        label,
                        "storage",
                        "count",
                        f64::from(count),
                        scope,
                    ));
                }
            }
        }
        if kind == "docker" {
            metrics.extend(network_readings(
                &prefix,
                scope,
                self.running,
                &u.network,
                aggregate,
            ));
        }
        if aggregate {
            for (resource, label, unit, value) in [
                ("cpu", "CPU in use", "cores", u.cpu),
                ("memory", "Memory in use", "B", u.memory),
            ] {
                if let Some(value) = value {
                    metrics.push(Metric::new(
                        format!("{prefix}.{resource}.used"),
                        label,
                        resource,
                        unit,
                        value,
                        scope,
                    ));
                }
            }
            return metrics;
        }
        for (suffix, label, group, unit, value) in [
            ("cpu.used", "CPU in use", "cpu", "cores", u.cpu),
            ("cpu.limit", "CPU allocation", "cpu", "cores", u.cpu_limit),
            (
                "cpu.allocated",
                "CPU utilization",
                "cpu",
                "%",
                percent(u.cpu, u.cpu_limit),
            ),
            (
                "cpu.host",
                "CPU share of host",
                "cpu",
                "%",
                percent(u.cpu, Some(host_cpu)),
            ),
            ("memory.used", "Memory in use", "memory", "B", u.memory),
            (
                "memory.limit",
                "Memory allocation",
                "memory",
                "B",
                u.memory_limit,
            ),
            (
                "memory.allocated",
                "Memory utilization",
                "memory",
                "%",
                percent(u.memory, u.memory_limit),
            ),
            (
                "memory.host",
                "Memory share of host",
                "memory",
                "%",
                percent(u.memory, Some(host_memory)),
            ),
        ] {
            let key = format!("{prefix}.{suffix}");
            metrics.push(match value.filter(|v| v.is_finite() && *v >= 0.) {
                Some(v) => Metric::new(key, label, group, unit, v, "Workload"),
                None => Metric::missing(
                    &key,
                    label,
                    group,
                    unit,
                    "Workload",
                    "Usage or capacity is unavailable from this runtime.",
                ),
            });
        }
        metrics
    }
}

/// The received and sent byte rates of a Docker workload, with the coverage of an aggregate.
fn network_readings(
    prefix: &str,
    scope: &'static str,
    running: bool,
    network: &Activity,
    aggregate: bool,
) -> Vec<Metric> {
    let mut metrics = Vec::with_capacity(4);
    for (index, (direction, label)) in [("rx", "Network received"), ("tx", "Network sent")]
        .into_iter()
        .enumerate()
    {
        let key = format!("{prefix}.network.{direction}");
        metrics.push(match network.rates.filter(|_| running) {
            Some(rates) => Metric::new(key, label, "network", "B/s", rates[index], scope),
            None => Metric::missing(
                &key,
                label,
                "network",
                "B/s",
                scope,
                if running {
                    network.reason.unwrap_or(network.signal.unavailable())
                } else {
                    "Workload is stopped."
                },
            ),
        });
    }
    if aggregate && network.expected > 0 {
        for (field, label, count) in [
            ("represented", "Measured containers", network.represented),
            ("expected", "Running containers", network.expected),
        ] {
            metrics.push(Metric::new(
                format!("{prefix}.network.coverage.{field}"),
                label,
                "network",
                "count",
                f64::from(count),
                scope,
            ));
        }
    }
    metrics
}

fn summed_usage<'a>(usages: impl IntoIterator<Item = &'a Usage>) -> Usage {
    let mut cpu = Some(0.);
    let mut memory = Some(0.);
    let mut storage = Activity::default();
    let mut network = Activity::empty(Signal::Network);
    for usage in usages {
        storage.add(&usage.activity);
        network.add(&usage.network);
        cpu = cpu.zip(usage.cpu).map(|(sum, value)| sum + value);
        memory = memory.zip(usage.memory).map(|(sum, value)| sum + value);
    }
    Usage {
        cpu,
        memory,
        activity: storage,
        network,
        ..Usage::default()
    }
}

fn aggregate<'a>(
    kind: &'static str,
    id: String,
    name: String,
    running: bool,
    members: impl IntoIterator<Item = &'a Workload>,
) -> Workload {
    let mut members = members.into_iter().peekable();
    let mut used = members.peek().map(|_| 0_u64);
    let mut usage = summed_usage(members.filter_map(|item| {
        used = used
            .zip(item.usage.storage.used)
            .and_then(|(total, bytes)| total.checked_add(bytes));
        item.running.then_some(&item.usage)
    }));
    usage.storage.used = used;
    Workload {
        kind,
        id,
        name,
        running,
        usage,
        compose_project: None,
        compose_service: None,
    }
}

fn apply_engine_state(
    rows: &mut Vec<Workload>,
    kind: &'static str,
    id: fn() -> String,
    name: &str,
    running: Option<bool>,
) {
    let Some(running) = running else { return };
    if let Some(engine) = rows.iter_mut().find(|row| row.kind == kind) {
        engine.running = running;
        engine.usage.control = true;
    } else {
        let mut engine = aggregate(kind, id(), name.into(), running, []);
        engine.usage.control = true;
        rows.push(engine);
    }
}

pub(crate) fn docker_runtime_id() -> String {
    vm_id("docker", "runtime")
}

pub(crate) fn kube_cluster_id() -> String {
    vm_id("kubernetes", "cluster")
}

fn docker_aggregates(
    mut rows: Vec<Workload>,
    omitted: &[Workload],
    capacity: storage::Reading,
) -> Vec<Workload> {
    let mut projects: HashMap<&str, Vec<&Workload>> = HashMap::new();
    let mut services: HashMap<(&str, &str), Vec<&Workload>> = HashMap::new();
    for row in &rows {
        if let Some(project) = row.compose_project.as_deref() {
            projects.entry(project).or_default().push(row);
        }
        if let (Some(project), Some(service)) = (&row.compose_project, &row.compose_service) {
            services.entry((project, service)).or_default().push(row);
        }
    }
    let mut summaries = Vec::with_capacity(projects.len() + services.len() + 1);
    let mut runtime = aggregate(
        "docker-runtime",
        docker_runtime_id(),
        "Docker".into(),
        true,
        &rows,
    );
    runtime.usage.storage = capacity;
    summaries.push(runtime);
    for (project, members) in projects {
        let mut summary = aggregate(
            "docker-project",
            vm_id("compose-project", project),
            project.into(),
            members.iter().any(|member| member.running),
            members,
        );
        summary.compose_project = Some(project.into());
        summaries.push(summary);
    }
    for ((project, service), members) in services {
        let label = format!("{project} / {service}");
        let mut summary = aggregate(
            "docker-service",
            vm_id("compose", &label),
            label,
            members.iter().any(|member| member.running),
            members,
        );
        summary.compose_project = Some(project.into());
        summary.compose_service = Some(service.into());
        summaries.push(summary);
    }
    for summary in &mut summaries {
        let matching = omitted.iter().filter(|item| {
            summary
                .compose_project
                .as_ref()
                .is_none_or(|project| item.compose_project.as_ref() == Some(project))
                && summary
                    .compose_service
                    .as_ref()
                    .is_none_or(|service| item.compose_service.as_ref() == Some(service))
        });
        for item in matching {
            if item.running {
                summary.usage.activity.expected += 1;
                summary.usage.network.expected += 1;
            }
            if summary.kind != "docker-runtime" {
                summary.usage.storage.used = summary
                    .usage
                    .storage
                    .used
                    .zip(item.usage.storage.used)
                    .and_then(|(total, bytes)| total.checked_add(bytes));
            }
        }
    }
    rows.extend(summaries);
    rows
}

/// Workload discovery as a medium tier provider.
///
/// Every collection lists Docker, Kubernetes, Multipass and libvirt workloads. The CLIs run on the
/// provider thread, so a hung engine only delays this section.
pub struct Discovery {
    cpu: f64,
    memory: f64,
    docker_cli: Option<String>,
    kube_cli: Option<String>,
    multipass: Option<String>,
    libvirt: Option<String>,
    vm_cpu: HashMap<String, (Instant, u64)>,
    docker_storage: storage::Cache<storage::Docker>,
    kube_storage: storage::Cache<storage::Kubernetes>,
    disk: Baselines,
    network: Baselines,
    kube_disk_io: bool,
    kube_disk: Baselines,
}

impl Discovery {
    /// Creates a discovery for a host with `cpu` logical cores and `memory` bytes of RAM.
    pub fn new(cpu: f64, memory: f64) -> Self {
        Self {
            cpu,
            memory,
            docker_cli: tool("docker"),
            kube_cli: tool("kubectl"),
            multipass: tool("multipass"),
            libvirt: tool("virsh"),
            vm_cpu: HashMap::new(),
            docker_storage: storage::Cache::default(),
            kube_storage: storage::Cache::default(),
            disk: Baselines::default(),
            network: Baselines::default(),
            kube_disk_io: std::env::var("NODESTATS_KUBE_DISK_IO").is_ok_and(|value| value == "1"),
            kube_disk: Baselines::default(),
        }
    }

    fn has_workload_tooling(&self) -> bool {
        [
            &self.docker_cli,
            &self.kube_cli,
            &self.multipass,
            &self.libvirt,
        ]
        .into_iter()
        .any(Option::is_some)
    }

    fn engine_rows(&mut self, max_gap: Duration) -> Vec<Workload> {
        let docker_state = Engine::configured("docker").and_then(Engine::running);
        let kube_state = Engine::configured("kubernetes").and_then(Engine::running);
        let mut docker_rows = self
            .docker_cli
            .as_deref()
            .filter(|_| docker_state != Some(false))
            .map(|cli| {
                docker(
                    cli,
                    &mut self.disk,
                    &mut self.network,
                    max_gap,
                    &mut self.docker_storage,
                )
            })
            .unwrap_or_default();
        let mut kube_rows = self
            .kube_cli
            .as_deref()
            .filter(|_| kube_state != Some(false))
            .map(|cli| {
                kubernetes(
                    cli,
                    self.kube_disk_io,
                    &mut self.kube_disk,
                    max_gap,
                    &mut self.kube_storage,
                )
            })
            .unwrap_or_default();
        apply_engine_state(
            &mut docker_rows,
            "docker-runtime",
            docker_runtime_id,
            "Docker",
            docker_state,
        );
        apply_engine_state(
            &mut kube_rows,
            "kube-cluster",
            kube_cluster_id,
            "Kubernetes",
            kube_state,
        );
        docker_rows.into_iter().chain(kube_rows).collect()
    }
}

impl Provider for Discovery {
    type Output = Vec<Metric>;

    fn collect(&mut self, context: &Context) -> Vec<Metric> {
        let max_gap = context.interval * 3 + Duration::from_secs(10);
        self.disk.retain(Instant::now(), max_gap);
        self.network.retain(Instant::now(), max_gap);
        self.kube_disk.retain(Instant::now(), max_gap);
        let engines = self.engine_rows(max_gap);
        let machines = self
            .multipass
            .as_deref()
            .into_iter()
            .flat_map(virtual_machines);
        let domains = self
            .libvirt
            .as_deref()
            .into_iter()
            .flat_map(|cli| libvirt_machines(cli, &mut self.vm_cpu))
            .collect::<Vec<_>>();
        let (cpu, memory) = (self.cpu, self.memory);
        engines
            .into_iter()
            .chain(machines)
            .chain(domains)
            .flat_map(|workload| workload.readings(cpu, memory))
            .collect()
    }

    fn availability(&self) -> Availability {
        if self.has_workload_tooling() {
            Availability::Available
        } else {
            Availability::Unsupported
        }
    }
}

pub(crate) fn tool(name: &str) -> Option<String> {
    let executable = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };
    let paths = [
        Path::new("/opt/homebrew/bin").join(&executable),
        Path::new("/usr/local/bin").join(&executable),
        Path::new("/usr/bin").join(&executable),
        Path::new("/snap/bin").join(&executable),
        Path::new("/Applications/Docker.app/Contents/Resources/bin").join(&executable),
        Path::new("/Library/Application Support/com.canonical.multipass/bin").join(&executable),
    ];
    paths
        .into_iter()
        .find(|p| p.is_file())
        .and_then(|p| p.into_os_string().into_string().ok())
        .or_else(|| {
            if !cfg!(windows) {
                return None;
            }
            let root = std::env::var_os("ProgramFiles")?;
            let base = Path::new(&root);
            [
                base.join("Docker/Docker/resources/bin").join(&executable),
                base.join("Multipass/bin").join(&executable),
            ]
            .into_iter()
            .find(|p| p.is_absolute() && p.is_file())
            .and_then(|p| p.into_os_string().into_string().ok())
        })
}
pub(crate) fn output(program: &str, args: &[&str]) -> Option<String> {
    String::from_utf8(probe(program, args)?).ok()
}
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_hexdigit())
}
fn local_docker_endpoint(value: &str) -> bool {
    value.starts_with("unix:///") || value.starts_with("npipe:////./pipe/")
}
pub(crate) fn docker_endpoint(cli: &str) -> Option<String> {
    let endpoint = if std::env::var_os("DOCKER_CONTEXT").is_none() {
        std::env::var("DOCKER_HOST").ok()
    } else {
        None
    };
    let endpoint = endpoint.or_else(|| {
        output(
            cli,
            &[
                "context",
                "inspect",
                "--format",
                "{{.Endpoints.docker.Host}}",
            ],
        )
    });
    endpoint
        .map(|value| value.trim().to_owned())
        .filter(|value| local_docker_endpoint(value))
}

pub(crate) fn docker_is_local(cli: &str) -> bool {
    docker_endpoint(cli).is_some()
}
fn compose_label(encoded: &str) -> Option<String> {
    serde_json::from_str::<String>(encoded)
        .ok()
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 160
                && value
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || b"_.-".contains(&ch))
        })
}

fn docker(
    cli: &str,
    disk: &mut Baselines,
    network: &mut Baselines,
    max_gap: Duration,
    cache: &mut storage::Cache<storage::Docker>,
) -> Vec<Workload> {
    let Some(endpoint) = docker_endpoint(cli) else {
        return vec![];
    };
    let Some(list) = output(
        cli,
        &[
            "ps",
            "--all",
            "--format",
            "{{.ID}}\t{{.Names}}\t{{.State}}\t{{json (.Label \"com.docker.compose.project\")}}\t{{json (.Label \"com.docker.compose.service\")}}",
        ],
    ) else {
        return vec![];
    };
    let mut rows = list
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\t');
            let id = fields.next()?;
            let name = fields.next()?;
            let running = fields.next()? == "running";
            let compose_project = fields.next().and_then(compose_label);
            let compose_service = fields.next().and_then(compose_label);
            valid_id(id).then(|| Workload {
                kind: "docker",
                id: id.into(),
                name: name.into(),
                running,
                compose_project,
                compose_service,
                usage: Usage::default(),
            })
        })
        .collect::<Vec<_>>();
    let capacity = cache.read(endpoint.clone(), || storage::Docker::read(cli, &rows));
    for row in &mut rows {
        row.usage.storage.used = capacity.containers.get(&row.id).copied();
    }
    let omitted = rows.split_off(rows.len().min(100));
    let ids = rows
        .iter()
        .filter(|w| w.running)
        .map(|w| w.id.as_str())
        .collect::<Vec<_>>();
    if ids.is_empty() {
        return docker_aggregates(rows, &omitted, capacity.runtime);
    }
    let socket = endpoint.strip_prefix("unix://");
    let mut stats = vec![
        "stats",
        "--no-stream",
        "--format",
        "{{.ID}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.BlockIO}}",
    ];
    stats.extend(&ids);
    let mut inspect = vec![
        "inspect",
        "--type",
        "container",
        "--format",
        "{{.Id}}\t{{.HostConfig.NanoCpus}}\t{{.HostConfig.CpuQuota}}\t{{.HostConfig.CpuPeriod}}\t{{.HostConfig.CpusetCpus}}\t{{.State.StartedAt}}",
    ];
    inspect.extend(&ids);
    let stats = output(cli, &stats).unwrap_or_default();
    let limits = output(cli, &inspect).unwrap_or_default();
    let info = output(cli, &["info", "--format", "{{.NCPU}}\t{{.OSType}}"]);
    let (cpu_count, os) = info
        .as_deref()
        .and_then(|value| value.trim().split_once('\t'))
        .unwrap_or_default();
    let runtime_cpus = cpu_count.parse::<f64>().ok().filter(|value| *value > 0.);
    let mut raw = socket
        .map(|socket| activity::docker_raw(socket, &ids))
        .unwrap_or_default();
    let now = Instant::now();
    let mut stats = stats
        .lines()
        .filter_map(|line| line.split_once('\t'))
        .collect::<HashMap<_, _>>();
    for row in &mut rows {
        let mut formatted_disk = None;
        if let Some((cpu, rest)) = stats
            .remove(row.id.as_str())
            .and_then(|line| line.split_once('\t'))
        {
            row.usage.cpu = cpu
                .trim_end_matches('%')
                .parse::<f64>()
                .ok()
                .map(|p| p / 100.);
            if let Some((memory, block_io)) = rest.split_once('\t') {
                if let Some((used, limit)) = memory.split_once('/') {
                    row.usage.memory = bytes(used);
                    row.usage.memory_limit = bytes(limit);
                }
                formatted_disk = block_io.split_once('/').and_then(|(read, write)| {
                    let counters = [bytes(read)? as u64, bytes(write)? as u64];
                    // CLI zero without Engine counters can mean no Linux accounting.
                    (counters != [0, 0] || os == "windows").then_some(counters)
                });
            }
        }
        if let Some((container_id, fields)) = limits.lines().find_map(|line| {
            let (id, fields) = line.split_once('\t')?;
            id.starts_with(&row.id).then_some((id, fields))
        }) {
            let mut fields = fields.split('\t');
            let nano = fields
                .next()
                .and_then(|v| v.parse::<f64>().ok())
                .unwrap_or_default();
            let quota = fields
                .next()
                .and_then(|v| v.parse::<f64>().ok())
                .unwrap_or_default();
            let period = fields
                .next()
                .and_then(|v| v.parse::<f64>().ok())
                .filter(|v| *v > 0.)
                .unwrap_or(100_000.);
            let set = fields.next().and_then(cpu_set_count).map(f64::from);
            if let Some(generation) = fields.next().filter(|generation| !generation.is_empty()) {
                let identity = format!("{endpoint}/{container_id}/{generation}");
                match raw.network.remove(container_id) {
                    Some(counters) => {
                        row.usage.network = Activity::from_signal_rates(
                            Signal::Network,
                            network.update(&identity, counters, now, max_gap),
                        );
                    }
                    None => network.forget(&identity),
                }
                let counters = raw.disk.remove(container_id).or_else(|| {
                    // Named-pipe endpoints (Docker Desktop or native Windows) expose CLI byte counts.
                    socket.is_none().then_some(())?;
                    Some([("Docker CLI".into(), formatted_disk?)].into())
                });
                if let Some(counters) = counters {
                    row.usage.activity =
                        Activity::from_rates(disk.update(&identity, counters, now, max_gap));
                } else {
                    disk.forget(&identity);
                }
            }
            row.usage.cpu_limit = [Some(nano / 1e9), Some(quota / period), set, runtime_cpus]
                .into_iter()
                .flatten()
                .filter(|value| *value > 0.)
                .reduce(f64::min);
        }
    }
    docker_aggregates(rows, &omitted, capacity.runtime)
}
fn cpu_set_count(set: &str) -> Option<u32> {
    set.split(',').try_fold(0u32, |sum, part| {
        let count = if let Some((a, b)) = part.split_once('-') {
            b.parse::<u32>()
                .ok()?
                .checked_sub(a.parse().ok()?)?
                .checked_add(1)?
        } else {
            part.parse::<u32>().ok()?;
            1
        };
        sum.checked_add(count)
    })
}
fn bytes(raw: &str) -> Option<f64> {
    let text = raw.trim();
    let split = text
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(text.len());
    let val = text[..split].parse::<f64>().ok()?;
    let factor = match text[split..].trim() {
        "" | "B" => 1.,
        "Ki" | "KiB" => 1024.,
        "Mi" | "MiB" => 1048576.,
        "Gi" | "GiB" => 1073741824.,
        "Ti" | "TiB" => 1099511627776.,
        "k" | "kB" | "KB" => 1e3,
        "M" | "MB" => 1e6,
        "G" | "GB" => 1e9,
        "T" | "TB" => 1e12,
        _ => return None,
    };
    Some(val * factor)
}
fn cores(raw: &str) -> Option<f64> {
    for (suffix, divisor) in [('m', 1e3), ('u', 1e6), ('n', 1e9)] {
        if let Some(val) = raw.strip_suffix(suffix) {
            return Some(val.parse::<f64>().ok()? / divisor);
        }
    }
    raw.parse().ok()
}

pub(crate) fn local_kube_target(cli: &str) -> Option<(String, String)> {
    let server = output(
        cli,
        &[
            "config",
            "view",
            "--minify",
            "-o",
            "jsonpath={.clusters[0].cluster.server}",
        ],
    )?;
    let local = url::Url::parse(server.trim()).ok().is_some_and(|url| {
        matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
            && url.username().is_empty()
            && url.password().is_none()
    });
    if !local {
        return None;
    }
    let server = server.trim();
    let request = "--request-timeout=3s";
    let nodes = output(
        cli,
        &["--server", server, request, "get", "nodes", "-o", "name"],
    )?;
    let mut nodes = nodes.lines();
    let node = nodes.next()?.strip_prefix("node/")?;
    if nodes.next().is_some()
        || node.is_empty()
        || !node
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.'))
    {
        return None;
    }
    Some((server.into(), node.into()))
}

pub(crate) fn local_kube_server(cli: &str) -> Option<String> {
    local_kube_target(cli).map(|(server, _)| server)
}
pub(crate) const KUBE_DEPLOYMENT_INVENTORY: &str = r#"jsonpath={range .items[*]}{.metadata.uid}{"\t"}{.metadata.namespace}{"\t"}{.metadata.name}{"\t"}{.spec.replicas}{"\n"}{end}"#;
pub(crate) const KUBE_POD_IDS: &str = r#"jsonpath={range .items[*]}{.metadata.uid}{"\t"}{.metadata.namespace}{"\t"}{.metadata.name}{"\n"}{end}"#;
fn kubernetes(
    cli: &str,
    disk_enabled: bool,
    baselines: &mut Baselines,
    max_gap: Duration,
    cache: &mut storage::Cache<storage::Kubernetes>,
) -> Vec<Workload> {
    let Some((server, node)) = local_kube_target(cli) else {
        return vec![];
    };
    let root = ["--server", &server, "--request-timeout=3s"];
    let inventory = |resource| {
        let mut args = root.to_vec();
        args.extend(["get", resource, "-A", "-o", "json"]);
        output(cli, &args).and_then(|json| serde_json::from_str::<Value>(&json).ok())
    };
    let Some(pods) = inventory("pods") else {
        return vec![];
    };
    let Some(pods) = pods["items"].as_array() else {
        return vec![];
    };
    let objects = inventory("services,deployments,replicasets").unwrap_or_default();
    let objects = objects["items"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut args = root.to_vec();
    args.extend(["top", "pod", "-A", "--containers", "--no-headers"]);
    let top = output(cli, &args).unwrap_or_default();
    let capacity = cache.read(format!("{server}/{node}"), || {
        storage::Kubernetes::read(cli, &root, &node)
    });
    let mut counters = disk_enabled
        .then(|| {
            let path = format!("/api/v1/nodes/{node}/proxy/metrics/cadvisor");
            let mut args = root.to_vec();
            args.extend(["get", "--raw", &path]);
            output(cli, &args).map(|text| KubernetesCounters::parse(&text))
        })
        .flatten();
    let now = Instant::now();
    kubernetes_workloads(
        pods,
        objects,
        &top,
        capacity,
        |uid, namespace, pod, container, runtime_id| {
            let Some(runtime_id) = runtime_id else {
                return Activity::default();
            };
            let identity = format!("{server}/{node}/{uid}/{container}/{runtime_id}");
            let Some(counters) = counters
                .as_mut()
                .and_then(|rows| rows.take(namespace, pod, container, runtime_id))
            else {
                baselines.forget(&identity);
                return Activity {
                    reason: Some(if disk_enabled {
                        "Container disk I/O counters are unavailable from kubelet."
                    } else {
                        "Kubelet disk I/O collection is disabled on this agent."
                    }),
                    ..Activity::default()
                };
            };
            Activity::from_rates(baselines.update(&identity, counters, now, max_gap))
        },
    )
}

pub(crate) fn restartable_pod(pod: &Value) -> bool {
    pod["metadata"]["deletionTimestamp"].is_null()
        && pod["metadata"]["annotations"]["kubernetes.io/config.mirror"].is_null()
        && pod["metadata"]["ownerReferences"]
            .as_array()
            .is_some_and(|owners| {
                owners.iter().any(|owner| {
                    owner["controller"] == true
                        && owner["apiVersion"] == "apps/v1"
                        && matches!(
                            owner["kind"].as_str(),
                            Some("ReplicaSet" | "StatefulSet" | "DaemonSet")
                        )
                })
            })
}

fn kube_owner(object: &Value) -> Option<&str> {
    object["metadata"]["ownerReferences"]
        .as_array()?
        .iter()
        .find(|owner| owner["controller"].as_bool() == Some(true))?["uid"]
        .as_str()
}

fn kube_metadata(object: &Value) -> Option<(&str, &str, &str)> {
    let metadata = &object["metadata"];
    Some((
        metadata["uid"].as_str()?,
        metadata["namespace"].as_str()?,
        metadata["name"].as_str()?,
    ))
}

fn kubernetes_workloads(
    pods: &[Value],
    objects: &[Value],
    top: &str,
    disk: &storage::Kubernetes,
    mut disk_activity: impl FnMut(&str, &str, &str, &str, Option<&str>) -> Activity,
) -> Vec<Workload> {
    let usage = top
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_ascii_whitespace();
            let key = (fields.next()?, fields.next()?, fields.next()?);
            Some((key, (cores(fields.next()?), bytes(fields.next()?))))
        })
        .collect::<HashMap<_, _>>();
    let mut rows = Vec::new();
    let mut pod_rows = Vec::new();
    for pod in pods.iter().take(80) {
        let Some((uid, namespace, pod_name)) = kube_metadata(pod) else {
            continue;
        };
        let id = uid.replace('-', "");
        if !valid_id(&id) {
            continue;
        }
        let Some(specs) = pod["spec"]["containers"].as_array() else {
            continue;
        };
        let pod_disk = disk.pods.get(uid);
        let running = pod["status"]["phase"].as_str() == Some("Running");
        let statuses = pod["status"]["containerStatuses"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let sidecars = pod["spec"]["initContainers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|container| container["restartPolicy"] == "Always");
        let init_statuses = pod["status"]["initContainerStatuses"]
            .as_array()
            .into_iter()
            .flatten();
        let mut containers = specs
            .iter()
            .chain(sidecars)
            .filter_map(|spec| {
                let name = spec["name"].as_str()?;
                let (cpu, memory) = usage
                    .get(&(namespace, pod_name, name))
                    .copied()
                    .unwrap_or_default();
                let limits = &spec["resources"]["limits"];
                let status = statuses
                    .iter()
                    .chain(init_statuses.clone())
                    .find(|status| status["name"].as_str() == Some(name));
                let running =
                    running && status.is_none_or(|status| status["state"]["running"].is_object());
                let runtime_id = status
                    .and_then(|status| status["containerID"].as_str())
                    .and_then(|id| id.split_once("://").map(|(_, id)| id));
                let storage = if running {
                    disk_activity(uid, namespace, pod_name, name, runtime_id)
                } else {
                    Activity::default()
                };
                Some(Workload {
                    kind: "kube-container",
                    id: vm_id(uid, name),
                    name: format!("{namespace}/{pod_name}/{name}"),
                    running,
                    compose_project: None,
                    compose_service: None,
                    usage: Usage {
                        cpu,
                        memory,
                        cpu_limit: limits["cpu"].as_str().and_then(cores),
                        memory_limit: limits["memory"].as_str().and_then(bytes),
                        storage: storage::Reading {
                            used: pod_disk.and_then(|pod| pod.containers.get(name).copied()),
                            capacity: None,
                        },
                        activity: storage,
                        ..Usage::default()
                    },
                })
            })
            .collect::<Vec<_>>();
        let mut pod_usage = summed_usage(
            containers
                .iter()
                .filter(|container| container.running)
                .map(|c| &c.usage),
        );
        if !containers.iter().any(|container| container.running) {
            pod_usage = Usage::default();
        }
        pod_usage.cpu_limit = containers
            .iter()
            .try_fold(0., |sum, c| Some(sum + c.usage.cpu_limit?));
        pod_usage.memory_limit = containers
            .iter()
            .try_fold(0., |sum, c| Some(sum + c.usage.memory_limit?));
        pod_usage.storage.used = pod_disk.and_then(|pod| pod.used);
        pod_usage.control = restartable_pod(pod);
        pod_rows.push((
            pod,
            namespace,
            Workload {
                kind: "kubernetes",
                id,
                name: format!("{namespace}/{pod_name}"),
                running,
                compose_project: None,
                compose_service: None,
                usage: pod_usage,
            },
        ));
        let remaining = 80usize.saturating_sub(rows.len());
        containers.truncate(remaining);
        rows.append(&mut containers);
    }

    let mut cluster = aggregate(
        "kube-cluster",
        kube_cluster_id(),
        "Kubernetes".into(),
        true,
        pod_rows.iter().map(|(_, _, row)| row),
    );
    cluster.usage.storage = disk.cluster;
    rows.push(cluster);
    let mut namespaces: HashMap<&str, Vec<&Workload>> = HashMap::new();
    for (_, namespace, row) in &pod_rows {
        namespaces.entry(namespace).or_default().push(row);
    }
    let owners = objects
        .iter()
        .filter_map(|object| {
            (object["kind"].as_str() == Some("ReplicaSet")).then_some(())?;
            Some((object["metadata"]["uid"].as_str()?, kube_owner(object)?))
        })
        .collect::<HashMap<_, _>>();
    let mut resource_count = 0;
    for object in objects {
        let Some((uid, namespace, name)) = kube_metadata(object) else {
            continue;
        };
        let id = uid.replace('-', "");
        if !valid_id(&id) {
            continue;
        }
        let (kind, running) = match object["kind"].as_str() {
            Some("Deployment") => (
                "deployment",
                object["spec"]["replicas"].as_u64().unwrap_or(1) > 0,
            ),
            Some("Service") => ("kube-service", true),
            _ => continue,
        };
        if resource_count == 80 {
            break;
        }
        resource_count += 1;
        namespaces.entry(namespace).or_default();
        let selector = object["spec"]["selector"]
            .as_object()
            .filter(|selector| !selector.is_empty());
        let members = pod_rows
            .iter()
            .filter_map(|(pod, pod_namespace, row)| {
                if namespace != *pod_namespace {
                    return None;
                }
                let matches = if kind == "deployment" {
                    kube_owner(pod).and_then(|owner| owners.get(owner).copied()) == Some(uid)
                } else {
                    selector.is_some_and(|selector| {
                        selector
                            .iter()
                            .all(|(key, value)| pod["metadata"]["labels"].get(key) == Some(value))
                    })
                };
                matches.then_some(row)
            })
            .collect::<Vec<_>>();
        let label = if kind == "deployment" {
            format!("{namespace}/{name} (Deployment)")
        } else {
            format!("{namespace}/{name}")
        };
        let mut summary = aggregate(kind, id, label, running, members.iter().copied());
        // A service without a pod selector may route to external endpoints.
        // A deployment without observed members may have no accessible ReplicaSet inventory.
        if (kind == "kube-service" && selector.is_none())
            || (kind == "deployment" && running && members.is_empty())
        {
            summary.usage = Usage::default();
        }
        rows.push(summary);
    }
    rows.extend(namespaces.into_iter().map(|(name, members)| {
        aggregate(
            "kube-namespace",
            vm_id("namespace", name),
            name.into(),
            true,
            members,
        )
    }));
    rows.extend(pod_rows.into_iter().map(|(_, _, row)| row));
    rows
}

fn vm_id(provider: &str, name: &str) -> String {
    let hash = provider
        .bytes()
        .chain([0])
        .chain(name.bytes())
        .fold(0xcbf29ce484222325u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
        });
    format!("{hash:016x}")
}

fn libvirt_machines(cli: &str, previous: &mut HashMap<String, (Instant, u64)>) -> Vec<Workload> {
    let mut seen = HashMap::new();
    let mut rows = Vec::new();
    for uri in ["qemu:///system", "qemu:///session"] {
        let Some(stats) = output(
            cli,
            &[
                "--readonly",
                "--connect",
                uri,
                "domstats",
                "--raw",
                "--state",
                "--cpu-total",
                "--balloon",
                "--vcpu",
            ],
        ) else {
            continue;
        };
        let now = Instant::now();
        for record in stats.split("Domain: ").skip(1).take(20) {
            let mut lines = record.lines();
            let Some(name) = lines
                .next()
                .and_then(|name| name.trim().strip_prefix('\'')?.strip_suffix('\''))
            else {
                continue;
            };
            let values = lines
                .filter_map(|line| line.trim().split_once('='))
                .collect::<HashMap<_, _>>();
            let key = vm_id(uri, name);
            let running = matches!(values.get("state.state"), Some(&"1" | &"2"));
            let counter = values
                .get("cpu.time")
                .and_then(|value| value.parse::<u64>().ok());
            if let Some(counter) = counter {
                seen.insert(key.clone(), (now, counter));
            }
            let cpu = previous.get(&key).and_then(|(at, old)| {
                let elapsed = now.duration_since(*at).as_secs_f64();
                if !running || !(0.5..=60.).contains(&elapsed) {
                    return None;
                }
                Some(counter?.checked_sub(*old)? as f64 / (elapsed * 1e9))
            });
            let number = |field| {
                values
                    .get(field)
                    .and_then(|value| value.parse::<f64>().ok())
            };
            let memory_limit = number("balloon.current").map(|kib| kib * 1024.);
            let memory = number("balloon.available")
                .zip(number("balloon.usable"))
                .map(|(available, usable)| (available - usable).max(0.) * 1024.);
            rows.push(Workload {
                kind: "vm",
                id: key,
                name: format!("{name} (libvirt)"),
                running,
                compose_project: None,
                compose_service: None,
                usage: Usage {
                    cpu,
                    cpu_limit: number("vcpu.current"),
                    memory,
                    memory_limit,
                    ..Usage::default()
                },
            });
        }
    }
    *previous = seen;
    rows
}

fn virtual_machines(cli: &str) -> Vec<Workload> {
    if std::env::var_os("MULTIPASS_SERVER_ADDRESS").is_some() {
        return vec![];
    }
    let Some(json) = output(cli, &["info", "--format", "json"])
        .and_then(|json| serde_json::from_str::<Value>(&json).ok())
    else {
        return vec![];
    };
    let Some(info) = json.get("info").and_then(Value::as_object) else {
        return vec![];
    };
    let numeric = |value: &Value| value.as_f64().or_else(|| value.as_str()?.parse().ok());
    info.iter()
        .take(20)
        .map(|(name, row)| Workload {
            kind: "vm",
            id: vm_id("multipass", name),
            name: format!("{name} (Multipass)"),
            running: row["state"].as_str() == Some("Running"),
            compose_project: None,
            compose_service: None,
            usage: Usage {
                cpu_limit: numeric(&row["cpu_count"]),
                memory: numeric(&row["memory"]["used"])
                    .or_else(|| numeric(&row["memory"]["usage"])),
                memory_limit: numeric(&row["memory"]["total"]),
                ..Usage::default()
            },
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn discovery_with(docker: Option<&str>, libvirt: Option<&str>) -> Discovery {
        let mut discovery = Discovery::new(1., 1.);
        discovery.docker_cli = docker.map(str::to_string);
        discovery.kube_cli = None;
        discovery.multipass = None;
        discovery.libvirt = libvirt.map(str::to_string);
        discovery
    }

    #[test]
    fn a_host_without_any_workload_tooling_is_unsupported() {
        assert_eq!(
            discovery_with(None, None).availability(),
            Availability::Unsupported
        );
    }

    #[test]
    fn a_host_with_one_workload_tool_stays_available() {
        for discovery in [
            discovery_with(Some("/usr/bin/docker"), None),
            discovery_with(None, Some("/usr/bin/virsh")),
        ] {
            assert_eq!(discovery.availability(), Availability::Available);
        }
    }

    #[test]
    fn stopped_engine_remains_in_inventory_with_controls() {
        let mut rows = Vec::new();
        apply_engine_state(
            &mut rows,
            "docker-runtime",
            docker_runtime_id,
            "Docker",
            Some(false),
        );
        let metrics = rows.pop().unwrap().readings(1., 1.);
        assert_eq!(metrics[0].value, Some(0.));
        assert_eq!(
            metrics[1].key,
            format!("workload.docker.{}.control", docker_runtime_id())
        );
    }

    #[test]
    fn pod_restart_requires_a_controller_that_recreates_the_pod() {
        let mut pod = serde_json::json!({"metadata":{"ownerReferences":[
            {"controller":true,"apiVersion":"apps/v1","kind":"ReplicaSet"}
        ]}});
        assert!(restartable_pod(&pod));
        pod["metadata"]["ownerReferences"][0]["kind"] = serde_json::json!("Job");
        assert!(!restartable_pod(&pod));
        pod["metadata"]["ownerReferences"][0]["kind"] = serde_json::json!("StatefulSet");
        pod["metadata"]["deletionTimestamp"] = serde_json::json!("already deleting");
        assert!(!restartable_pod(&pod));
    }

    #[test]
    fn kube_services_use_all_matching_labels_within_their_namespace() {
        let pod = |uid, namespace, name, labels| {
            serde_json::json!({
                "metadata": {"uid": uid, "namespace": namespace, "name": name, "labels": labels},
                "spec": {"containers": [{"name": "app"}]},
                "status": {"phase": "Running"}
            })
        };
        let pods = [
            pod(
                "ab01",
                "apps",
                "first",
                serde_json::json!({"app":"api","tier":"stable"}),
            ),
            pod(
                "ab02",
                "apps",
                "second",
                serde_json::json!({"app":"api","tier":"canary"}),
            ),
            pod(
                "ab03",
                "elsewhere",
                "third",
                serde_json::json!({"app":"api","tier":"stable"}),
            ),
        ];
        let service = serde_json::json!({
            "kind":"Service", "metadata":{"uid":"ab04","namespace":"apps","name":"api"},
            "spec":{"selector":{"app":"api","tier":"stable"}}
        });
        let external = serde_json::json!({
            "kind":"Service", "metadata":{"uid":"ab05","namespace":"apps","name":"external"}
        });
        let disk = storage::Kubernetes {
            pods: [("ab01", 100, 25), ("ab02", 200, 50), ("ab03", 400, 100)]
                .into_iter()
                .map(|(uid, used, container)| {
                    (
                        uid.into(),
                        storage::Pod {
                            used: Some(used),
                            containers: [("app".into(), container)].into(),
                        },
                    )
                })
                .collect(),
            ..Default::default()
        };
        let rows = kubernetes_workloads(
            &pods,
            &[service, external],
            "apps first app 100m 4Mi\napps second app 200m 8Mi\nelsewhere third app 300m 16Mi",
            &disk,
            |_, _, _, _, _| Activity::default(),
        );
        let get = |name| rows.iter().find(|row| row.name == name).unwrap();
        assert_eq!(get("apps/api").usage.memory, Some(4. * 1024. * 1024.));
        assert_eq!(get("apps/first/app").usage.cpu, Some(0.1));
        assert_eq!(get("Kubernetes").usage.memory, Some(28. * 1024. * 1024.));
        assert_eq!(get("apps/external").usage.cpu, None);
        assert_eq!(get("apps").usage.storage.used, Some(300));
        assert_eq!(get("apps/api").usage.storage.used, Some(100));
        assert_eq!(get("apps/first").usage.storage.used, Some(100));
        assert_eq!(get("apps/first/app").usage.storage.used, Some(25));
        assert_eq!(get("apps/external").usage.storage.used, None);
    }

    #[test]
    fn docker_rollups_are_scoped_to_compose_project_and_preserve_missing_usage() {
        let container = |project: &str, service: &str, name: &str, cpu, running| Workload {
            kind: "docker",
            id: vm_id(project, name),
            name: name.into(),
            running,
            compose_project: Some(project.into()),
            compose_service: Some(service.into()),
            usage: Usage {
                cpu,
                memory: Some(10.),
                ..Usage::default()
            },
        };
        let rows = docker_aggregates(
            vec![
                container("one", "web", "custom", Some(0.25), true),
                container("one", "api", "worker", Some(0.5), true),
                container("two", "web", "other", None, true),
                container("one", "web", "stopped", Some(5.), false),
            ],
            &[],
            storage::Reading::default(),
        );
        let get = |name| rows.iter().find(|row| row.name == name).unwrap();
        assert_eq!(get("Docker").usage.cpu, None);
        assert_eq!(get("Docker").usage.memory, Some(30.));
        assert_eq!(get("one").kind, "docker-project");
        assert_eq!(get("one").compose_project.as_deref(), Some("one"));
        assert!(get("one").running);
        assert_eq!(get("one").usage.cpu, Some(0.75));
        assert_eq!(get("one").usage.memory, Some(20.));
        assert_eq!(get("two").kind, "docker-project");
        assert_eq!(get("two").usage.cpu, None);
        assert_eq!(get("two").usage.memory, Some(10.));
        assert_eq!(get("one / web").usage.cpu, Some(0.25));
        assert_eq!(get("one / api").usage.cpu, Some(0.5));
        assert_eq!(get("two / web").usage.cpu, None);

        let project_row = Workload {
            kind: "docker-project",
            id: vm_id("compose-project", "one"),
            name: "one".into(),
            running: true,
            compose_project: Some("one".into()),
            compose_service: None,
            usage: Usage {
                cpu: Some(0.75),
                cpu_limit: None,
                memory: Some(20.),
                memory_limit: None,
                ..Usage::default()
            },
        };
        let readings = project_row.readings(8., 512.);
        let by_key = readings
            .iter()
            .map(|m| (m.key.as_str(), m))
            .collect::<HashMap<_, _>>();
        let prefix = format!("workload.docker.{}", vm_id("compose-project", "one"));
        assert_eq!(
            by_key[format!("{prefix}.present").as_str()].scope,
            "Docker Compose project"
        );
        assert_eq!(
            by_key[format!("{prefix}.present").as_str()]
                .compose_project
                .as_deref(),
            Some("one")
        );
        assert_eq!(
            by_key[format!("{prefix}.cpu.used").as_str()].scope,
            "Docker Compose project"
        );
        assert_eq!(
            by_key[format!("{prefix}.cpu.used").as_str()].value,
            Some(0.75)
        );
        assert_eq!(
            by_key[format!("{prefix}.memory.used").as_str()].scope,
            "Docker Compose project"
        );
        assert_eq!(
            by_key[format!("{prefix}.memory.used").as_str()].value,
            Some(20.)
        );
    }

    #[test]
    fn compose_rollup_preserves_partial_coverage_for_missing_and_omitted_containers() {
        let container = |id: &str, activity, used, running| Workload {
            kind: "docker",
            id: id.into(),
            name: id.into(),
            running,
            compose_project: Some("example".into()),
            compose_service: Some("app".into()),
            usage: Usage {
                activity,
                storage: storage::Reading {
                    used,
                    capacity: None,
                },
                ..Usage::default()
            },
        };
        let rows = docker_aggregates(
            vec![
                container("aa", Activity::from_rates(Some([10., 20.])), Some(4), true),
                container("bb", Activity::default(), Some(0), true),
            ],
            &[
                container("cc", Activity::default(), Some(12), true),
                container("dd", Activity::default(), Some(8), false),
            ],
            storage::Reading::default(),
        );
        let service = rows
            .iter()
            .find(|row| row.kind == "docker-service")
            .unwrap();
        assert_eq!(service.usage.storage.used, Some(24));
        let project = rows
            .into_iter()
            .find(|row| row.kind == "docker-project")
            .unwrap();
        assert_eq!(project.usage.storage.used, Some(24));
        let metrics = project.readings(8., 512.);
        let get = |suffix: &str| {
            metrics
                .iter()
                .find(|metric| metric.key.ends_with(suffix))
                .and_then(|metric| metric.value)
        };
        assert_eq!(get(".storage.read"), Some(10.));
        assert_eq!(get(".storage.write"), Some(20.));
        assert_eq!(get(".storage.coverage.represented"), Some(1.));
        assert_eq!(get(".storage.coverage.expected"), Some(3.));
    }

    fn network_container(id: &str, network: Activity, running: bool) -> Workload {
        Workload {
            kind: "docker",
            id: id.into(),
            name: id.into(),
            running,
            compose_project: Some("example".into()),
            compose_service: Some("app".into()),
            usage: Usage {
                network,
                ..Usage::default()
            },
        }
    }

    fn reading<'a>(metrics: &'a [Metric], suffix: &str) -> &'a Metric {
        metrics
            .iter()
            .find(|metric| metric.key.ends_with(suffix))
            .unwrap_or_else(|| panic!("no metric ends with {suffix}"))
    }

    #[test]
    fn a_container_reports_received_and_sent_rates_and_a_stopped_one_says_why_it_has_none() {
        let running = network_container(
            "aa",
            Activity::from_signal_rates(Signal::Network, Some([1500., 250.])),
            true,
        )
        .readings(8., 512.);
        let rx = reading(&running, ".network.rx");
        assert_eq!(rx.key, "workload.docker.aa.network.rx");
        assert_eq!(
            (rx.value, rx.unit, rx.group),
            (Some(1500.), "B/s", "network")
        );
        assert_eq!(reading(&running, ".network.tx").value, Some(250.));
        assert!(
            running
                .iter()
                .all(|metric| !metric.key.contains("network.coverage"))
        );
        let stopped = network_container(
            "bb",
            Activity::from_signal_rates(Signal::Network, Some([1., 1.])),
            false,
        )
        .readings(8., 512.);
        assert_eq!(reading(&stopped, ".network.rx").value, None);
        assert_eq!(
            reading(&stopped, ".network.rx").reason.as_deref(),
            Some("Workload is stopped.")
        );
    }

    #[test]
    fn a_container_without_counters_is_missing_and_never_zero() {
        let metrics =
            network_container("cc", Activity::empty(Signal::Network), true).readings(8., 512.);
        let rx = reading(&metrics, ".network.rx");
        assert_eq!(rx.value, None);
        assert_eq!(
            rx.reason.as_deref(),
            Some("Network counters are unavailable from this runtime.")
        );
        let waiting = network_container(
            "dd",
            Activity::from_signal_rates(Signal::Network, None),
            true,
        )
        .readings(8., 512.);
        assert_eq!(
            reading(&waiting, ".network.tx").reason.as_deref(),
            Some("Waiting for consecutive network samples.")
        );
    }

    #[test]
    fn project_service_and_runtime_sum_the_rates_of_their_running_containers() {
        for kind in ["docker-runtime", "docker-project", "docker-service"] {
            let mut rows = docker_aggregates(
                vec![
                    network_container(
                        "aa",
                        Activity::from_signal_rates(Signal::Network, Some([100., 10.])),
                        true,
                    ),
                    network_container(
                        "bb",
                        Activity::from_signal_rates(Signal::Network, Some([50., 5.])),
                        true,
                    ),
                    network_container("cc", Activity::empty(Signal::Network), true),
                    network_container(
                        "dd",
                        Activity::from_signal_rates(Signal::Network, Some([9_999., 9_999.])),
                        false,
                    ),
                ],
                &[network_container(
                    "ee",
                    Activity::empty(Signal::Network),
                    true,
                )],
                storage::Reading::default(),
            );
            let position = rows.iter().position(|row| row.kind == kind).unwrap();
            let metrics = rows.swap_remove(position).readings(8., 512.);
            assert_eq!(reading(&metrics, ".network.rx").value, Some(150.), "{kind}");
            assert_eq!(reading(&metrics, ".network.tx").value, Some(15.), "{kind}");
            assert_eq!(
                reading(&metrics, ".network.coverage.represented").value,
                Some(2.),
                "{kind}"
            );
            assert_eq!(
                reading(&metrics, ".network.coverage.expected").value,
                Some(4.),
                "{kind}"
            );
        }
    }

    #[test]
    fn a_counter_reset_of_an_interface_gives_no_rate_for_that_window() {
        let start = Instant::now();
        let limit = Duration::from_secs(60);
        let mut baselines = Baselines::default();
        let counters = |rx, tx| [("eth0".to_owned(), [rx, tx])].into();
        assert_eq!(
            baselines.update("c", counters(1_000, 500), start, limit),
            None
        );
        assert_eq!(
            baselines.update(
                "c",
                counters(3_000, 900),
                start + Duration::from_secs(2),
                limit
            ),
            Some([1_000., 200.])
        );
        assert_eq!(
            baselines.update("c", counters(10, 5), start + Duration::from_secs(4), limit),
            None
        );
        assert_eq!(
            baselines.update(
                "c",
                counters(210, 105),
                start + Duration::from_secs(6),
                limit
            ),
            Some([100., 50.])
        );
    }

    #[test]
    fn only_docker_workloads_report_network_rates() {
        let mut kube = network_container("ff", Activity::empty(Signal::Network), true);
        kube.kind = "kube-container";
        assert!(
            kube.readings(8., 512.)
                .iter()
                .all(|metric| !metric.key.contains(".network."))
        );
    }

    #[test]
    fn pod_includes_restartable_sidecars_but_excludes_completed_init_containers() {
        let pod = serde_json::json!({
            "metadata": {"uid": "aabb", "namespace":"apps", "name":"api"},
            "spec": {
                "containers": [{"name": "app"}],
                "initContainers": [{"name":"setup"}, {"name":"proxy", "restartPolicy":"Always"}]
            },
            "status": {
                "phase":"Running",
                "containerStatuses":[{"name":"app", "state":{"running":{}}, "containerID":"containerd://1"}],
                "initContainerStatuses":[
                    {"name":"setup", "state":{"terminated":{}}, "containerID":"containerd://2"},
                    {"name":"proxy", "state":{"running":{}}, "containerID":"containerd://3"}
                ]
            }
        });
        let rows = kubernetes_workloads(
            &[pod],
            &[],
            "",
            &storage::Kubernetes::default(),
            |_, _, _, name, runtime| {
                assert_ne!(name, "setup");
                Activity::from_rates(match runtime {
                    Some("1") => Some([10., 30.]),
                    Some("3") => Some([20., 0.]),
                    _ => panic!("missing runtime identity"),
                })
            },
        );
        let metrics = rows
            .into_iter()
            .find(|row| row.kind == "kubernetes")
            .unwrap()
            .readings(8., 512.);
        let get = |suffix: &str| {
            metrics
                .iter()
                .find(|metric| metric.key.ends_with(suffix))
                .and_then(|metric| metric.value)
        };
        assert_eq!(get(".storage.read"), Some(30.));
        assert_eq!(get(".storage.coverage.expected"), Some(2.));
    }

    #[test]
    fn understands_runtime_units_and_rejects_remote_docker_endpoints() {
        assert_eq!(bytes("256MiB"), Some(268435456.));
        assert_eq!(bytes("8Mi"), Some(8388608.));
        assert_eq!(cores("250m"), Some(0.25));
        assert_eq!(cpu_set_count("0-3,7"), Some(5));
        assert!(local_docker_endpoint("unix:///var/run/docker.sock"));
        assert!(!local_docker_endpoint("ssh://other-server"));
    }
    #[test]
    fn ratios_use_independent_denominators() {
        let w = Workload {
            kind: "docker",
            id: "abcd".into(),
            name: "test".into(),
            running: true,
            compose_project: None,
            compose_service: None,
            usage: Usage {
                cpu: Some(0.5),
                cpu_limit: Some(1.),
                memory: Some(64.),
                memory_limit: None,
                ..Usage::default()
            },
        };
        let readings = w.readings(8., 512.);
        let values = readings
            .iter()
            .map(|m| (m.key.as_str(), m.value))
            .collect::<HashMap<_, _>>();
        assert_eq!(values["workload.docker.abcd.cpu.allocated"], Some(50.));
        assert_eq!(values["workload.docker.abcd.cpu.host"], Some(6.25));
        assert_eq!(values["workload.docker.abcd.memory.allocated"], None);
        assert_eq!(values["workload.docker.abcd.memory.host"], Some(12.5));
    }
}
