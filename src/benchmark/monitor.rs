//! Watches the machine during a load run: the sensors, the disk space, the control channel and
//! the stop rules together.

use super::{
    control::ChannelLink,
    model::{CaseKind, Limits, Settings},
    safety::{Guard, Readings, SafetyLimits, StopReason},
    scratch::SpaceProbe,
    sensors::Sensors,
};
use std::{path::Path, time::Instant};

const DISK_POLL_EVERY: usize = 5;

/// What a run needs to know about the machine, once per look.
pub(super) struct LoadMonitor<'a> {
    sensors: &'a mut dyn Sensors,
    guard: Guard,
    space: &'a dyn SpaceProbe,
    scratch: &'a Path,
    watch_disk: bool,
    channel: Option<&'a ChannelLink>,
    looks: usize,
    free_disk: Option<u64>,
}

impl<'a> LoadMonitor<'a> {
    pub(super) fn new(
        sensors: &'a mut dyn Sensors,
        space: &'a dyn SpaceProbe,
        scratch: &'a Path,
        channel: Option<&'a ChannelLink>,
        settings: &Settings,
        limits: &Limits,
    ) -> Self {
        Self {
            sensors,
            guard: Guard::new(SafetyLimits::for_run(settings, limits)),
            space,
            scratch,
            watch_disk: settings.exercises(CaseKind::Disk),
            channel,
            looks: 0,
            free_disk: None,
        }
    }

    /// Reads every sensor and adds the free disk space and the state of the control channel.
    pub(super) fn look(&mut self) -> Readings {
        let mut readings = self.sensors.read();
        if self.watch_disk && self.looks.is_multiple_of(DISK_POLL_EVERY) {
            self.free_disk = self.space.available(self.scratch);
        }
        self.looks += 1;
        readings.free_disk = self.free_disk.filter(|_| self.watch_disk);
        readings.channel_alive = self.channel.map(ChannelLink::is_up);
        readings
    }

    /// The reason to stop now, or `None` while the run may go on.
    pub(super) fn verdict(&mut self, readings: &Readings) -> Option<StopReason> {
        self.guard.evaluate(Instant::now(), readings)
    }

    /// The reason a run must not start at all, given `readings` taken before the load: a stop rule
    /// that already applies, or not enough memory or disk space for what the run allocates.
    pub(super) fn refusal(
        &mut self,
        settings: &Settings,
        limits: &Limits,
        readings: &Readings,
    ) -> Option<StopReason> {
        if let Some(reason) = self.verdict(readings) {
            return Some(reason);
        }
        let memory_needed = if settings.exercises(CaseKind::Memory) {
            settings.memory_bytes
        } else {
            0
        };
        if readings.available_memory.is_some_and(|available| {
            available < memory_needed.saturating_add(limits.reserved_memory_bytes)
        }) {
            return Some(StopReason::LowMemory);
        }
        let disk_needed = settings
            .disk_bytes
            .saturating_add(limits.reserved_free_bytes);
        (self.watch_disk && readings.free_disk.is_some_and(|free| free < disk_needed))
            .then_some(StopReason::LowDisk)
    }
}
