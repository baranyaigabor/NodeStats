use super::*;
use crate::hardware::golden::assert_golden;
use energy::{CPU_NEEDS_HELPER, Channel, DRAM_NOT_REPORTED, ENERGY_GROUP};
use pressure::{Failure, RawSwap};
use std::time::Duration;

const GIB: u64 = 1024 * 1024 * 1024;

struct FakeSources {
    energy: Option<Result<Window, SourceState>>,
    pressure: RawPressure,
    helper: Helper,
    energy_calls: usize,
    states: Result<Vec<StateChannel>, SourceState>,
    facts: HardwareFacts,
}

impl FakeSources {
    fn new(energy: Result<Window, SourceState>) -> Self {
        Self {
            energy: Some(energy),
            pressure: healthy_pressure(),
            helper: Helper::Missing,
            energy_calls: 0,
            states: Err(SourceState::unsupported(
                "the GPU and Neural Engine state channels are not published",
            )),
            facts: HardwareFacts::default(),
        }
    }

    fn with_helper(mut self, helper: Helper) -> Self {
        self.helper = helper;
        self
    }

    fn with_states(mut self, states: Vec<StateChannel>, facts: HardwareFacts) -> Self {
        self.states = Ok(states);
        self.facts = facts;
        self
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

    fn system_helper(&mut self) -> Helper {
        self.helper.clone()
    }

    fn states(&mut self, _subset: activity::Subset) -> Result<Vec<StateChannel>, SourceState> {
        self.states.clone()
    }

    fn hardware(&mut self) -> HardwareFacts {
        self.facts.clone()
    }
}

/// What `powermetrics` printed on an M5 Pro under load, as the helper file carries it.
fn helper_sample() -> Helper {
    Helper::Fresh(system_helper::PowerSample {
        cpu_watts: Some(31.764),
        gpu_watts: Some(0.242),
        ane_watts: Some(0.0),
        window_ms: Some(1004),
        thermal_pressure: Some(system_helper::ThermalPressure::Nominal),
        ..system_helper::PowerSample::default()
    })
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

#[test]
fn the_graphics_metrics_carry_only_the_values_that_were_read() {
    let gpu = GpuActivity {
        core_count: Some(20),
        active_percent: Some(100.0),
        average_mhz: Some(850),
        max_mhz: Some(888),
        states: Vec::new(),
        throttled_percent: Some(0.0),
    };
    let neural = NeuralEngine {
        core_count: Some(16),
        data_active_percent: Some(10.0),
        throttled_percent: Some(10.0),
    };
    let rows: Vec<(String, String, Option<f64>)> = graphics_rows(Some(&gpu), Some(&neural))
        .into_iter()
        .map(|row| (row.key, row.unit.to_owned(), row.value))
        .collect();
    assert_eq!(
        rows,
        vec![
            ("gpu.0.throttled".to_owned(), "%".to_owned(), Some(0.0)),
            ("gpu.0.clock".to_owned(), "MHz".to_owned(), Some(850.0)),
            ("ane.data_active".to_owned(), "%".to_owned(), Some(10.0)),
        ]
    );

    // An idle cores' clock is absent, never zero, and an absent Neural Engine adds no row.
    let idle = GpuActivity {
        average_mhz: None,
        ..gpu.clone()
    };
    let rows = graphics_rows(Some(&idle), None);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].key, "gpu.0.throttled");
    assert!(graphics_rows(None, None).is_empty());
}

fn state_channel(group: &str, subgroup: &str, name: &str, states: &[(&str, u64)]) -> StateChannel {
    StateChannel {
        group: group.to_owned(),
        subgroup: subgroup.to_owned(),
        name: name.to_owned(),
        states: states
            .iter()
            .map(|(name, residency)| activity::StateResidency {
                name: (*name).to_owned(),
                residency: *residency,
            })
            .collect(),
    }
}

/// The GPU and Neural Engine channels of one window on an M5 Pro under load, invented values.
fn loaded_states() -> Vec<StateChannel> {
    vec![
        state_channel(
            "GPU Stats",
            "GPU Performance States",
            "GPUPH",
            &[("OFF", 0), ("P4", 4100), ("P5", 5900)],
        ),
        state_channel(
            "GPU Stats",
            "CLTM-induced GPU Performance States",
            "GPU_CLTM",
            &[("NO_CLTM", 10000)],
        ),
        state_channel(
            "PMP0",
            "SOC-NI Util BW",
            "SOC-NI8 ANE UP",
            &[("   2GB/s", 9000), ("   4GB/s", 1000)],
        ),
        state_channel(
            "SoC Stats",
            "Events",
            "ANE_THROTTLE_HW_TRIG",
            &[("INACT", 9000), ("ACTIVE", 1000)],
        ),
    ]
}

