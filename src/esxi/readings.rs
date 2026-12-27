//! Turns the inventory and the counters of an ESXi host into NodeStats metrics.
//!
//! The keys are the ones the agent uses for any other host and its virtual machines, so the server and the app need no
//! special case. A value the host does not have is a missing metric with a reason, never a zero.

use super::vsphere::{Failure, Object, Reference, Samples, Session, text};
use crate::{
    metrics::{Metric, id},
    workloads::vm_id,
};
use std::collections::HashMap;

/// Most virtual machines and datastores that are reported. A sample holds at most 4096 metrics.
const MAX_MACHINES: usize = 128;
const MAX_DATASTORES: usize = 64;

const KIB: f64 = 1024.;
const MIB: f64 = 1024. * 1024.;
/// Percentages arrive in hundredths of a percent.
const PERCENT_SCALE: f64 = 100.;

const HOST_COUNTERS: &[&str] = &[
    "cpu.usage.average",
    "mem.consumed.average",
    "mem.swapused.average",
    "net.received.average",
    "net.transmitted.average",
    "datastore.read.average",
    "datastore.write.average",
    "datastore.totalReadLatency.average",
    "datastore.totalWriteLatency.average",
    "power.power.average",
    "sys.uptime.latest",
];
const MACHINE_COUNTERS: &[&str] = &[
    "cpu.usagemhz.average",
    "mem.active.average",
    "mem.consumed.average",
    "virtualDisk.read.average",
    "virtualDisk.write.average",
    "net.received.average",
    "net.transmitted.average",
];

const STOPPED: &str = "The virtual machine is not running.";
const NO_VALUE: &str = "ESXi reports no value for this machine.";

/// The physical machine.
#[derive(Clone, Debug)]
pub struct Host {
    pub reference: Reference,
    pub name: String,
    pub model: Option<String>,
    /// The hardware UUID, the only identity that survives a new name and a new installation.
    pub uuid: String,
    pub core_mhz: f64,
    pub cores: f64,
    pub memory: f64,
    /// Name and temperature in degrees Celsius of each sensor. Desktop hardware usually has none.
    pub temperatures: Vec<(String, f64)>,
}

/// A virtual machine that is registered on the host.
#[derive(Clone, Debug)]
pub struct Machine {
    pub reference: Reference,
    /// Survives a new name, so the history stays with the machine.
    pub uuid: String,
    pub name: String,
    pub running: bool,
    pub cpus: Option<f64>,
    pub memory: Option<f64>,
    pub committed: Option<f64>,
    pub uncommitted: Option<f64>,
}

#[derive(Clone, Debug)]
pub struct Datastore {
    /// The UUID of the file system, which is also the instance name of its counters.
    pub uuid: String,
    pub name: String,
    pub capacity: f64,
    pub free: f64,
}

/// Everything one poll read.
pub struct Reading {
    pub host: Host,
    pub machines: Vec<Machine>,
    pub datastores: usize,
    /// Whether machines or datastores beyond the limits were left out.
    pub truncated: bool,
    pub metrics: Vec<Metric>,
}

fn host(object: &Object<'_, '_>) -> Option<Host> {
    let hardware = object.value("summary.hardware")?;
    let number = |name: &str| text(hardware, &[name])?.parse::<f64>().ok();
    Some(Host {
        reference: object.reference()?,
        name: object.text("name").unwrap_or("ESXi").to_owned(),
        model: text(hardware, &["model"]).map(|model| model.trim().to_owned()),
        uuid: text(hardware, &["uuid"])?.to_owned(),
        core_mhz: number("cpuMhz").filter(|value| *value > 0.)?,
        cores: number("numCpuCores").filter(|value| *value > 0.)?,
        memory: number("memorySize").filter(|value| *value > 0.)?,
        temperatures: object
            .value("runtime.healthSystemRuntime.systemHealthInfo.numericSensorInfo")
            .into_iter()
            .flat_map(|sensors| sensors.children().filter(roxmltree::Node::is_element))
            .filter(|sensor| text(*sensor, &["sensorType"]) == Some("temperature"))
            .filter(|sensor| {
                text(*sensor, &["baseUnits"])
                    .is_some_and(|unit| unit.to_ascii_lowercase().contains("degrees c"))
            })
            .filter_map(|sensor| {
                let reading = text(sensor, &["currentReading"])?.parse::<f64>().ok()?;
                let modifier = text(sensor, &["unitModifier"])?.parse::<i32>().ok()?;
                Some((
                    text(sensor, &["name"])?.to_owned(),
                    reading * 10f64.powi(modifier),
                ))
            })
            .collect(),
    })
}

