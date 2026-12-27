use super::*;
use serde_json::json;

const ONE_SECOND: Duration = Duration::from_secs(1);

const M5_PRO_IDLE: &str = include_str!("fixtures/m5-pro-unprivileged-idle.tsv");
const M5_PRO_LOADED: &str = include_str!("fixtures/m5-pro-unprivileged-loaded.tsv");
const M5_PRO_PRIVILEGED: &str = include_str!("fixtures/m5-pro-privileged-reconstructed.tsv");
const M1: &str = include_str!("fixtures/m1-reconstructed.tsv");
const M2_MAX: &str = include_str!("fixtures/m2-max-reconstructed.tsv");
const M3_PRO: &str = include_str!("fixtures/m3-pro-reconstructed.tsv");
const M4: &str = include_str!("fixtures/m4-reconstructed.tsv");
const M1_ULTRA: &str = include_str!("fixtures/m1-ultra-reconstructed.tsv");
const TOTALS_AND_DIES: &str = include_str!("fixtures/totals-and-dies-reconstructed.tsv");
const RENAMED: &str = include_str!("fixtures/renamed-channels-reconstructed.tsv");
const UNKNOWN_UNIT: &str = include_str!("fixtures/unknown-unit-reconstructed.tsv");

fn window(dump: &str, elapsed: Duration) -> Window {
    let channels = dump
        .lines()
        .map(|line| {
            let columns: Vec<&str> = line.split('\t').collect();
            Channel {
                group: columns[0].to_owned(),
                name: columns[1].to_owned(),
                unit: columns[2].to_owned(),
                value: columns[3].parse().unwrap(),
            }
        })
        .collect();
    Window { channels, elapsed }
}

fn summary(dump: &str) -> ChipEnergy {
    summarize(&window(dump, ONE_SECOND))
}

fn channel(name: &str, unit: &str, value: i64) -> Channel {
    Channel {
        group: ENERGY_GROUP.to_owned(),
        name: name.to_owned(),
        unit: unit.to_owned(),
        value,
    }
}

fn single(channels: Vec<Channel>, elapsed: Duration) -> ChipEnergy {
    summarize(&Window { channels, elapsed })
}

fn watts(reading: &DomainReading) -> Option<f64> {
    reading.watts
}

#[test]
fn a_base_m1_reports_every_domain_in_millijoules() {
    let energy = summary(M1);

    assert_eq!(watts(&energy.cpu), Some(2.04));
    assert_eq!(watts(&energy.gpu), Some(0.185));
    assert_eq!(watts(&energy.ane), Some(0.0));
    assert_eq!(watts(&energy.dram), Some(0.62));
    assert_eq!(energy.combined_watts, Some(2.225));
    assert_eq!(energy.state(), SourceState::ok());
}

#[test]
fn an_m2_max_reports_a_small_real_ane_value() {
    let energy = summary(M2_MAX);

    assert_eq!(watts(&energy.cpu), Some(3.26));
    assert_eq!(watts(&energy.gpu), Some(1.47));
    assert_eq!(watts(&energy.ane), Some(0.012));
    assert_eq!(watts(&energy.dram), Some(0.91));
    assert_eq!(energy.combined_watts, Some(4.742));
}

#[test]
fn an_m3_pro_gpu_counter_in_microjoules_is_converted() {
    let energy = summary(M3_PRO);

    assert_eq!(watts(&energy.gpu), Some(0.41));
    assert_eq!(watts(&energy.cpu), Some(2.78));
    assert_eq!(watts(&energy.dram), Some(0.88));
}

#[test]
fn an_m4_gpu_counter_in_nanojoules_is_converted() {
    let energy = summary(M4);

    assert_eq!(watts(&energy.gpu), Some(0.305));
    assert_eq!(watts(&energy.ane), Some(0.055));
    assert_eq!(energy.combined_watts, Some(2.31));
}

