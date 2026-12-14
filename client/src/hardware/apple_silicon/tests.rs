use super::*;
use crate::hardware::golden;
use energy::{Channel, ENERGY_GROUP};
use pressure::{Failure, RawSwap};
use std::time::Duration;

const GIB: u64 = 1024 * 1024 * 1024;

struct FakeSources {
    energy: Option<Result<Window, SourceState>>,
    pressure: RawPressure,
    energy_calls: usize,
}

impl FakeSources {
    fn new(energy: Result<Window, SourceState>) -> Self {
        Self {
            energy: Some(energy),
            pressure: healthy_pressure(),
            energy_calls: 0,
        }
    }
}

impl Sources for FakeSources {
    fn energy(&mut self) -> Result<Window, SourceState> {
        self.energy_calls += 1;
        self.energy.take().expect("the fake answers once")
    }

    fn pressure(&mut self) -> RawPressure {
        self.pressure
    }
}

fn healthy_pressure() -> RawPressure {
    RawPressure {
        level: Ok(1),
        free_percent: Ok(50),
        swap: Ok(RawSwap {
            total_bytes: 2 * GIB,
            used_bytes: GIB,
            encrypted: true,
        }),
    }
}

fn channel(name: &str, unit: &str, value: i64) -> Channel {
    Channel {
        group: ENERGY_GROUP.to_owned(),
        name: name.to_owned(),
        unit: unit.to_owned(),
        value,
    }
}

fn window(channels: Vec<Channel>) -> Window {
    Window {
        channels,
        elapsed: Duration::from_secs(1),
    }
}

fn privileged_window() -> Window {
    window(vec![
        channel("CPU Energy", "mJ", 5120),
        channel("GPU Energy", "nJ", 53_135_764),
        channel("ANE0", "mJ", 0),
        channel("DRAM0", "mJ", 480),
    ])
}

fn unprivileged_window() -> Window {
    window(vec![
        channel("CPU Energy", "mJ", 0),
        channel("GPU Energy", "nJ", 53_135_764),
        channel("ANE0", "mJ", 0),
        channel("DRAM0", "mJ", 0),
    ])
}

fn m5_pro() -> Chip {
    Chip::identify(Some("Apple M5 Pro"), true)
}

fn payload_of(chip: Chip, sources: FakeSources) -> Value {
    AppleSiliconSection::with_sources(chip, sources)
        .collect(&Context {
            interval: Duration::from_secs(1),
        })
        .expect("the section always answers")
}

#[test]
fn the_provider_is_a_fast_section_that_is_always_delivered() {
    let section =
        AppleSiliconSection::with_sources(m5_pro(), FakeSources::new(Ok(privileged_window())));

    assert_eq!(section.name(), "appleSilicon");
    assert_eq!(section.tier(), Tier::Fast);
    assert!(!section.partial());
    assert!(matches!(section.delivery(), Delivery::Always));
}

#[test]
fn a_machine_that_publishes_the_counters_reports_every_domain() {
    let payload = payload_of(m5_pro(), FakeSources::new(Ok(privileged_window())));

    assert_eq!(payload["chip"]["name"], "Apple M5 Pro");
    assert_eq!(payload["chip"]["family"], "M5");
    assert_eq!(payload["chip"]["variant"], "pro");
    assert_eq!(payload["chip"]["appleSilicon"], true);
    assert_eq!(payload["energy"]["cpu"]["watts"], 5.12);
    assert_eq!(payload["energy"]["dram"]["watts"], 0.48);
    assert_eq!(payload["energy"]["combinedWatts"], 5.173);
    assert_eq!(payload["sources"]["ioreport"]["status"], "ok");
    assert!(payload["sources"]["ioreport"].get("reason").is_none());
    assert_eq!(payload["memoryPressure"]["level"], "normal");
    assert_eq!(payload["memoryPressure"]["freePercent"], 50);
    assert_eq!(payload["sources"]["memoryPressure"]["status"], "ok");
}

#[test]
fn a_normal_account_sees_withheld_domains_as_denied_and_never_as_zero_watts() {
    let payload = payload_of(m5_pro(), FakeSources::new(Ok(unprivileged_window())));

    assert_eq!(payload["energy"]["cpu"]["status"], "denied");
    assert!(payload["energy"]["cpu"].get("watts").is_none());
    assert_eq!(payload["energy"]["gpu"]["status"], "ok");
    assert_eq!(payload["energy"]["gpu"]["watts"], 0.053);
    assert_eq!(payload["energy"]["ane"]["status"], "unknown");
    assert_eq!(payload["sources"]["ioreport"]["status"], "ok");
    assert_eq!(
        payload["sources"]["ioreport"]["reason"],
        "no reading for: cpu, ane, dram"
    );
    assert!(payload["energy"].get("combinedWatts").is_none());
}