fn machine(object: &Object<'_, '_>) -> Option<Machine> {
    let storage = |name: &str| {
        text(object.value("summary.storage")?, &[name])?
            .parse::<f64>()
            .ok()
    };
    Some(Machine {
        reference: object.reference()?,
        uuid: object.text("config.instanceUuid")?.to_owned(),
        name: object.text("name")?.to_owned(),
        running: object.text("runtime.powerState") == Some("poweredOn"),
        cpus: object.number("config.hardware.numCPU"),
        memory: object
            .number("config.hardware.memoryMB")
            .map(|size| size * MIB),
        committed: storage("committed"),
        uncommitted: storage("uncommitted"),
    })
}

fn datastore(object: &Object<'_, '_>) -> Option<Datastore> {
    let url = object.text("summary.url").unwrap_or_default();
    let uuid = object
        .value("info")
        .and_then(|info| text(info, &["vmfs", "uuid"]))
        // Other file systems name their mount directory in the last part of the address.
        .or_else(|| url.trim_end_matches('/').rsplit('/').next())
        .filter(|uuid| !uuid.is_empty())?;
    Some(Datastore {
        uuid: uuid.to_owned(),
        name: object.text("name")?.to_owned(),
        capacity: object
            .number("summary.capacity")
            .filter(|value| *value > 0.)?,
        free: object.number("summary.freeSpace")?,
    })
}

/// Reads the host, its machines and its datastores once.
pub fn collect(session: &Session) -> Result<Reading, Failure> {
    let host = session
        .read(
            "HostSystem",
            &[
                "name",
                "summary.hardware",
                "runtime.healthSystemRuntime.systemHealthInfo.numericSensorInfo",
            ],
            host,
        )?
        .into_iter()
        .next()
        .ok_or_else(|| {
            Failure::Protocol("the account cannot see the host. It needs the Read-only role".into())
        })?;
    let mut machines = session.read(
        "VirtualMachine",
        &[
            "name",
            "config.instanceUuid",
            "config.hardware.numCPU",
            "config.hardware.memoryMB",
            "runtime.powerState",
            "summary.storage",
        ],
        machine,
    )?;
    let mut datastores = session.read(
        "Datastore",
        &[
            "name",
            "summary.capacity",
            "summary.freeSpace",
            "summary.url",
            "info",
        ],
        datastore,
    )?;
    let truncated = machines.len() > MAX_MACHINES || datastores.len() > MAX_DATASTORES;
    machines.sort_by(|a, b| a.uuid.cmp(&b.uuid));
    machines.truncate(MAX_MACHINES);
    datastores.sort_by(|a, b| a.uuid.cmp(&b.uuid));
    datastores.truncate(MAX_DATASTORES);

    let host_values = session
        .latest(std::slice::from_ref(&host.reference), HOST_COUNTERS)?
        .remove(&host.reference.id)
        .unwrap_or_default();
    let running: Vec<Reference> = machines
        .iter()
        .filter(|machine| machine.running)
        .map(|machine| machine.reference.clone())
        .collect();
    let machine_values = session.latest(&running, MACHINE_COUNTERS)?;

    let mut metrics = host_metrics(&host, &datastores, &host_values);
    for machine in &machines {
        metrics.extend(machine_metrics(
            &host,
            machine,
            machine_values.get(&machine.reference.id),
        ));
    }
    Ok(Reading {
        host,
        machines,
        datastores: datastores.len(),
        truncated,
        metrics,
    })
}

