use super::{
    figures::{self, Baseline, Figures, ThermalReached, median, time_to_throttle},
    live::Publisher,
    series::{MAX_SERIES_POINTS, Phase, Sample, Series},
    verdict::{duration, verdict},
};
use crate::benchmark::{
    live::{LIVE_WINDOW_POINTS, LiveFile, LivePhase},
    model::{CaseKind, RunMode, Settings, Workload},
    safety::{SensorGroup, StopReason, ThermalSource},
    store::Store,
    tests::tiny_settings,
};

fn sample(phase: Phase, cpu: Option<f64>, celsius: Option<f32>) -> Sample {
    Sample {
        phase,
        cpu,
        memory: None,
        disk: None,
        cpu_celsius: celsius,
        gpu_celsius: None,
        soc_celsius: None,
        thermal_level: None,
        fan_rpm: None,
        other_cpu_percent: None,
    }
}

fn load(values: &[f64]) -> Vec<Sample> {
    values
        .iter()
        .map(|&value| sample(Phase::Load, Some(value), None))
        .collect()
}

fn steady(value: f64, seconds: usize) -> Vec<f64> {
    vec![value; seconds]
}

fn options(values: &[f64]) -> Vec<Option<f64>> {
    values.iter().copied().map(Some).collect()
}

#[test]
fn the_median_ignores_order_and_missing_values() {
    assert_eq!(median([3.0, 1.0, 2.0].into_iter()), Some(2.0));
    assert_eq!(median([4.0, 1.0, 2.0, 3.0].into_iter()), Some(2.5));
    assert_eq!(median([f64::NAN, 5.0].into_iter()), Some(5.0));
    assert_eq!(median(std::iter::empty()), None);
}

#[test]
fn a_steady_speed_never_throttles() {
    let values = options(&steady(100.0, 120));
    assert_eq!(time_to_throttle(&values, 100.0), None);
}

#[test]
fn a_speed_that_drops_for_good_throttles_at_the_second_the_drop_holds() {
    let mut speeds = steady(100.0, 60);
    speeds.extend(steady(70.0, 60));
    let throttle = time_to_throttle(&options(&speeds), 100.0).expect("it throttles");
    assert!((60..=70).contains(&throttle), "{throttle}");
}

#[test]
fn a_dip_that_recovers_is_not_throttling() {
    let mut speeds = steady(100.0, 40);
    speeds.extend(steady(60.0, 15));
    speeds.extend(steady(100.0, 40));
    assert_eq!(time_to_throttle(&options(&speeds), 100.0), None);
}

#[test]
fn a_run_shorter_than_one_window_cannot_throttle() {
    assert_eq!(time_to_throttle(&options(&steady(10.0, 9)), 100.0), None);
    assert_eq!(time_to_throttle(&options(&steady(0.0, 30)), 0.0), None);
}

#[test]
fn burst_and_sustained_speed_come_from_the_start_and_the_end_of_the_load() {
    let mut speeds = steady(100.0, 10);
    speeds.extend(steady(90.0, 30));
    speeds.extend(steady(50.0, 60));
    let figures = figures::compute(&load(&speeds), &[CaseKind::Cpu], Baseline::default());
    let cpu = &figures.workloads[0];
    assert_eq!(cpu.case, CaseKind::Cpu);
    assert_eq!(cpu.unit, "Mops/s");
    assert_eq!(cpu.burst, 100.0);
    assert_eq!(cpu.sustained, 50.0);
    assert_eq!(cpu.sustained_ratio_percent, 50.0);
    assert!(cpu.time_to_throttle_seconds.is_some());
}

#[test]
fn a_workload_without_samples_has_no_figures() {
    let figures = figures::compute(&load(&[1.0; 20]), &[CaseKind::Disk], Baseline::default());
    assert!(figures.workloads.is_empty());
}

fn heated(celsius: f32, fan: Option<u32>, level: Option<u8>, phase: Phase) -> Sample {
    Sample {
        fan_rpm: fan,
        thermal_level: level,
        ..sample(phase, Some(10.0), Some(celsius))
    }
}

