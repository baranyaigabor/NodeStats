use super::*;
use crate::hardware::apple_silicon::energy::{
    CPU_NEEDS_HELPER, Channel, ENERGY_GROUP, Window, summarize,
};
use std::time::Duration;

fn channel(name: &str, unit: &str, value: i64) -> Channel {
    Channel {
        group: ENERGY_GROUP.to_owned(),
        name: name.to_owned(),
        unit: unit.to_owned(),
        value,
    }
}

/// IOReport on an M5 Pro, macOS 27.2: only the GPU counter advances.
fn withheld() -> ChipEnergy {
    summarize(&Window {
        channels: vec![
            channel("CPU Energy", "mJ", 0),
            channel("GPU Energy", "nJ", 241_000_000),
            channel("ANE0", "mJ", 0),
            channel("DRAM0", "mJ", 0),
        ],
        elapsed: Duration::from_secs(1),
    })
}

/// The figures `powermetrics` printed on the same Mac under load.
fn loaded_sample() -> PowerSample {
    PowerSample {
        cpu_watts: Some(31.764),
        gpu_watts: Some(0.242),
        ane_watts: Some(0.0),
        window_ms: Some(1004),
        clusters: vec![
            ClusterClock {
                name: "E-Cluster".to_owned(),
                mhz: 1260.0,
            },
            ClusterClock {
                name: "P0-Cluster".to_owned(),
                mhz: 4056.0,
            },
        ],
        average_mhz: Some(3447.6),
        thermal_pressure: Some(ThermalPressure::Nominal),
        gpu_clocks: Vec::new(),
    }
}

#[test]
fn a_fresh_sample_supplies_cpu_and_ane_and_keeps_the_ioreport_gpu() {
    let energy = merge(Some(withheld()), &Helper::Fresh(loaded_sample())).unwrap();

    assert_eq!(
        energy.cpu,
        DomainReading::measured(31.764, EnergySource::Powermetrics)
    );
    assert_eq!(
        energy.ane,
        DomainReading::measured(0.0, EnergySource::Powermetrics)
    );
    assert_eq!(energy.gpu.watts, Some(0.241));
    assert_eq!(energy.gpu.source, Some(EnergySource::Ioreport));
    assert_eq!(energy.dram.status, SourceStatus::Unsupported);
    assert_eq!(energy.dram.reason.as_deref(), Some(DRAM_NOT_REPORTED));
    assert_eq!(energy.combined_watts, Some(32.005));
    assert_eq!(energy.window_ms, 1000);
    assert_eq!(
        energy.state().reason.as_deref(),
        Some("no reading for: dram")
    );
}

#[test]
fn the_powermetrics_gpu_fills_in_when_ioreport_has_none() {
    let mut ioreport = withheld();
    ioreport.gpu = DomainReading::without_value(SourceState::unknown("withheld"));

    let energy = merge(Some(ioreport), &Helper::Fresh(loaded_sample())).unwrap();

    assert_eq!(
        energy.gpu,
        DomainReading::measured(0.242, EnergySource::Powermetrics)
    );
    assert_eq!(energy.combined_watts, Some(32.006));
}

#[test]
fn a_fresh_sample_alone_makes_a_reading_when_ioreport_failed() {
    let energy = merge(None, &Helper::Fresh(loaded_sample())).unwrap();

    assert_eq!(energy.window_ms, 1004);
    assert_eq!(energy.cpu.watts, Some(31.764));
    assert_eq!(energy.gpu.source, Some(EnergySource::Powermetrics));
    assert_eq!(energy.dram.status, SourceStatus::Unsupported);
    assert_eq!(energy.combined_watts, Some(32.006));
}

#[test]
fn an_implausible_or_missing_cpu_figure_is_never_a_number() {
    for cpu_watts in [None, Some(f64::NAN), Some(-1.0), Some(9_000.0)] {
        let sample = PowerSample {
            cpu_watts,
            ..loaded_sample()
        };

        let energy = merge(Some(withheld()), &Helper::Fresh(sample)).unwrap();

        assert_eq!(energy.cpu.status, SourceStatus::Unknown, "{cpu_watts:?}");
        assert_eq!(energy.cpu.watts, None);
        assert_eq!(energy.combined_watts, None);
    }
}

