//! Whether the machine runs on battery power, read without privileges on every platform.

use std::time::{Duration, Instant};

const REFRESH: Duration = Duration::from_secs(5);

/// Tells whether the machine currently runs on battery power. A platform that cannot tell reports
/// `None`, which the guard never treats as a battery.
pub(super) struct PowerReader {
    checked: Option<Instant>,
    latest: Option<bool>,
}

impl PowerReader {
    pub(super) fn new() -> Self {
        Self {
            checked: None,
            latest: None,
        }
    }

    /// The cached answer, refreshed at most every few seconds because asking the platform costs.
    pub(super) fn on_battery(&mut self) -> Option<bool> {
        let stale = self.checked.is_none_or(|at| at.elapsed() >= REFRESH);
        if stale {
            self.latest = read();
            self.checked = Some(Instant::now());
        }
        self.latest
    }
}

/// Parses the first line of `pmset -g batt`, for example `Now drawing from 'Battery Power'`.
#[cfg(any(target_os = "macos", test))]
pub(super) fn parse_pmset(output: &str) -> Option<bool> {
    let line = output.lines().next()?;
    if line.contains("'Battery Power'") {
        Some(true)
    } else if line.contains("'AC Power'") || line.contains("'UPS Power'") {
        Some(false)
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
fn read() -> Option<bool> {
    let output = std::process::Command::new("/usr/bin/pmset")
        .args(["-g", "batt"])
        .output()
        .ok()?;
    parse_pmset(&String::from_utf8_lossy(&output.stdout))
}

/// Reads the `power_supply` directory: with a battery and no online mains supply the machine
/// runs on battery when the battery discharges. A machine without a battery never does.
#[cfg(any(target_os = "linux", test))]
pub(super) fn read_power_supply(root: &std::path::Path) -> Option<bool> {
    let entries = std::fs::read_dir(root).ok()?;
    let mut has_battery = false;
    let mut mains_online = false;
    let mut discharging = false;
    for entry in entries.flatten() {
        let path = entry.path();
        let text = |name: &str| {
            std::fs::read_to_string(path.join(name))
                .ok()
                .map(|value| value.trim().to_owned())
        };
        match text("type").as_deref() {
            Some("Battery") => {
                has_battery = true;
                discharging |= text("status").as_deref() == Some("Discharging");
            }
            Some("Mains" | "USB") => mains_online |= text("online").as_deref() == Some("1"),
            _ => {}
        }
    }
    Some(has_battery && !mains_online && discharging)
}

#[cfg(target_os = "linux")]
fn read() -> Option<bool> {
    read_power_supply(std::path::Path::new("/sys/class/power_supply"))
}

#[cfg(windows)]
fn read() -> Option<bool> {
    use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    const OFFLINE: u8 = 0;
    const ONLINE: u8 = 1;
    let mut status = SYSTEM_POWER_STATUS {
        ACLineStatus: 0,
        BatteryFlag: 0,
        BatteryLifePercent: 0,
        SystemStatusFlag: 0,
        BatteryLifeTime: 0,
        BatteryFullLifeTime: 0,
    };
    let known = unsafe { GetSystemPowerStatus(&mut status) } != 0;
    if !known {
        return None;
    }
    match status.ACLineStatus {
        OFFLINE => Some(true),
        ONLINE => Some(false),
        _ => None,
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn read() -> Option<bool> {
    None
}