#[test]
fn temperature_thermal_state_fan_and_recovery_are_summarised() {
    let mut samples: Vec<Sample> = (0..70)
        .map(|second| {
            let celsius = 50.0 + (second as f32).min(30.0);
            let level = if second > 40 { Some(2) } else { Some(0) };
            heated(celsius, Some(1000 + 50 * second as u32), level, Phase::Load)
        })
        .collect();
    samples.extend(
        [75.0, 62.0, 54.0].map(|celsius| heated(celsius, Some(2000), Some(1), Phase::CoolDown)),
    );
    let baseline = Baseline {
        celsius: Some(50.0),
        fan_rpm: Some(1000),
        thermal_source: Some(ThermalSource::MacosThermalState),
    };
    let figures = figures::compute(&samples, &[CaseKind::Cpu], baseline);
    let temperature = &figures.temperatures[0];
    assert_eq!(temperature.group, SensorGroup::Cpu);
    assert_eq!(temperature.peak_celsius, 80.0);
    assert_eq!(temperature.steady_celsius, 80.0);
    assert_eq!(
        figures.thermal_state_reached,
        Some(ThermalReached {
            source: ThermalSource::MacosThermalState,
            level: 2
        })
    );
    let fan = figures.fan.expect("fans were read");
    assert_eq!((fan.idle_rpm, fan.peak_rpm), (1000, 4450));
    let recovery = figures.recovery.expect("a cool-down was recorded");
    assert!(recovery.recovered);
    assert_eq!(recovery.seconds, 3);
}

#[test]
fn a_machine_that_does_not_cool_down_reports_the_capped_recovery() {
    let mut samples = load(&[10.0; 15]);
    samples.extend((0..4).map(|_| heated(90.0, None, None, Phase::CoolDown)));
    let baseline = Baseline {
        celsius: Some(40.0),
        ..Baseline::default()
    };
    let recovery = figures::compute(&samples, &[CaseKind::Cpu], baseline)
        .recovery
        .unwrap();
    assert!(!recovery.recovered);
    assert_eq!(recovery.seconds, 4);
}

#[test]
fn missing_sensors_leave_the_optional_figures_out() {
    let figures = figures::compute(&load(&[10.0; 20]), &[CaseKind::Cpu], Baseline::default());
    assert!(figures.temperatures.is_empty());
    assert_eq!(figures.thermal_state_reached, None);
    assert_eq!(figures.fan, None);
    assert_eq!(figures.recovery, None);
    assert_eq!(figures.interference, None);
}

#[test]
fn other_processes_loading_the_machine_raise_a_warning() {
    let busy = |percent: f32| Sample {
        other_cpu_percent: Some(percent),
        ..sample(Phase::Load, Some(1.0), None)
    };
    let mostly_busy: Vec<Sample> = (0..10)
        .map(|i| busy(if i < 4 { 50.0 } else { 1.0 }))
        .collect();
    let interference = figures::compute(&mostly_busy, &[CaseKind::Cpu], Baseline::default())
        .interference
        .unwrap();
    assert_eq!(interference.share_percent, 40.0);
    assert!(interference.warning);
    let quiet: Vec<Sample> = (0..10).map(|_| busy(1.0)).collect();
    let quiet = figures::compute(&quiet, &[CaseKind::Cpu], Baseline::default())
        .interference
        .unwrap();
    assert!(!quiet.warning);
}

#[test]
fn a_short_series_keeps_one_point_per_second() {
    let mut samples = load(&[1.0, 2.0, 3.0]);
    samples.push(sample(Phase::CoolDown, None, Some(40.0)));
    let series = Series::from_samples(&samples, &[CaseKind::Cpu], MAX_SERIES_POINTS);
    assert_eq!(
        (series.interval_seconds, series.points, series.load_points),
        (1, 4, 3)
    );
    assert_eq!(
        series.throughput[0].values,
        [Some(1.0), Some(2.0), Some(3.0), None]
    );
    assert_eq!(series.temperature_celsius.len(), 1);
    assert_eq!(series.thermal_level.len(), 4);
}

#[test]
fn a_long_run_is_merged_into_at_most_the_maximum_points() {
    let samples: Vec<Sample> = (0..4000)
        .map(|second| sample(Phase::Load, Some(f64::from(second)), Some(second as f32)))
        .collect();
    let series = Series::from_samples(&samples, &[CaseKind::Cpu], MAX_SERIES_POINTS);
    assert!(series.points as usize <= MAX_SERIES_POINTS);
    assert_eq!(series.interval_seconds, 3);
    assert_eq!(series.points, 1334);
    let first = series.throughput[0].values[0].unwrap();
    assert_eq!(first, 1.0, "throughput merges by mean");
    let temperature = series.temperature_celsius[0].values[0].unwrap();
    assert_eq!(temperature, 2.0, "temperature merges by maximum");
}

