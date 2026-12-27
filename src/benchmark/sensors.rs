//! The readings of the machine a load run takes once per second.
//!
//! [`Sensors`] is what a run needs, [`SystemSensorSource`] opens the real ones from the existing
//! temperature readers, the thermal level, the power source, the memory counters and the process
//! table. Tests supply scripted readings instead.

use self::{
    fans::{FanFactory, FanSource, no_fans},
    memory::ReclaimableMemory,
    power::PowerReader,
    thermal::ThermalReader,
};
use super::{
    runner::memory_headroom,
    safety::{Readings, SensorGroup, TemperatureReading},
};
use std::process;
use sysinfo::{Components, CpuRefreshKind, MemoryRefreshKind, Pid, ProcessesToUpdate, System};

pub(crate) mod fans;
mod memory;
mod power;
#[cfg(test)]
mod tests;
mod thermal;

const MIN_PLAUSIBLE_CELSIUS: f32 = 0.0;
const MAX_PLAUSIBLE_CELSIUS: f32 = 150.0;
const FULL_PERCENT: f32 = 100.0;

/// One source of readings for the length of a run.
pub(crate) trait Sensors: Send {
    /// Looks at the machine now.
    fn read(&mut self) -> Readings;
}

/// Opens the sensors of a run.
pub(crate) trait SensorSource: Sync {
    fn open(&self) -> Box<dyn Sensors>;
}

/// The sensors of the real machine.
#[derive(Clone, Copy, Debug)]
pub(crate) struct SystemSensorSource {
    fans: FanFactory,
}

impl SystemSensorSource {
    /// Sensors that read no fan.
    pub(crate) const fn new() -> Self {
        Self { fans: no_fans }
    }

    /// The same sensors with the fan reader the hardware health work package supplies.
    #[allow(dead_code)]
    pub(crate) const fn with_fans(mut self, fans: FanFactory) -> Self {
        self.fans = fans;
        self
    }
}

impl Default for SystemSensorSource {
    fn default() -> Self {
        Self::new()
    }
}

impl SensorSource for SystemSensorSource {
    fn open(&self) -> Box<dyn Sensors> {
        Box::new(SystemSensors::new((self.fans)()))
    }
}

struct SystemSensors {
    components: Components,
    system: System,
    pid: Pid,
    cores: f32,
    thermal: ThermalReader,
    power: PowerReader,
    reclaimable: ReclaimableMemory,
    fans: Box<dyn FanSource>,
}

impl SystemSensors {
    fn new(fans: Box<dyn FanSource>) -> Self {
        let mut system = System::new();
        system.refresh_cpu_specifics(CpuRefreshKind::nothing().with_cpu_usage());
        let cores = system.cpus().len().max(1) as f32;
        Self {
            components: Components::new_with_refreshed_list(),
            system,
            pid: Pid::from_u32(process::id()),
            cores,
            thermal: ThermalReader::new(),
            power: PowerReader::new(),
            reclaimable: ReclaimableMemory::new(),
            fans,
        }
    }

    fn temperatures(&mut self) -> Vec<TemperatureReading> {
        self.components.refresh(true);
        self.components
            .list()
            .iter()
            .filter_map(|component| {
                let celsius = component.temperature().filter(|value| {
                    value.is_finite()
                        && *value > MIN_PLAUSIBLE_CELSIUS
                        && *value < MAX_PLAUSIBLE_CELSIUS
                })?;
                Some(TemperatureReading {
                    group: classify(component.label())?,
                    celsius,
                    critical: component.critical().filter(|value| {
                        value.is_finite() && *value > celsius && *value < MAX_PLAUSIBLE_CELSIUS
                    }),
                })
            })
            .collect()
    }

    fn other_cpu_percent(&mut self) -> f32 {
        self.system
            .refresh_cpu_specifics(CpuRefreshKind::nothing().with_cpu_usage());
        self.system
            .refresh_processes(ProcessesToUpdate::Some(&[self.pid]), true);
        let total = self.system.global_cpu_usage();
        let own = self
            .system
            .process(self.pid)
            .map_or(0.0, |process| process.cpu_usage() / self.cores);
        (total - own).clamp(0.0, FULL_PERCENT)
    }

    fn available_memory(&mut self) -> u64 {
        self.system
            .refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
        let reported = memory_headroom(self.system.available_memory(), self.system.free_memory());
        reported.max(self.reclaimable.bytes().unwrap_or(0))
    }
}

impl Sensors for SystemSensors {
    fn read(&mut self) -> Readings {
        let thermal = self.thermal.read();
        Readings {
            temperatures: self.temperatures(),
            thermal: thermal.state,
            speed_limit_percent: thermal.speed_limit_percent,
            on_battery: self.power.on_battery(),
            available_memory: Some(self.available_memory()),
            free_disk: None,
            channel_alive: None,
            fan_rpm: self.fans.read(),
            other_cpu_percent: Some(self.other_cpu_percent()),
        }
    }
}

/// The part of the machine a sensor measures, judged by its label, or `None` for a sensor of
/// something else such as a battery, a disk or the ambient air.
pub(crate) fn classify(label: &str) -> Option<SensorGroup> {
    let label = label.to_ascii_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|needle| label.contains(needle));
    if has(&["gpu"]) {
        Some(SensorGroup::Gpu)
    } else if has(&["soc"]) {
        Some(SensorGroup::Soc)
    } else if has(&[
        "cpu", "core", "package", "tdie", "tctl", "tccd", "acc mtr", "coretemp", "k10temp", "pmu t",
    ]) {
        Some(SensorGroup::Cpu)
    } else {
        None
    }
}
