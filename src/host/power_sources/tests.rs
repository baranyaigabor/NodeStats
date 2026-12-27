use super::{
    PowerSources, SECTION,
    classify::{Kind, classify},
    ledger::{self, Ledger, MAX_READINGS, Observation, Reading},
    payload, publish,
};
use crate::{
    metrics::Metric,
    scheduler::{Availability, Context, Tier},
    sections::SectionProvider,
};
use serde_json::{Value, json};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use time::OffsetDateTime;

fn reading(key: &str, kind: Kind, watts: Option<f64>, wh: Option<f64>) -> Reading {
    Reading {
        key: key.into(),
        label: key.into(),
        kind,
        watts,
        energy_wh: wh,
        reason: None,
    }
}

fn observation(readings: Vec<Reading>) -> Observation {
    Observation {
        at: OffsetDateTime::UNIX_EPOCH,
        readings,
        truncated: false,
    }
}

fn json_of(epoch: &str, readings: Vec<Reading>) -> Value {
    serde_json::to_value(payload(epoch, &observation(readings))).unwrap()
}

#[test]
fn the_collector_names_are_placed_by_prefix_and_label() {
    let cases = [
        (
            "power.system.load",
            "System load power",
            "host",
            Kind::System,
        ),
        (
            "power.system.input",
            "System input power",
            "host",
            Kind::System,
        ),
        (
            "power.soc.1a2b3c4d",
            "Package Power",
            "host chip",
            Kind::Package,
        ),
        ("power.soc.1a2b3c4d", "CPU Power", "host chip", Kind::Cpu),
        ("power.soc.1a2b3c4d", "GPU Power", "host chip", Kind::Gpu),
        ("power.soc.1a2b3c4d", "ANE Power", "host chip", Kind::Other),
        (
            "power.soc.1a2b3c4d",
            "Combined Power (CPU + GPU + ANE)",
            "host chip",
            Kind::Other,
        ),
        (
            "power.rapl.1a2b3c4d.watts",
            "package-0 average power",
            "host",
            Kind::Package,
        ),
        (
            "power.rapl.1a2b3c4d.watts",
            "core average power",
            "host",
            Kind::Cpu,
        ),
        (
            "power.rapl.1a2b3c4d.watts",
            "uncore average power",
            "host",
            Kind::Gpu,
        ),
        (
            "power.rapl.1a2b3c4d.watts",
            "dram average power",
            "host",
            Kind::Memory,
        ),
        (
            "power.rapl.1a2b3c4d.watts",
            "psys average power",
            "host",
            Kind::System,
        ),
        (
            "power.rapl.1a2b3c4d.watts",
            "Power domain average power",
            "host",
            Kind::Other,
        ),
        (
            "power.0a1b2c3d.gpu",
            "NVIDIA RTX 4090 board power",
            "host GPU",
            Kind::Gpu,
        ),
        (
            "power.supply.1a2b3c4d",
            "BAT0 power",
            "power supply",
            Kind::Battery,
        ),
        (
            "power.battery.1a2b3c4d",
            "Battery discharge",
            "battery",
            Kind::Battery,
        ),
        (
            "power.battery.flow",
            "Battery power (+ charging)",
            "battery",
            Kind::Other,
        ),
        (
            "power.meter.1a2b3c4d",
            "Power Meter (0)",
            "host",
            Kind::System,
        ),
        (
            "power.meter.1a2b3c4d",
            "RAPL_Package0_PKG",
            "host",
            Kind::Package,
        ),
        (
            "power.meter.1a2b3c4d",
            "RAPL_Package0_PP0",
            "host",
            Kind::Cpu,
        ),
        (
            "power.meter.1a2b3c4d",
            "RAPL_Package0_DRAM",
            "host",
            Kind::Memory,
        ),
        (
            "power.1a2b3c4d.power1_input",
            "amdgpu PPT power1 input",
            "host",
            Kind::Gpu,
        ),
        (
            "power.1a2b3c4d.power1_input",
            "zenpower SVI2_P_SoC power1 input",
            "host",
            Kind::Package,
        ),
        (
            "power.1a2b3c4d.power1_average",
            "acpi_power meter power1 average",
            "host",
            Kind::Other,
        ),
        ("something.else", "Unknown", "host", Kind::Other),
    ];
    for (key, label, scope, expected) in cases {
        assert_eq!(classify(key, label, scope), expected, "{key} {label}");
    }
}