#[test]
fn an_intel_mac_reports_energy_as_unsupported_but_keeps_memory_pressure() {
    let intel = Chip::identify(Some("Intel(R) Core(TM) i9-9980HK CPU @ 2.40GHz"), false);
    let mut section = AppleSiliconSection::with_sources(
        intel,
        FakeSources::new(Err(SourceState::unknown("must not be called"))),
    );

    let payload = section
        .collect(&Context {
            interval: Duration::from_secs(1),
        })
        .unwrap();

    assert_eq!(section.sources.energy_calls, 0);
    assert_eq!(payload["chip"]["appleSilicon"], false);
    assert!(payload.get("energy").is_none());
    assert_eq!(payload["sources"]["ioreport"]["status"], "unsupported");
    assert_eq!(payload["memoryPressure"]["level"], "normal");
}

#[test]
fn a_refused_or_missing_library_is_reported_per_source_without_hiding_the_rest() {
    let cases = [
        (
            SourceState::denied("the system refused the IOReport subscription"),
            "denied",
        ),
        (
            SourceState::unsupported("IOReport is not available"),
            "unsupported",
        ),
        (
            SourceState::unknown("IOReport returned no sample"),
            "unknown",
        ),
    ];
    for (state, expected) in cases {
        let payload = payload_of(m5_pro(), FakeSources::new(Err(state)));

        assert_eq!(payload["sources"]["ioreport"]["status"], expected);
        assert!(payload.get("energy").is_none());
        assert_eq!(payload["memoryPressure"]["level"], "normal");
    }
}

#[test]
fn memory_pressure_failures_do_not_touch_the_energy_reading() {
    let mut sources = FakeSources::new(Ok(privileged_window()));
    sources.pressure = RawPressure {
        level: Err(Failure::Denied),
        free_percent: Err(Failure::Denied),
        swap: Err(Failure::Denied),
    };

    let payload = payload_of(m5_pro(), sources);

    assert_eq!(payload["sources"]["memoryPressure"]["status"], "denied");
    assert_eq!(payload["memoryPressure"], serde_json::json!({}));
    assert_eq!(payload["energy"]["cpu"]["watts"], 5.12);
}

#[test]
fn the_payload_has_no_key_that_the_registry_metadata_replaces() {
    let payload = payload_of(m5_pro(), FakeSources::new(Ok(privileged_window())));
    let object = payload.as_object().unwrap();

    for reserved in ["tier", "status", "collectedAt", "partial", "intervalMs"] {
        assert!(!object.contains_key(reserved), "{reserved}");
    }
    assert!(serde_json::to_vec(&payload).unwrap().len() < 4 * 1024);
}

#[test]
fn a_window_with_no_usable_channel_leaves_every_domain_unsupported() {
    let payload = payload_of(m5_pro(), FakeSources::new(Ok(window(Vec::new()))));

    assert_eq!(payload["energy"]["cpu"]["status"], "unsupported");
    assert_eq!(payload["sources"]["ioreport"]["status"], "unsupported");
}

#[cfg(target_os = "macos")]
#[test]
fn collecting_on_this_mac_yields_chip_pressure_and_a_state_per_source() {
    let mut section = AppleSiliconSection::new();
    let payload = section
        .collect(&Context {
            interval: Duration::from_secs(1),
        })
        .unwrap();

    assert!(payload["chip"]["appleSilicon"].is_boolean());
    assert!(payload["sources"]["ioreport"]["status"].is_string());
    assert!(payload["sources"]["memoryPressure"]["status"].is_string());
    if payload["chip"]["appleSilicon"] == true && payload["sources"]["ioreport"]["status"] == "ok" {
        assert!(payload["energy"]["windowMs"].as_u64().unwrap() >= 200);
    }
    assert!(serde_json::to_vec(&payload).unwrap().len() < 256 * 1024);
}

#[test]
fn the_golden_payload_of_a_privileged_m5_pro_is_stable() {
    let payload = payload_of(m5_pro(), FakeSources::new(Ok(privileged_window())));

    golden::assert_matches("apple-silicon-privileged", &payload);
}

#[test]
fn the_golden_payload_of_a_normal_account_is_stable() {
    let payload = payload_of(m5_pro(), FakeSources::new(Ok(unprivileged_window())));

    golden::assert_matches("apple-silicon-unprivileged", &payload);
}

#[test]
fn the_golden_payload_of_an_intel_mac_is_stable() {
    let intel = Chip::identify(Some("Intel(R) Core(TM) i9-9980HK CPU @ 2.40GHz"), false);
    let payload = payload_of(
        intel,
        FakeSources::new(Err(SourceState::unknown("must not be called"))),
    );

    golden::assert_matches("apple-silicon-intel", &payload);
}