#[test]
fn a_series_is_shortened_until_it_fits_the_frame() {
    let samples: Vec<Sample> = (0..1800)
        .map(|second| {
            sample(
                Phase::Load,
                Some(f64::from(second % 97)),
                Some(50.0 + (second % 30) as f32),
            )
        })
        .collect();
    let series = Series::from_samples(&samples, &[CaseKind::Cpu], MAX_SERIES_POINTS);
    let full = serde_json::to_vec(&series).unwrap().len();
    assert!(full > 20_000);
    let fitted = series.fitted(20_000);
    assert!(serde_json::to_vec(&fitted).unwrap().len() <= 20_000);
    assert!(fitted.interval_seconds > series.interval_seconds);
    assert_eq!(fitted.throughput[0].values.len(), fitted.points as usize);
    assert_eq!(series.fitted(usize::MAX), series);
}

fn figures_of(seconds: usize, final_speed: f64) -> Figures {
    let mut speeds = steady(100.0, 10);
    speeds.extend(steady(final_speed, seconds - 10));
    figures::compute(&load(&speeds), &[CaseKind::Cpu], Baseline::default())
}

#[test]
fn the_verdict_is_one_sentence_with_the_throttle_time_and_the_ratio() {
    let throttled = verdict(&figures_of(200, 70.0), None, 200);
    assert!(throttled.starts_with("Throttles after"), "{throttled}");
    assert!(throttled.contains("sustains 70% of burst"), "{throttled}");
    let steady = verdict(&figures_of(100, 100.0), None, 100);
    assert_eq!(steady, "Did not throttle, sustains 100% of burst");
}

#[test]
fn a_run_that_stopped_early_says_why_first() {
    let stopped = verdict(&figures_of(100, 100.0), Some(StopReason::Temperature), 45);
    assert!(
        stopped.starts_with("Stopped after 45 s: a temperature reached its safety limit"),
        "{stopped}"
    );
    let cancelled = verdict(&figures_of(100, 100.0), Some(StopReason::Cancelled), 90);
    assert!(
        cancelled.starts_with("Stopped on request after 1 min 30 s"),
        "{cancelled}"
    );
}

#[test]
fn the_reached_thermal_state_and_interference_are_named() {
    let mut figures = figures_of(100, 100.0);
    figures.thermal_state_reached = Some(ThermalReached {
        source: ThermalSource::MacosThermalState,
        level: 2,
    });
    assert!(verdict(&figures, None, 100).ends_with("reached serious thermal state"));
    figures.thermal_state_reached = Some(ThermalReached {
        source: ThermalSource::MacosThermalState,
        level: 0,
    });
    assert!(!verdict(&figures, None, 100).contains("thermal"));
}

#[test]
fn durations_read_as_minutes_and_seconds() {
    assert_eq!(duration(45), "45 s");
    assert_eq!(duration(120), "2 min");
    assert_eq!(duration(200), "3 min 20 s");
    assert_eq!(duration(0), "0 s");
}

const RUN: &str = "live-run";
const STARTED: &str = "2026-12-21T10:00:00Z";

fn stress_settings(seconds: u32) -> Settings {
    Settings {
        mode: RunMode::Stress,
        duration_seconds: seconds,
        workloads: vec![Workload::Cpu],
        ..tiny_settings()
    }
    .normalized()
}

#[test]
fn the_live_record_names_no_burst_before_the_first_ten_seconds_are_in() {
    let settings = stress_settings(300);
    let file = LiveFile::new(std::path::Path::new("."));
    let publisher = Publisher::new(&file, RUN, STARTED, &settings);
    let report = publisher.report(&load(&steady(100.0, 9)));
    assert!(report.workloads.is_empty());
    assert_eq!(report.elapsed_seconds, 9);
    assert_eq!(report.planned_load_seconds, 300);
    assert_eq!(report.phase, LivePhase::Load);
    assert_eq!(report.window_start_seconds, 0);
    assert_eq!(report.series.points, 9);
}