#[test]
fn without_the_helper_the_cpu_points_at_it_and_dram_is_not_reported() {
    let energy = merge(Some(withheld()), &Helper::Missing).unwrap();

    assert_eq!(energy.cpu.status, SourceStatus::Denied);
    assert_eq!(energy.cpu.reason.as_deref(), Some(CPU_NEEDS_HELPER));
    assert_eq!(energy.dram.status, SourceStatus::Unsupported);
    assert_eq!(energy.ane.status, SourceStatus::Unknown);
    assert_eq!(energy.combined_watts, None);
    assert_eq!(merge(None, &Helper::Missing), None);
}

#[test]
fn a_helper_that_stopped_reporting_says_so_on_the_cpu() {
    let helper = Helper::NotReporting("its output file is older than 15 seconds");

    let energy = merge(Some(withheld()), &helper).unwrap();

    assert_eq!(energy.cpu.status, SourceStatus::Denied);
    assert_eq!(energy.cpu.reason.as_deref(), Some(CPU_HELPER_NOT_REPORTING));
    assert_eq!(energy.dram.status, SourceStatus::Unsupported);
    let state = helper.state();
    assert_eq!(state.status, SourceStatus::Unknown);
    assert!(
        state
            .reason
            .unwrap()
            .contains("installed but not reporting")
    );
}

#[test]
fn the_helper_states_name_what_is_missing() {
    assert_eq!(Helper::Missing.state().status, SourceStatus::Unsupported);
    assert_eq!(Helper::Fresh(loaded_sample()).state(), SourceState::ok());
    for reason in [
        CPU_HELPER_NOT_REPORTING,
        CPU_NEEDS_HELPER,
        DRAM_NOT_REPORTED,
    ] {
        assert!(reason.chars().count() <= 160, "{reason}");
    }
}

#[test]
fn a_sample_without_power_figures_leaves_the_energy_reading_alone() {
    let sample = PowerSample {
        thermal_pressure: Some(ThermalPressure::Heavy),
        ..PowerSample::default()
    };
    let helper = Helper::Fresh(sample);

    let energy = merge(Some(withheld()), &helper).unwrap();

    assert_eq!(energy, withheld());
    assert_eq!(helper.thermal_pressure(), Some(ThermalPressure::Heavy));
    assert_eq!(Helper::Missing.thermal_pressure(), None);
}

#[test]
fn the_metrics_carry_chip_power_cluster_clocks_and_the_average_clock() {
    let metrics = metrics(&loaded_sample());
    let by_key: std::collections::BTreeMap<&str, (Option<f64>, &str, &str)> = metrics
        .iter()
        .map(|metric| {
            (
                metric.key.as_str(),
                (metric.value, metric.unit, metric.label.as_str()),
            )
        })
        .collect();

    assert_eq!(
        by_key[format!("power.soc.{}", id("CPU Power")).as_str()].0,
        Some(31.764)
    );
    assert_eq!(
        by_key[format!("power.soc.{}", id("Combined Power (CPU + GPU + ANE)")).as_str()].0,
        Some(32.006)
    );
    assert_eq!(
        by_key["cpu.frequency.e_cluster"],
        (Some(1260.0), "MHz", "E-Cluster clock")
    );
    assert_eq!(by_key["cpu.frequency.p0_cluster"].0, Some(4056.0));
    assert_eq!(
        by_key["cpu.frequency.average"],
        (Some(3448.0), "MHz", "Average CPU clock")
    );
    assert!(metrics.iter().all(|metric| metric.scope == "host chip"));
}