fn fresh_helper_clocks() -> Helper {
    Helper::Fresh(system_helper::PowerSample {
        gpu_clocks: vec![
            338, 486, 636, 796, 888, 988, 1084, 1182, 1278, 1374, 1470, 1578, 1620,
        ],
        ..system_helper::PowerSample::default()
    })
}

#[test]
fn the_gpu_and_neural_engine_come_from_the_state_channels_and_the_helper_clocks() {
    let facts = HardwareFacts {
        gpu_cores: Some(16),
        ane_cores: Some(16),
        registry_tables: Vec::new(),
    };
    let sources = FakeSources::new(Ok(privileged_window()))
        .with_helper(fresh_helper_clocks())
        .with_states(loaded_states(), facts);
    let payload = payload_of(m5_pro(), sources);
    assert_eq!(payload["gpu"]["coreCount"], 16);
    assert_eq!(payload["gpu"]["activePercent"], 100.0);
    assert_eq!(payload["gpu"]["averageMhz"], 850);
    assert_eq!(payload["gpu"]["maxMhz"], 1620);
    assert_eq!(payload["gpu"]["throttledPercent"], 0.0);
    assert_eq!(payload["gpu"]["states"][1]["mhz"], 888);
    assert_eq!(payload["neuralEngine"]["coreCount"], 16);
    assert_eq!(payload["neuralEngine"]["dataActivePercent"], 10.0);
    assert_eq!(payload["neuralEngine"]["throttledPercent"], 10.0);
    assert_eq!(payload["sources"]["ioreportStates"]["status"], "ok");
    // The energy reading is untouched by the new channels.
    assert_eq!(payload["sources"]["ioreport"]["status"], "ok");
}

#[test]
fn registry_clocks_are_used_only_when_their_state_count_fits() {
    let one_state = vec![state_channel(
        "GPU Stats",
        "GPU Performance States",
        "GPUPH",
        &[("OFF", 9000), ("P1", 1000)],
    )];
    let fits = HardwareFacts {
        gpu_cores: None,
        ane_cores: None,
        registry_tables: vec![vec![338]],
    };
    let payload = payload_of(
        m5_pro(),
        FakeSources::new(Ok(privileged_window())).with_states(one_state.clone(), fits),
    );
    assert_eq!(payload["gpu"]["maxMhz"], 338);
    assert_eq!(payload["gpu"]["states"][0]["mhz"], 338);

    // Two tables of the same size that disagree are no clock at all.
    let disagree = HardwareFacts {
        gpu_cores: None,
        ane_cores: None,
        registry_tables: vec![vec![338], vec![400]],
    };
    let payload = payload_of(
        m5_pro(),
        FakeSources::new(Ok(privileged_window())).with_states(one_state, disagree),
    );
    assert!(payload["gpu"].get("maxMhz").is_none());
    assert!(payload["gpu"]["states"][0].get("mhz").is_none());
    assert_eq!(payload["gpu"]["activePercent"], 10.0);
}

#[test]
fn a_missing_state_source_leaves_out_only_the_new_readings() {
    let payload = payload_of(m5_pro(), FakeSources::new(Ok(privileged_window())));
    assert!(payload.get("gpu").is_none());
    assert!(payload.get("neuralEngine").is_none());
    assert_eq!(
        payload["sources"]["ioreportStates"]["status"],
        "unsupported"
    );
    assert_eq!(payload["sources"]["ioreport"]["status"], "ok");
    assert!(payload.get("energy").is_some());
}