pub(super) fn host_metrics(host: &Host, datastores: &[Datastore], values: &Samples) -> Vec<Metric> {
    const SCOPE: &str = "host";
    let mut metrics = Vec::new();
    metrics.push(match values.total("cpu.usage.average") {
        Some(usage) => Metric::new(
            "cpu.usage",
            "CPU utilization",
            "cpu",
            "%",
            usage / PERCENT_SCALE,
            SCOPE,
        ),
        None => Metric::missing(
            "cpu.usage",
            "CPU utilization",
            "cpu",
            "%",
            SCOPE,
            "ESXi reports no processor load.",
        ),
    });
    for (core, usage) in values.instances("cpu.usage.average") {
        if let Ok(core) = core.parse::<u32>() {
            metrics.push(Metric::new(
                format!("cpu.core.{core}"),
                format!("Core {core}"),
                "cpu",
                "%",
                usage / PERCENT_SCALE,
                SCOPE,
            ));
        }
    }
    metrics.push(Metric::new(
        "memory.total",
        "Installed memory",
        "memory",
        "B",
        host.memory,
        SCOPE,
    ));
    if let Some(used) = values
        .total("mem.consumed.average")
        .map(|value| value * KIB)
    {
        metrics.push(Metric::new(
            "memory.used",
            "Memory used",
            "memory",
            "B",
            used,
            SCOPE,
        ));
        metrics.push(Metric::new(
            "memory.usage",
            "Memory utilization",
            "memory",
            "%",
            100. * used / host.memory,
            SCOPE,
        ));
    }
    if let Some(swap) = values.total("mem.swapused.average") {
        metrics.push(Metric::new(
            "memory.swap",
            "Swap used",
            "memory",
            "B",
            swap * KIB,
            SCOPE,
        ));
    }
    for (total, field, label, counter) in [
        ("network.download", "rx", "Download", "net.received.average"),
        ("network.upload", "tx", "Upload", "net.transmitted.average"),
    ] {
        if let Some(rate) = values.total(counter) {
            metrics.push(Metric::new(
                total,
                label,
                "network",
                "B/s",
                rate * KIB,
                "Physical network cards",
            ));
        }
        for (card, rate) in values.instances(counter) {
            metrics.push(Metric::new(
                format!("network.{}.{field}", id(card)),
                format!("{card} {field}"),
                "network",
                "B/s",
                rate * KIB,
                SCOPE,
            ));
        }
    }
    let per_store = |counter: &str| -> HashMap<String, f64> {
        values
            .instances(counter)
            .into_iter()
            .map(|(instance, value)| (instance.to_owned(), value))
            .collect()
    };
    let activity = [
        ("read", "read", "B/s", KIB, "datastore.read.average"),
        ("write", "write", "B/s", KIB, "datastore.write.average"),
        (
            "latency.read",
            "read latency",
            "ms",
            1.,
            "datastore.totalReadLatency.average",
        ),
        (
            "latency.write",
            "write latency",
            "ms",
            1.,
            "datastore.totalWriteLatency.average",
        ),
    ]
    .map(|(field, label, unit, scale, counter)| (field, label, unit, scale, per_store(counter)));
    for store in datastores {
        let key = id(&store.uuid);
        let used = (store.capacity - store.free).max(0.);
        for (field, unit, value) in [
            ("usage", "%", 100. * used / store.capacity),
            ("used", "B", used),
            ("capacity", "B", store.capacity),
        ] {
            metrics.push(Metric::new(
                format!("storage.{key}.{field}"),
                format!("{} {field}", store.name),
                "storage",
                unit,
                value,
                "datastore",
            ));
        }
        for (field, label, unit, scale, rates) in &activity {
            if let Some(value) = rates.get(&store.uuid) {
                metrics.push(Metric::new(
                    format!("storage.{key}.{field}"),
                    format!("{} {label}", store.name),
                    "storage",
                    unit,
                    value * scale,
                    "datastore",
                ));
            }
        }
    }
    let mut sensors = HashMap::new();
    for (name, celsius) in &host.temperatures {
        // Two sensors with one name would be one key twice, which the server refuses.
        if sensors.insert(id(name), ()).is_none() {
            metrics.push(Metric::new(
                format!("temperature.{}", id(name)),
                name.clone(),
                "temperature",
                "°C",
                *celsius,
                SCOPE,
            ));
        }
    }
    // Hardware without a power meter reports a constant zero.
    if let Some(watts) = values
        .total("power.power.average")
        .filter(|watts| *watts > 0.)
    {
        metrics.push(Metric::new(
            "power.system",
            "System power",
            "power",
            "W",
            watts,
            SCOPE,
        ));
    }
    if let Some(seconds) = values.total("sys.uptime.latest") {
        metrics.push(Metric::new(
            "system.uptime",
            "System uptime",
            "system",
            "s",
            seconds,
            SCOPE,
        ));
    }
    metrics
}