#[test]
fn missing_figures_are_left_out_of_the_metrics_instead_of_zero() {
    let sample = PowerSample {
        cpu_watts: Some(2.0),
        clusters: vec![
            ClusterClock {
                name: "0".to_owned(),
                mhz: 900.0,
            },
            ClusterClock {
                name: "!!".to_owned(),
                mhz: 900.0,
            },
        ],
        ..PowerSample::default()
    };

    let keys: Vec<String> = metrics(&sample)
        .into_iter()
        .map(|metric| metric.key)
        .collect();

    assert_eq!(keys, [format!("power.soc.{}", id("CPU Power"))]);
}

#[test]
fn a_cluster_name_becomes_a_stable_key() {
    assert_eq!(cluster_key("P0-Cluster"), "p0_cluster");
    assert_eq!(cluster_key("E-Cluster"), "e_cluster");
    assert_eq!(cluster_key("  Super  Core!"), "super_core");
    assert_eq!(cluster_key("---"), "");
}

#[test]
fn the_average_clock_weights_each_core_by_its_active_time() {
    let core = |mhz, active| Core {
        mhz: Some(mhz),
        active,
    };

    assert_eq!(
        weighted_mhz(&[core(1000.0, Some(0.75)), core(3000.0, Some(0.25))]),
        Some(1500.0)
    );
    assert_eq!(
        weighted_mhz(&[core(1000.0, Some(0.0)), core(3000.0, Some(0.0))]),
        Some(2000.0)
    );
    assert_eq!(
        weighted_mhz(&[core(1000.0, None), core(f64::NAN, Some(1.0))]),
        Some(1000.0)
    );
    assert_eq!(weighted_mhz(&[]), None);
    assert_eq!(cluster_mhz(Some(4056.0), &[]), Some(4056.0));
    assert_eq!(
        cluster_mhz(Some(0.0), &[core(2000.0, Some(1.0))]),
        Some(2000.0)
    );
    assert_eq!(active_share(Some(0.25), Some(0.9)), Some(0.75));
    assert_eq!(active_share(None, Some(0.5)), Some(0.5));
    assert_eq!(active_share(Some(1.5), None), None);
    assert_eq!(active_share(None, None), None);
}

#[test]
fn thermal_pressure_names_are_read_and_an_unknown_one_is_dropped() {
    assert_eq!(
        ThermalPressure::parse("Nominal"),
        Some(ThermalPressure::Nominal)
    );
    assert_eq!(
        ThermalPressure::parse(" heavy "),
        Some(ThermalPressure::Heavy)
    );
    assert_eq!(
        ThermalPressure::parse("Trapping"),
        Some(ThermalPressure::Trapping)
    );
    assert_eq!(ThermalPressure::parse("Mystery"), None);
    assert_eq!(
        serde_json::to_value(ThermalPressure::Moderate).unwrap(),
        "moderate"
    );
}

#[cfg(target_os = "macos")]
mod file {
    use super::super::*;
    use std::{
        fs::{self, File},
        path::Path,
        time::{Duration, SystemTime},
    };

    const M5_PRO_LOADED: &[u8] = include_bytes!("fixtures/m5-pro-loaded.plist");
    const TOP_LEVEL: &[u8] = include_bytes!("fixtures/top-level-integers-reconstructed.plist");
    const NO_POWER: &[u8] = include_bytes!("fixtures/no-power-reconstructed.plist");

    #[test]
    fn the_m5_pro_sample_reads_as_watts_despite_the_trailing_nul() {
        assert_eq!(M5_PRO_LOADED.last(), Some(&0));

        let sample = parse(M5_PRO_LOADED).unwrap();

        assert_eq!(sample.cpu_watts, Some(31.764));
        assert_eq!(sample.gpu_watts, Some(0.242));
        assert_eq!(sample.ane_watts, Some(0.0));
        assert_eq!(sample.window_ms, Some(1004));
        assert_eq!(sample.thermal_pressure, Some(ThermalPressure::Nominal));
        let clusters: Vec<(&str, f64)> = sample
            .clusters
            .iter()
            .map(|cluster| (cluster.name.as_str(), cluster.mhz))
            .collect();
        assert_eq!(
            clusters,
            [
                ("E-Cluster", 1260.0),
                ("P0-Cluster", 4056.0),
                ("P1-Cluster", 3378.0)
            ]
        );
        assert!((sample.average_mhz.unwrap() - 3447.6).abs() < 1e-9);
    }