#[test]
fn only_known_kinds_are_designated_in_a_fixed_order() {
    let order = [
        (Kind::System, Some(0)),
        (Kind::Package, Some(1)),
        (Kind::Cpu, Some(2)),
        (Kind::Gpu, Some(3)),
        (Kind::Battery, Some(4)),
        (Kind::Memory, None),
        (Kind::Other, None),
    ];
    for (kind, priority) in order {
        assert_eq!(kind.priority(), priority);
    }
}

#[test]
fn the_system_source_is_designated_and_covers_the_machine() {
    let value = json_of(
        "e1",
        vec![
            reading("power.rapl.a.watts", Kind::Package, Some(20.), Some(2.)),
            reading("power.system.input", Kind::System, Some(60.), Some(9.)),
            reading("power.system.load", Kind::System, Some(50.), Some(8.)),
        ],
    );
    assert_eq!(value["designated"]["key"], "power.system.load");
    assert_eq!(value["designated"]["coverage"], "system");
    assert_eq!(value["designated"]["energyWh"], 8.);
    assert_eq!(value["counterEpoch"], "e1:power.system.load");
}

#[test]
fn without_a_system_source_the_package_is_designated_and_partial() {
    let value = json_of(
        "e1",
        vec![
            reading("power.1.gpu", Kind::Gpu, Some(80.), Some(1.)),
            reading("power.rapl.b.watts", Kind::Package, Some(30.), Some(3.)),
            reading("power.rapl.a.watts", Kind::Package, Some(25.), Some(2.)),
            reading("power.rapl.c.watts", Kind::Cpu, Some(10.), None),
        ],
    );
    assert_eq!(value["designated"]["key"], "power.rapl.a.watts");
    assert_eq!(value["designated"]["coverage"], "partial");
}

#[test]
fn sources_that_overlap_are_marked_and_independent_ones_are_not() {
    let value = json_of(
        "e1",
        vec![
            reading("cpu", Kind::Cpu, Some(10.), None),
            reading("gpu", Kind::Gpu, Some(80.), None),
        ],
    );
    assert!(
        value["sources"]
            .as_array()
            .unwrap()
            .iter()
            .all(|source| source["overlap"] == false)
    );
    let nested = json_of(
        "e1",
        vec![
            reading("package", Kind::Package, Some(30.), None),
            reading("cpu", Kind::Cpu, Some(20.), None),
            reading("gpu", Kind::Gpu, Some(5.), None),
            reading("ram", Kind::Memory, Some(3.), None),
        ],
    );
    assert!(
        nested["sources"]
            .as_array()
            .unwrap()
            .iter()
            .all(|source| source["overlap"] == true)
    );
    let sockets = json_of(
        "e1",
        vec![
            reading("socket0", Kind::Package, Some(30.), None),
            reading("socket1", Kind::Package, Some(31.), None),
        ],
    );
    assert!(
        sockets["sources"]
            .as_array()
            .unwrap()
            .iter()
            .all(|source| source["overlap"] == false)
    );
    let wide = json_of(
        "e1",
        vec![
            reading("system", Kind::System, Some(100.), None),
            reading("cpu", Kind::Cpu, Some(20.), None),
        ],
    );
    assert!(
        wide["sources"]
            .as_array()
            .unwrap()
            .iter()
            .all(|source| source["overlap"] == true)
    );
    let alone = json_of(
        "e1",
        vec![reading("system", Kind::System, Some(100.), None)],
    );
    assert_eq!(alone["sources"][0]["overlap"], false);
    let unknown = json_of(
        "e1",
        vec![
            reading("hwmon", Kind::Other, Some(7.), None),
            reading("cpu", Kind::Cpu, Some(20.), None),
        ],
    );
    assert!(
        unknown["sources"]
            .as_array()
            .unwrap()
            .iter()
            .all(|source| source["overlap"] == true)
    );
}