#[test]
fn an_ultra_adds_up_the_energy_of_both_dies() {
    let energy = summary(M1_ULTRA);

    assert_eq!(watts(&energy.cpu), Some(8.0));
    assert_eq!(watts(&energy.gpu), Some(5.0));
    assert_eq!(watts(&energy.ane), Some(0.0));
    assert_eq!(watts(&energy.dram), Some(2.5));
    assert_eq!(energy.combined_watts, Some(13.0));
}

#[test]
fn a_reported_total_wins_over_the_dies_so_nothing_is_counted_twice() {
    let energy = summary(TOTALS_AND_DIES);

    assert_eq!(watts(&energy.cpu), Some(8.0));
}

#[test]
fn a_privileged_m5_pro_reports_the_cpu_and_dram_domains() {
    let energy = summary(M5_PRO_PRIVILEGED);

    assert_eq!(watts(&energy.cpu), Some(5.12));
    assert_eq!(watts(&energy.gpu), Some(0.053));
    assert_eq!(watts(&energy.ane), Some(0.0));
    assert_eq!(watts(&energy.dram), Some(0.48));
    assert_eq!(energy.combined_watts, Some(5.173));
    assert_eq!(energy.state(), SourceState::ok());
}

#[test]
fn an_unprivileged_m5_pro_marks_the_withheld_counters_instead_of_reporting_zero_watts() {
    let energy = summary(M5_PRO_IDLE);

    assert_eq!(energy.cpu.status, SourceStatus::Denied);
    assert_eq!(energy.cpu.watts, None);
    assert_eq!(energy.cpu.reason.as_deref(), Some(CPU_NEEDS_HELPER));
    assert_eq!(energy.dram.status, SourceStatus::Unsupported);
    assert_eq!(energy.dram.reason.as_deref(), Some(DRAM_NOT_REPORTED));
    assert_eq!(energy.gpu.status, SourceStatus::Ok);
    assert_eq!(watts(&energy.gpu), Some(0.053));
    assert_eq!(energy.ane.status, SourceStatus::Unknown);
    assert_eq!(energy.ane.watts, None);
    assert_eq!(energy.combined_watts, None);
}

#[test]
fn the_withheld_counters_stay_withheld_under_a_real_cpu_load() {
    let energy = summary(M5_PRO_LOADED);

    assert_eq!(energy.cpu.status, SourceStatus::Denied);
    assert_eq!(watts(&energy.gpu), Some(0.009));
    let state = energy.state();
    assert_eq!(state.status, SourceStatus::Ok);
    assert_eq!(
        state.reason.as_deref(),
        Some("no reading for: cpu, ane, dram")
    );
}

#[test]
fn a_zero_gpu_or_ane_reading_is_real_while_the_always_powered_counters_advance() {
    let energy = single(
        vec![
            channel("CPU Energy", "mJ", 900),
            channel("GPU Energy", "mJ", 0),
            channel("ANE0", "mJ", 0),
            channel("DRAM0", "mJ", 300),
        ],
        ONE_SECOND,
    );

    assert_eq!(
        energy.gpu,
        DomainReading::measured(0.0, EnergySource::Ioreport)
    );
    assert_eq!(
        energy.ane,
        DomainReading::measured(0.0, EnergySource::Ioreport)
    );
}

#[test]
fn renamed_channels_make_every_domain_unsupported_and_never_produce_numbers() {
    let energy = summary(RENAMED);

    for reading in [&energy.cpu, &energy.gpu, &energy.ane, &energy.dram] {
        assert_eq!(reading.status, SourceStatus::Unsupported);
        assert_eq!(reading.watts, None);
    }
    assert_eq!(energy.state().status, SourceStatus::Unsupported);
    assert_eq!(energy.combined_watts, None);
}

#[test]
fn an_unrecognised_unit_makes_only_that_domain_unsupported() {
    let energy = summary(UNKNOWN_UNIT);

    assert_eq!(energy.gpu.status, SourceStatus::Unsupported);
    assert!(energy.gpu.reason.as_deref().unwrap().contains("cJ"));
    assert_eq!(watts(&energy.cpu), Some(2.04));
    assert_eq!(energy.combined_watts, None);
    assert_eq!(
        energy.state().reason.as_deref(),
        Some("no reading for: gpu")
    );
}