#[test]
fn the_live_record_carries_the_burst_and_the_throttle_point_found_so_far() {
    let settings = stress_settings(300);
    let file = LiveFile::new(std::path::Path::new("."));
    let publisher = Publisher::new(&file, RUN, STARTED, &settings);
    let mut speeds = steady(100.0, 60);
    speeds.extend(steady(70.0, 60));
    let report = publisher.report(&load(&speeds));
    let workload = &report.workloads[0];
    assert_eq!(workload.case, CaseKind::Cpu);
    assert_eq!(workload.unit, "Mops/s");
    assert_eq!(workload.burst, 100.0);
    assert!((60..=70).contains(&workload.time_to_throttle_seconds.unwrap()));
    let steady_report = publisher.report(&load(&steady(100.0, 60)));
    assert_eq!(steady_report.workloads[0].time_to_throttle_seconds, None);
}

#[test]
fn the_live_record_keeps_only_the_last_window_of_seconds() {
    let settings = stress_settings(900);
    let file = LiveFile::new(std::path::Path::new("."));
    let publisher = Publisher::new(&file, RUN, STARTED, &settings);
    let report = publisher.report(&load(&steady(100.0, 400)));
    assert_eq!(report.elapsed_seconds, 400);
    assert_eq!(report.window_start_seconds, 400 - LIVE_WINDOW_POINTS as u32);
    assert_eq!(report.series.points as usize, LIVE_WINDOW_POINTS);
    assert_eq!(report.series.interval_seconds, 1);
    assert_eq!(report.series.throughput[0].values.len(), LIVE_WINDOW_POINTS);
    assert_eq!(report.workloads[0].burst, 100.0);
}

#[test]
fn the_live_record_names_the_cool_down_phase_and_rounds_the_throughput() {
    let settings = stress_settings(300);
    let file = LiveFile::new(std::path::Path::new("."));
    let publisher = Publisher::new(&file, RUN, STARTED, &settings);
    let mut samples = load(&steady(123.456_789, 12));
    samples.push(sample(Phase::CoolDown, None, Some(50.0)));
    let report = publisher.report(&samples);
    assert_eq!(report.phase, LivePhase::CoolDown);
    assert_eq!(report.series.load_points, 12);
    assert_eq!(report.series.throughput[0].values[0], Some(123.5));
    assert_eq!(report.series.throughput[0].values[12], None);
}

#[test]
fn the_record_is_written_on_every_second_sample_and_removed_with_the_file() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let settings = stress_settings(300);
    let file = store.live_file();
    let publisher = Publisher::new(&file, RUN, STARTED, &settings);
    publisher.publish(&load(&steady(100.0, 1)));
    assert_eq!(store.live(), None);
    publisher.publish(&load(&steady(100.0, 2)));
    let written = store.live().expect("a record after two seconds");
    assert_eq!(written.run_id, RUN);
    assert_eq!(written.elapsed_seconds, 2);
    drop(file);
    assert_eq!(store.live(), None);
}

#[test]
fn a_full_live_window_of_every_signal_stays_far_below_the_section_limit() {
    let settings = Settings {
        workloads: vec![Workload::Cpu, Workload::Memory, Workload::Disk],
        ..stress_settings(900)
    }
    .normalized();
    let file = LiveFile::new(std::path::Path::new("."));
    let publisher = Publisher::new(&file, RUN, STARTED, &settings);
    let samples: Vec<Sample> = (0..900_u32)
        .map(|second| Sample {
            phase: Phase::Load,
            cpu: Some(1_234.567_891 + f64::from(second) / 7.0),
            memory: Some(20_345.678_912 - f64::from(second) / 3.0),
            disk: Some(2_345.678_912 + f64::from(second) / 11.0),
            cpu_celsius: Some(71.234_56),
            gpu_celsius: Some(64.123_45),
            soc_celsius: Some(68.987_65),
            thermal_level: Some(1),
            fan_rpm: Some(4321),
            other_cpu_percent: Some(3.456_78),
        })
        .collect();
    let bytes = serde_json::to_vec(&publisher.report(&samples))
        .unwrap()
        .len();
    assert!(bytes < 32 * 1024, "{bytes}");
}
