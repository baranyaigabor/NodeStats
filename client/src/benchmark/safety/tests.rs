use super::*;
use std::time::{Duration, Instant};

const GIB: u64 = 1 << 30;

fn limits() -> SafetyLimits {
    SafetyLimits {
        temperature_celsius: 95.0,
        allow_on_battery: false,
        reserved_memory_bytes: GIB,
        reserved_disk_bytes: Some(GIB),
    }
}

fn calm() -> Readings {
    Readings {
        available_memory: Some(8 * GIB),
        free_disk: Some(100 * GIB),
        on_battery: Some(false),
        channel_alive: Some(true),
        ..Readings::default()
    }
}

fn sensor(group: SensorGroup, celsius: f32, critical: Option<f32>) -> TemperatureReading {
    TemperatureReading {
        group,
        celsius,
        critical,
    }
}

fn with(change: impl FnOnce(&mut Readings)) -> Readings {
    let mut readings = calm();
    change(&mut readings);
    readings
}

fn decide(limits: SafetyLimits, readings: &Readings) -> Option<StopReason> {
    Guard::new(limits).evaluate(Instant::now(), readings)
}

#[test]
fn a_calm_machine_may_go_on() {
    assert_eq!(decide(limits(), &calm()), None);
    assert_eq!(decide(limits(), &Readings::default()), None);
}

#[test]
fn a_processor_at_the_limit_stops_the_run() {
    let hot = with(|r| r.temperatures = vec![sensor(SensorGroup::Cpu, 95.0, None)]);
    assert_eq!(decide(limits(), &hot), Some(StopReason::Temperature));
    let warm = with(|r| r.temperatures = vec![sensor(SensorGroup::Cpu, 94.9, None)]);
    assert_eq!(decide(limits(), &warm), None);
    let soc = with(|r| r.temperatures = vec![sensor(SensorGroup::Soc, 99.0, None)]);
    assert_eq!(decide(limits(), &soc), Some(StopReason::Temperature));
}

#[test]
fn the_platform_critical_temperature_lowers_the_limit_by_five_degrees() {
    let near = with(|r| r.temperatures = vec![sensor(SensorGroup::Cpu, 85.0, Some(90.0))]);
    assert_eq!(decide(limits(), &near), Some(StopReason::Temperature));
    let below = with(|r| r.temperatures = vec![sensor(SensorGroup::Cpu, 84.9, Some(90.0))]);
    assert_eq!(decide(limits(), &below), None);
    let high_critical =
        with(|r| r.temperatures = vec![sensor(SensorGroup::Cpu, 95.0, Some(120.0))]);
    assert_eq!(
        decide(limits(), &high_critical),
        Some(StopReason::Temperature)
    );
}

#[test]
fn a_hot_graphics_chip_alone_does_not_stop_the_run() {
    let gpu = with(|r| r.temperatures = vec![sensor(SensorGroup::Gpu, 110.0, None)]);
    assert_eq!(decide(limits(), &gpu), None);
}

#[test]
fn only_the_macos_critical_thermal_state_stops_the_run() {
    let critical = |source, level| with(|r| r.thermal = Some(ThermalState { source, level }));
    assert_eq!(
        decide(limits(), &critical(ThermalSource::MacosThermalState, 3)),
        Some(StopReason::ThermalCritical)
    );
    assert_eq!(
        decide(limits(), &critical(ThermalSource::MacosThermalState, 2)),
        None
    );
    assert_eq!(
        decide(limits(), &critical(ThermalSource::LinuxThrottleCounter, 3)),
        None
    );
}

#[test]
fn a_battery_stops_the_run_unless_it_is_allowed() {
    let battery = with(|r| r.on_battery = Some(true));
    assert_eq!(decide(limits(), &battery), Some(StopReason::OnBattery));
    let allowed = SafetyLimits {
        allow_on_battery: true,
        ..limits()
    };
    assert_eq!(decide(allowed, &battery), None);
    assert_eq!(decide(limits(), &with(|r| r.on_battery = None)), None);
}