#[test]
fn channels_of_other_groups_are_ignored() {
    let mut foreign = channel("CPU Energy", "mJ", 5000);
    foreign.group = "CPU Stats".to_owned();

    let energy = single(vec![foreign], ONE_SECOND);

    assert_eq!(energy.cpu.status, SourceStatus::Unsupported);
}

#[test]
fn the_power_follows_the_length_of_the_window() {
    let energy = summarize(&window(M1, Duration::from_secs(2)));

    assert_eq!(watts(&energy.cpu), Some(1.02));
    assert_eq!(energy.window_ms, 2000);
}

#[test]
fn a_window_that_is_too_short_reports_nothing() {
    let energy = summarize(&window(M1, Duration::from_millis(10)));

    assert_eq!(energy.cpu.status, SourceStatus::Unknown);
    assert_eq!(energy.state().status, SourceStatus::Unknown);
}

#[test]
fn a_zero_over_a_short_window_is_not_yet_proof_of_a_withheld_counter() {
    let energy = single(
        vec![channel("CPU Energy", "mJ", 0), channel("DRAM0", "mJ", 0)],
        Duration::from_millis(100),
    );

    assert_eq!(
        energy.cpu,
        DomainReading::measured(0.0, EnergySource::Ioreport)
    );
}

#[test]
fn a_counter_that_went_backwards_is_unknown() {
    let energy = single(vec![channel("CPU Energy", "mJ", -5)], ONE_SECOND);

    assert_eq!(energy.cpu.status, SourceStatus::Unknown);
}

#[test]
fn an_implausible_power_is_unknown_instead_of_a_wrong_number() {
    let energy = single(vec![channel("CPU Energy", "mJ", 700_000)], ONE_SECOND);

    assert_eq!(energy.cpu.status, SourceStatus::Unknown);
    assert_eq!(energy.cpu.watts, None);
}

#[test]
fn the_state_is_denied_when_every_domain_is_withheld_or_missing() {
    let energy = single(
        vec![channel("CPU Energy", "mJ", 0), channel("DRAM0", "mJ", 0)],
        ONE_SECOND,
    );

    assert_eq!(energy.state().status, SourceStatus::Denied);
}

#[test]
fn serialization_names_the_domains_and_leaves_out_missing_numbers() {
    let json = serde_json::to_value(summary(M1)).unwrap();

    assert_eq!(
        json,
        json!({
            "windowMs": 1000,
            "cpu": { "status": "ok", "watts": 2.04, "source": "ioreport" },
            "gpu": { "status": "ok", "watts": 0.185, "source": "ioreport" },
            "ane": { "status": "ok", "watts": 0.0, "source": "ioreport" },
            "dram": { "status": "ok", "watts": 0.62, "source": "ioreport" },
            "combinedWatts": 2.225
        })
    );
    let withheld = serde_json::to_value(summary(M5_PRO_IDLE)).unwrap();
    assert!(withheld["cpu"].get("watts").is_none());
    assert_eq!(withheld["cpu"]["status"], "denied");
    assert!(withheld.get("combinedWatts").is_none());
}

#[test]
fn only_the_channels_of_the_four_domains_are_tracked() {
    for tracked in [
        "CPU Energy",
        "GPU Energy",
        "ANE",
        "ANE0",
        "DRAM",
        "DRAM0",
        "DIE_1_CPU Energy",
    ] {
        assert!(is_tracked(tracked), "{tracked}");
    }
    for ignored in [
        "MCPU0_0",
        "GPU0",
        "DCS0",
        "ANE_SRAM",
        "DRAMX",
        "DIE__CPU Energy",
        "apciec0 Energy",
    ] {
        assert!(!is_tracked(ignored), "{ignored}");
    }
}