#[test]
fn the_epoch_changes_with_the_designated_source_and_with_the_collector_run() {
    let readings = || vec![reading("a", Kind::Package, Some(1.), Some(0.5))];
    let first = json_of("run1", readings());
    let restarted = json_of("run2", readings());
    assert_ne!(first["counterEpoch"], restarted["counterEpoch"]);
    let switched = json_of(
        "run1",
        vec![
            reading("a", Kind::Package, Some(1.), Some(0.5)),
            reading("sys", Kind::System, Some(2.), Some(0.1)),
        ],
    );
    assert_ne!(first["counterEpoch"], switched["counterEpoch"]);
    let again = json_of("run1", readings());
    assert_eq!(first["counterEpoch"], again["counterEpoch"]);
}

#[test]
fn a_negative_or_missing_reading_is_never_designated() {
    let value = json_of(
        "e1",
        vec![
            reading("neg", Kind::System, Some(-5.), Some(1.)),
            reading("gone", Kind::Package, None, None),
        ],
    );
    assert!(value.get("designated").is_none());
    assert!(value.get("counterEpoch").is_none());
    assert_eq!(value["unavailable"][0]["key"], "gone");
}

#[test]
fn an_unreadable_source_is_listed_with_its_reason() {
    let mut denied = reading("power.rapl.x.watts", Kind::Package, None, None);
    denied.reason = Some("The Linux kernel restricts access to this package energy counter.");
    let value = json_of("e1", vec![denied, reading("c", Kind::Cpu, Some(3.), None)]);
    assert_eq!(
        value["unavailable"],
        json!([{"key": "power.rapl.x.watts", "kind": "package", "reason": "The Linux kernel restricts access to this package energy counter."}])
    );
    assert_eq!(value["sources"].as_array().unwrap().len(), 1);
}

fn metric(key: &str, label: &str, unit: &'static str, value: f64) -> Metric {
    Metric::new(key, label, "power", unit, value, "host")
}

#[test]
fn only_watt_metrics_become_readings_and_carry_their_energy() {
    let metrics = vec![
        metric("power.system.load", "System load power", "W", 50.),
        metric("power.system.load.energy", "estimate", "Wh", 1.5),
        metric("temperature.cpu", "CPU", "°C", 40.),
        Metric::missing(
            "power.soc",
            "Chip power",
            "power",
            "W",
            "host",
            "needs approval",
        ),
    ];
    let (readings, truncated) =
        ledger::readings(&metrics, |key| (key == "power.system.load").then_some(1.5));
    assert!(!truncated);
    assert_eq!(readings.len(), 2);
    let missing = readings
        .iter()
        .find(|reading| reading.key == "power.soc")
        .unwrap();
    assert_eq!(missing.watts, None);
    assert_eq!(missing.reason, Some("needs approval"));
    let load = readings
        .iter()
        .find(|reading| reading.key == "power.system.load")
        .unwrap();
    assert_eq!(
        (load.kind, load.watts, load.energy_wh),
        (Kind::System, Some(50.), Some(1.5))
    );
}

#[test]
fn a_flood_of_readings_is_bounded() {
    let metrics: Vec<_> = (0..MAX_READINGS + 10)
        .map(|index| metric(&format!("power.x.{index:03}"), "x", "W", 1.))
        .collect();
    let (readings, truncated) = ledger::readings(&metrics, |_| None);
    assert_eq!(readings.len(), MAX_READINGS);
    assert!(truncated);
}

fn leaked(epoch: &str) -> &'static Mutex<Ledger> {
    Box::leak(Box::new(Mutex::new(Ledger::new(epoch.into()))))
}