#[test]
fn an_intel_mac_reads_no_graphics_state_channels() {
    let payload = payload_of(
        Chip::identify(None, false),
        FakeSources::new(Ok(privileged_window()))
            .with_states(loaded_states(), HardwareFacts::default()),
    );
    assert!(payload.get("gpu").is_none());
    assert_eq!(
        payload["sources"]["ioreportStates"]["status"],
        "unsupported"
    );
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
    assert_eq!(payload["energy"]["cpu"]["reason"], CPU_NEEDS_HELPER);
    assert!(payload["energy"]["cpu"].get("watts").is_none());
    assert_eq!(payload["energy"]["dram"]["status"], "unsupported");
    assert_eq!(payload["energy"]["dram"]["reason"], DRAM_NOT_REPORTED);
    assert_eq!(payload["sources"]["powermetrics"]["status"], "unsupported");
    assert!(payload.get("thermalPressure").is_none());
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
fn a_reporting_system_helper_supplies_cpu_and_ane_power() {
    let sources = FakeSources::new(Ok(unprivileged_window())).with_helper(helper_sample());

    let payload = payload_of(m5_pro(), sources);

    assert_eq!(payload["energy"]["cpu"]["status"], "ok");
    assert_eq!(payload["energy"]["cpu"]["watts"], 31.764);
    assert_eq!(payload["energy"]["cpu"]["source"], "powermetrics");
    assert_eq!(payload["energy"]["ane"]["watts"], 0.0);
    assert_eq!(payload["energy"]["ane"]["source"], "powermetrics");
    assert_eq!(payload["energy"]["gpu"]["watts"], 0.053);
    assert_eq!(payload["energy"]["gpu"]["source"], "ioreport");
    assert_eq!(payload["energy"]["dram"]["status"], "unsupported");
    assert_eq!(payload["energy"]["combinedWatts"], 31.817);
    assert_eq!(payload["sources"]["powermetrics"]["status"], "ok");
    assert_eq!(payload["thermalPressure"], "nominal");
    assert_eq!(
        payload["sources"]["ioreport"]["reason"],
        "no reading for: dram"
    );
}

#[test]
fn a_system_helper_that_stopped_reporting_keeps_the_ioreport_reading() {
    let sources = FakeSources::new(Ok(unprivileged_window())).with_helper(Helper::NotReporting(
        "its output file is older than 15 seconds",
    ));

    let payload = payload_of(m5_pro(), sources);

    assert_eq!(payload["energy"]["cpu"]["status"], "denied");
    let reason = payload["energy"]["cpu"]["reason"].as_str().unwrap();
    assert!(reason.contains("installed but not reporting"), "{reason}");
    assert_eq!(payload["sources"]["powermetrics"]["status"], "unknown");
}

#[test]
fn the_system_helper_alone_reports_when_ioreport_is_refused() {
    let sources =
        FakeSources::new(Err(SourceState::denied("refused"))).with_helper(helper_sample());

    let payload = payload_of(m5_pro(), sources);

    assert_eq!(payload["sources"]["ioreport"]["status"], "denied");
    assert_eq!(payload["energy"]["cpu"]["watts"], 31.764);
    assert_eq!(payload["energy"]["gpu"]["source"], "powermetrics");
    assert_eq!(payload["energy"]["windowMs"], 1004);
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
    assert_eq!(payload["sources"]["powermetrics"]["status"], "unsupported");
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

    assert_golden!("apple-silicon-privileged", &payload);
}

#[test]
fn the_golden_payload_with_graphics_state_channels_is_stable() {
    let facts = HardwareFacts {
        gpu_cores: Some(16),
        ane_cores: Some(16),
        registry_tables: Vec::new(),
    };
    let payload = payload_of(
        m5_pro(),
        FakeSources::new(Ok(privileged_window()))
            .with_helper(fresh_helper_clocks())
            .with_states(loaded_states(), facts),
    );

    assert_golden!("apple-silicon-graphics", &payload);
}

#[test]
fn the_golden_payload_of_a_normal_account_is_stable() {
    let payload = payload_of(m5_pro(), FakeSources::new(Ok(unprivileged_window())));

    assert_golden!("apple-silicon-unprivileged", &payload);
}

#[test]
fn the_golden_payload_with_the_system_helper_is_stable() {
    let sources = FakeSources::new(Ok(unprivileged_window())).with_helper(helper_sample());
    let payload = payload_of(m5_pro(), sources);

    assert_golden!("apple-silicon-system-helper", &payload);
}

#[test]
fn the_golden_payload_of_an_intel_mac_is_stable() {
    let intel = Chip::identify(Some("Intel(R) Core(TM) i9-9980HK CPU @ 2.40GHz"), false);
    let payload = payload_of(
        intel,
        FakeSources::new(Err(SourceState::unknown("must not be called"))),
    );

    assert_golden!("apple-silicon-intel", &payload);
}
