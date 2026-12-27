//! The thermal level of the machine, read without privileges.
//!
//! macOS reports its thermal pressure level through the notification center, Linux exposes
//! thermal throttle counters in sysfs and Windows reports the processor speed limit.

use crate::benchmark::safety::{ThermalSource, ThermalState};
#[cfg(any(target_os = "linux", test))]
use std::{
    collections::VecDeque,
    path::Path,
    time::{Duration, Instant},
};

#[cfg(any(target_os = "linux", test))]
const COUNTER_MEMORY: Duration = Duration::from_secs(10);

/// What one look at the platform reports.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct ThermalReading {
    pub state: Option<ThermalState>,
    /// The processor speed as a percentage of its maximum, where the platform reports a limit.
    pub speed_limit_percent: Option<u8>,
}

/// Maps the macOS thermal pressure level (0 nominal, 1 moderate, 2 heavy, 3 trapping, 4 sleeping)
/// to the normalized level 0 to 3.
#[cfg(any(target_os = "macos", test))]
pub(super) fn macos_level(pressure: u64) -> u8 {
    u8::try_from(pressure.min(3)).unwrap_or(3)
}

/// Maps a processor speed limit in percent to a level, 0 when unrestricted up to 3 below 40%.
#[cfg(any(windows, test))]
pub(super) fn speed_limit_level(percent: u8) -> u8 {
    match percent {
        100.. => 0,
        70..=99 => 1,
        40..=69 => 2,
        _ => 3,
    }
}

/// Sums the throttle counters below a `cpuN/thermal_throttle` directory tree, or `None` when the
/// kernel exposes none.
#[cfg(any(target_os = "linux", test))]
pub(super) fn throttle_counter_total(cpu_root: &Path) -> Option<u64> {
    let mut total = None;
    for entry in std::fs::read_dir(cpu_root).ok()?.flatten() {
        let name = entry.file_name();
        let is_cpu = name
            .to_string_lossy()
            .strip_prefix("cpu")
            .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()));
        if !is_cpu {
            continue;
        }
        for file in ["core_throttle_count", "package_throttle_count"] {
            let path = entry.path().join("thermal_throttle").join(file);
            if let Some(count) = std::fs::read_to_string(path)
                .ok()
                .and_then(|text| text.trim().parse::<u64>().ok())
            {
                *total.get_or_insert(0) += count;
            }
        }
    }
    total
}

/// Turns a series of counter totals into level 1 while the counter rose within the last ten seconds.
#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Default)]
pub(super) struct CounterWatch {
    history: VecDeque<(Instant, u64)>,
}

#[cfg(any(target_os = "linux", test))]
impl CounterWatch {
    /// Records `total` seen at `now` and returns the level.
    pub(super) fn observe(&mut self, now: Instant, total: u64) -> u8 {
        self.history.push_back((now, total));
        while self
            .history
            .front()
            .is_some_and(|(at, _)| now.duration_since(*at) > COUNTER_MEMORY)
        {
            self.history.pop_front();
        }
        let lowest = self.history.iter().map(|(_, count)| *count).min();
        u8::from(lowest.is_some_and(|lowest| total > lowest))
    }
}

/// Reads the thermal level of this platform.
pub(super) struct ThermalReader {
    #[cfg(target_os = "macos")]
    token: Option<i32>,
    #[cfg(target_os = "linux")]
    watch: CounterWatch,
}

impl ThermalReader {
    pub(super) fn new() -> Self {
        Self {
            #[cfg(target_os = "macos")]
            token: macos::register(),
            #[cfg(target_os = "linux")]
            watch: CounterWatch::default(),
        }
    }

    #[cfg(target_os = "macos")]
    pub(super) fn read(&mut self) -> ThermalReading {
        let state = self
            .token
            .and_then(macos::pressure)
            .map(|pressure| ThermalState {
                source: ThermalSource::MacosThermalState,
                level: macos_level(pressure),
            });
        ThermalReading {
            state,
            speed_limit_percent: None,
        }
    }

    #[cfg(target_os = "linux")]
    pub(super) fn read(&mut self) -> ThermalReading {
        let state = throttle_counter_total(Path::new("/sys/devices/system/cpu")).map(|total| {
            ThermalState {
                source: ThermalSource::LinuxThrottleCounter,
                level: self.watch.observe(Instant::now(), total),
            }
        });
        ThermalReading {
            state,
            speed_limit_percent: None,
        }
    }

    #[cfg(windows)]
    pub(super) fn read(&mut self) -> ThermalReading {
        let percent = windows::speed_limit_percent();
        ThermalReading {
            state: percent.map(|percent| ThermalState {
                source: ThermalSource::WindowsSpeedLimit,
                level: speed_limit_level(percent),
            }),
            speed_limit_percent: percent,
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    pub(super) fn read(&mut self) -> ThermalReading {
        ThermalReading::default()
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{CString, c_char, c_int};

    const NOTIFY_STATUS_OK: u32 = 0;
    const PRESSURE_KEY: &str = "com.apple.system.thermalpressurelevel";

    unsafe extern "C" {
        fn notify_register_check(name: *const c_char, token: *mut c_int) -> u32;
        fn notify_get_state(token: c_int, state: *mut u64) -> u32;
    }

    /// Registers for checks of the thermal pressure level and returns the token.
    pub(super) fn register() -> Option<i32> {
        let name = CString::new(PRESSURE_KEY).ok()?;
        let mut token: c_int = 0;
        let status = unsafe { notify_register_check(name.as_ptr(), &mut token) };
        (status == NOTIFY_STATUS_OK).then_some(token)
    }

    /// The current thermal pressure level behind `token`.
    pub(super) fn pressure(token: i32) -> Option<u64> {
        let mut state: u64 = 0;
        let status = unsafe { notify_get_state(token, &mut state) };
        (status == NOTIFY_STATUS_OK).then_some(state)
    }
}

#[cfg(windows)]
mod windows {
    use std::mem::size_of;
    use windows_sys::Win32::System::{
        Power::{CallNtPowerInformation, PROCESSOR_POWER_INFORMATION, ProcessorInformation},
        SystemInformation::{GetSystemInfo, SYSTEM_INFO},
    };

    /// The lowest processor speed limit over all logical processors, in percent of their maximum.
    pub(super) fn speed_limit_percent() -> Option<u8> {
        let mut info: SYSTEM_INFO = unsafe { std::mem::zeroed() };
        unsafe { GetSystemInfo(&mut info) };
        let count = usize::try_from(info.dwNumberOfProcessors).ok()?.max(1);
        let mut entries: Vec<PROCESSOR_POWER_INFORMATION> =
            vec![unsafe { std::mem::zeroed() }; count];
        let bytes = u32::try_from(count * size_of::<PROCESSOR_POWER_INFORMATION>()).ok()?;
        let status = unsafe {
            CallNtPowerInformation(
                ProcessorInformation,
                std::ptr::null(),
                0,
                entries.as_mut_ptr().cast(),
                bytes,
            )
        };
        if status != 0 {
            return None;
        }
        entries
            .iter()
            .filter(|entry| entry.MaxMhz > 0)
            .map(|entry| {
                let percent = u64::from(entry.MhzLimit) * 100 / u64::from(entry.MaxMhz);
                u8::try_from(percent.min(100)).unwrap_or(100)
            })
            .min()
    }
}