#[test]
fn a_low_processor_speed_stops_the_run_only_after_thirty_seconds() {
    let mut guard = Guard::new(limits());
    let slow = with(|r| r.speed_limit_percent = Some(39));
    let start = Instant::now();
    assert_eq!(guard.evaluate(start, &slow), None);
    assert_eq!(guard.evaluate(start + Duration::from_secs(29), &slow), None);
    assert_eq!(
        guard.evaluate(start + Duration::from_secs(30), &slow),
        Some(StopReason::SpeedLimit)
    );
}

#[test]
fn a_recovered_processor_speed_restarts_the_grace_period() {
    let mut guard = Guard::new(limits());
    let slow = with(|r| r.speed_limit_percent = Some(10));
    let fine = with(|r| r.speed_limit_percent = Some(40));
    let start = Instant::now();
    assert_eq!(guard.evaluate(start, &slow), None);
    assert_eq!(guard.evaluate(start + Duration::from_secs(20), &fine), None);
    assert_eq!(guard.evaluate(start + Duration::from_secs(25), &slow), None);
    assert_eq!(guard.evaluate(start + Duration::from_secs(50), &slow), None);
    assert_eq!(
        guard.evaluate(start + Duration::from_secs(55), &slow),
        Some(StopReason::SpeedLimit)
    );
}

#[test]
fn little_memory_or_disk_space_stops_the_run() {
    let memory = with(|r| r.available_memory = Some(GIB - 1));
    assert_eq!(decide(limits(), &memory), Some(StopReason::LowMemory));
    let disk = with(|r| r.free_disk = Some(GIB - 1));
    assert_eq!(decide(limits(), &disk), Some(StopReason::LowDisk));
    let no_disk_test = SafetyLimits {
        reserved_disk_bytes: None,
        ..limits()
    };
    assert_eq!(decide(no_disk_test, &disk), None);
}

#[test]
fn a_lost_channel_stops_the_run_before_anything_else() {
    let everything = with(|r| {
        r.channel_alive = Some(false);
        r.on_battery = Some(true);
        r.temperatures = vec![sensor(SensorGroup::Cpu, 99.0, None)];
    });
    assert_eq!(decide(limits(), &everything), Some(StopReason::ChannelLost));
}

#[test]
fn the_reasons_have_distinct_failure_codes_and_only_the_safety_ones_are_safety_stops() {
    let reasons = [
        StopReason::Temperature,
        StopReason::ThermalCritical,
        StopReason::SpeedLimit,
        StopReason::OnBattery,
        StopReason::LowMemory,
        StopReason::LowDisk,
        StopReason::ChannelLost,
    ];
    let mut codes: Vec<_> = reasons.iter().map(|reason| reason.failure_code()).collect();
    codes.sort_unstable();
    codes.dedup();
    assert_eq!(codes.len(), reasons.len());
    assert!(
        reasons
            .iter()
            .all(|reason| reason.is_safety() && !reason.message().is_empty())
    );
    assert!(!StopReason::Cancelled.is_safety());
    assert!(!StopReason::TimeBudget.is_safety());
    assert_eq!(StopReason::TimeBudget.failure_code(), "benchmarkCancelled");
}

#[test]
fn the_hottest_sensor_and_the_fastest_fan_are_picked() {
    let readings = Readings {
        temperatures: vec![
            sensor(SensorGroup::Cpu, 60.0, None),
            sensor(SensorGroup::Cpu, 71.5, None),
            sensor(SensorGroup::Gpu, 80.0, None),
        ],
        fan_rpm: vec![1200, 3400, 900],
        ..Readings::default()
    };
    assert_eq!(readings.hottest(SensorGroup::Cpu), Some(71.5));
    assert_eq!(readings.hottest(SensorGroup::Soc), None);
    assert_eq!(readings.fastest_fan(), Some(3400));
    assert_eq!(Readings::default().fastest_fan(), None);
}