fn context() -> Context {
    Context {
        interval: Duration::from_secs(10),
    }
}

#[test]
fn nothing_is_reported_before_the_first_publication_or_after_a_stall() {
    let ledger = leaked("e");
    let mut provider = PowerSources::with_ledger(ledger);
    assert!(provider.collect(&context()).is_none());
    let published = Instant::now();
    ledger.lock().unwrap().publish(
        published,
        observation(vec![reading("a", Kind::Package, Some(1.), Some(0.1))]),
    );
    assert!(
        provider
            .report(published + Duration::from_secs(5))
            .is_some()
    );
    assert!(
        provider
            .report(published + Duration::from_secs(600))
            .is_none()
    );
}

#[test]
fn a_machine_without_power_readings_is_unsupported() {
    let ledger = leaked("e");
    let mut provider = PowerSources::with_ledger(ledger);
    let now = Instant::now();
    ledger.lock().unwrap().publish(now, observation(Vec::new()));
    assert!(provider.report(now).is_none());
    assert_eq!(provider.availability(), Availability::Unsupported);
    ledger.lock().unwrap().publish(
        now,
        observation(vec![reading("a", Kind::Cpu, Some(1.), None)]),
    );
    provider.report(now).unwrap();
    assert_eq!(provider.availability(), Availability::Available);
}

#[test]
fn the_energy_counter_grows_within_one_epoch() {
    let ledger = leaked("run7");
    let mut provider = PowerSources::with_ledger(ledger);
    let now = Instant::now();
    let mut totals = Vec::new();
    for wh in [0.0, 0.4, 0.9] {
        ledger.lock().unwrap().publish(
            now,
            observation(vec![reading("p", Kind::Package, Some(20.), Some(wh))]),
        );
        let value = provider.report(now).unwrap();
        totals.push((
            value["counterEpoch"].clone(),
            value["designated"]["energyWh"].as_f64().unwrap(),
        ));
    }
    assert!(
        totals
            .windows(2)
            .all(|pair| pair[0].0 == pair[1].0 && pair[0].1 <= pair[1].1)
    );
}

#[test]
fn publishing_makes_the_readings_visible_in_the_process_ledger() {
    publish(
        &[metric("power.system.load", "System load power", "W", 12.)],
        |_| Some(0.25),
    );
    let guard = ledger::global().lock().unwrap();
    let (age, observation) = guard.latest(Instant::now()).unwrap();
    assert!(age < Duration::from_secs(30));
    assert!(
        observation
            .readings
            .iter()
            .any(|reading| reading.key == "power.system.load")
    );
    assert!(!guard.epoch().is_empty());
}

#[test]
fn the_process_epoch_is_stable_within_a_run() {
    let first = ledger::global().lock().unwrap().epoch().to_owned();
    let second = ledger::global().lock().unwrap().epoch().to_owned();
    assert_eq!(first, second);
}

#[test]
fn the_provider_is_a_medium_section() {
    let provider = PowerSources::with_ledger(leaked("e"));
    assert_eq!(provider.name(), SECTION);
    assert_eq!(provider.tier(), Tier::Medium);
}

#[test]
fn battery_health_cycle_and_charge_metrics_never_become_power_readings() {
    use crate::hardware::power_devices::{
        battery_metrics,
        model::{DeviceKind, DeviceSource, PowerDevice},
    };
    let mut device = PowerDevice::new("test:battery", DeviceKind::Battery, DeviceSource::Wmi);
    device.name = Some("BAT-TEST-G".into());
    device.health_percent = Some(90.0);
    device.cycle_count = Some(40);
    device.percent = Some(55.0);
    let metrics = battery_metrics(&[device]);
    assert_eq!(metrics.len(), 3, "health, cycles and charge");
    let (readings, truncated) = ledger::readings(&metrics, |_| Some(9.9));
    assert!(!truncated);
    assert!(
        readings.is_empty(),
        "the health, cycle and charge units are not watts, so the classifier never sees them"
    );
}