/// The metrics of one machine: what it was given, what it uses of that and what it takes of the whole host.
pub(super) fn machine_metrics(
    host: &Host,
    machine: &Machine,
    values: Option<&Samples>,
) -> Vec<Metric> {
    const SCOPE: &str = "Virtual machine";
    let prefix = format!("workload.vm.{}", vm_id("esxi", &machine.uuid));
    let read = |counter: &str| {
        values
            .filter(|_| machine.running)
            .and_then(|values| values.total(counter))
    };
    let share = |part: Option<f64>, whole: Option<f64>| {
        Some(100. * part? / whole.filter(|value| *value > 0.)?)
    };
    let cores = read("cpu.usagemhz.average").map(|mhz| mhz / host.core_mhz);
    let active = read("mem.active.average").map(|value| value * KIB);
    let consumed = read("mem.consumed.average").map(|value| value * KIB);
    let rate = |counter: &str| read(counter).map(|value| value * KIB);

    let mut metrics = vec![Metric::new(
        format!("{prefix}.present"),
        machine.name.clone(),
        "system",
        "",
        if machine.running { 1. } else { 0. },
        "Workload inventory",
    )];
    // These are known whether or not the machine runs.
    for (field, label, group, unit, value) in [
        ("cpu.limit", "CPU allocation", "cpu", "cores", machine.cpus),
        (
            "memory.limit",
            "Memory allocation",
            "memory",
            "B",
            machine.memory,
        ),
        (
            "storage.used",
            "Storage used",
            "storage",
            "B",
            machine.committed,
        ),
        (
            "storage.capacity",
            "Storage capacity",
            "storage",
            "B",
            machine
                .committed
                .zip(machine.uncommitted)
                .map(|(used, free)| used + free),
        ),
    ] {
        if let Some(value) = value {
            metrics.push(Metric::new(
                format!("{prefix}.{field}"),
                label,
                group,
                unit,
                value,
                SCOPE,
            ));
        }
    }
    for (field, label, group, unit, value) in [
        ("cpu.used", "CPU in use", "cpu", "cores", cores),
        (
            "cpu.allocated",
            "CPU utilization",
            "cpu",
            "%",
            share(cores, machine.cpus),
        ),
        (
            "cpu.host",
            "CPU share of host",
            "cpu",
            "%",
            share(cores, Some(host.cores)),
        ),
        (
            "memory.used",
            "Active memory (ESXi estimate)",
            "memory",
            "B",
            active,
        ),
        (
            "memory.allocated",
            "Memory utilization (ESXi estimate)",
            "memory",
            "%",
            share(active, machine.memory),
        ),
        (
            "memory.consumed",
            "Host memory taken",
            "memory",
            "B",
            consumed,
        ),
        (
            "memory.host",
            "Memory share of host",
            "memory",
            "%",
            share(consumed, Some(host.memory)),
        ),
        (
            "storage.read",
            "Disk read throughput",
            "storage",
            "B/s",
            rate("virtualDisk.read.average"),
        ),
        (
            "storage.write",
            "Disk write throughput",
            "storage",
            "B/s",
            rate("virtualDisk.write.average"),
        ),
        (
            "network.rx",
            "Network received",
            "network",
            "B/s",
            rate("net.received.average"),
        ),
        (
            "network.tx",
            "Network sent",
            "network",
            "B/s",
            rate("net.transmitted.average"),
        ),
    ] {
        let key = format!("{prefix}.{field}");
        metrics.push(match value {
            Some(value) => Metric::new(key, label, group, unit, value, SCOPE),
            None => Metric::missing(
                &key,
                label,
                group,
                unit,
                SCOPE,
                if machine.running { NO_VALUE } else { STOPPED },
            ),
        });
    }
    metrics
}