    #[test]
    fn clusters_and_thermal_pressure_alone_make_a_sample_and_bad_entries_are_skipped() {
        let plist = br#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>thermal_pressure</key><string>Heavy</string>
<key>processor</key><dict><key>clusters</key><array>
<dict><key>freq_hz</key><real>1000000000</real></dict>
<dict><key>name</key><string>E-Cluster</string><key>cpus</key><array>
<dict><key>freq_hz</key><integer>900000000</integer><key>idle_ratio</key><real>1</real></dict>
<dict><key>freq_hz</key><integer>1100000000</integer><key>idle_ratio</key><real>1</real></dict>
</array></dict>
<string>not a cluster</string>
</array></dict>
</dict></plist>"#;

        let sample = parse(plist).unwrap();

        assert_eq!(sample.cpu_watts, None);
        assert_eq!(sample.thermal_pressure, Some(ThermalPressure::Heavy));
        assert_eq!(
            sample.clusters,
            [ClusterClock {
                name: "E-Cluster".to_owned(),
                mhz: 1000.0
            }]
        );
        assert_eq!(sample.average_mhz, Some(1000.0));
    }

    #[test]
    fn figures_at_the_top_level_and_as_integers_are_accepted() {
        let sample = parse(TOP_LEVEL).unwrap();

        assert_eq!(sample.cpu_watts, Some(1.82));
        assert_eq!(sample.gpu_watts, Some(0.035));
        assert_eq!(sample.ane_watts, Some(0.0125));
        assert_eq!(sample.window_ms, Some(1000));
    }

    #[test]
    fn a_plist_without_power_figures_or_a_broken_file_is_not_a_sample() {
        assert_eq!(parse(NO_POWER), None);
        assert_eq!(parse(b""), None);
        assert_eq!(parse(b"\0\0\0"), None);
        assert_eq!(parse(b"CPU Power: 31764 mW"), None);
        assert_eq!(parse(&M5_PRO_LOADED[..M5_PRO_LOADED.len() / 2]), None);
    }

    #[test]
    fn a_missing_file_means_the_helper_is_not_installed() {
        let directory = tempfile::tempdir().unwrap();

        let helper = read(&directory.path().join("power.plist"), SystemTime::now());

        assert_eq!(helper, Helper::Missing);
    }

    #[test]
    fn a_current_file_is_fresh_and_an_old_one_is_not_reporting() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("power.plist");
        fs::write(&path, M5_PRO_LOADED).unwrap();
        let written = path.metadata().unwrap().modified().unwrap();

        assert!(matches!(read(&path, written), Helper::Fresh(_)));
        assert!(matches!(
            read(&path, written + Duration::from_secs(14)),
            Helper::Fresh(_)
        ));
        assert!(matches!(
            read(&path, written - Duration::from_secs(5)),
            Helper::Fresh(_)
        ));
        assert_eq!(
            read(&path, written + Duration::from_secs(16)),
            Helper::NotReporting("its output file is older than 15 seconds")
        );
    }

    #[test]
    fn an_oversized_or_foreign_file_is_not_reporting() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("power.plist");
        File::create(&path)
            .unwrap()
            .set_len(MAX_FILE_BYTES + 1)
            .unwrap();
        assert_eq!(
            read(&path, SystemTime::now()),
            Helper::NotReporting("its output file is too large")
        );

        fs::write(&path, b"not a plist").unwrap();
        assert_eq!(
            read(&path, SystemTime::now()),
            Helper::NotReporting("its output file is not a powermetrics sample")
        );

        assert_eq!(
            read(directory.path(), SystemTime::now()),
            Helper::NotReporting("its output is not a file")
        );
    }

    #[test]
    fn the_helper_file_is_a_fixed_absolute_path() {
        assert!(Path::new(HELPER_FILE).is_absolute());
        assert_eq!(
            HELPER_FILE,
            "/Library/Application Support/NodeStats Helper/power.plist"
        );
    }
}
