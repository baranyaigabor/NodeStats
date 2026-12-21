//! Fan speeds as `fan.<n>.rpm` metrics.
//!
//! macOS reads the AppleSMC keys `FNum`, `F<n>Ac`, `F<n>Mn` and `F<n>Mx` through an IOKit user
//! client, which needs no special rights. Linux reads the hwmon `fan*_input` files, Windows asks
//! WMI where the board exposes a fan. A machine whose SMC reports no fan says so with
//! `fan.count` = 0. A platform that cannot read fans reports `fan.count` as missing with the
//! reason, so "no fan" and "cannot tell" never look alike.
//!
//! Each fan has `fan.<n>.rpm` and, when the source knows them, `fan.<n>.min` and `fan.<n>.max`.
//! The rows belong to the Thermals group (`temperature`).

#[cfg(any(target_os = "linux", test))]
mod hwmon;
#[cfg(target_os = "macos")]
mod native;
#[cfg(any(target_os = "macos", test))]
mod smc;
#[cfg(any(windows, test))]
mod wmi;

use crate::metrics::Metric;

/// The most fans one machine reports.
pub(crate) const MAX_FANS: usize = 16;
/// The highest speed that counts as a plausible reading, in revolutions per minute.
const MAX_PLAUSIBLE_RPM: f64 = 100_000.0;
const GROUP: &str = "temperature";
const UNIT: &str = "RPM";
const SCOPE: &str = "host";

/// One fan.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Fan {
    pub(crate) index: usize,
    pub(crate) label: Option<String>,
    pub(crate) rpm: f64,
    pub(crate) min: Option<f64>,
    pub(crate) max: Option<f64>,
    pub(crate) target_only: bool,
}

impl Fan {
    /// A fan with a measured speed and no limits.
    pub(crate) fn new(index: usize, rpm: f64) -> Self {
        Self {
            index,
            label: None,
            rpm,
            min: None,
            max: None,
            target_only: false,
        }
    }

    fn plausible(value: f64) -> Option<f64> {
        (value.is_finite() && (0.0..=MAX_PLAUSIBLE_RPM).contains(&value)).then_some(value)
    }

    /// Keeps only plausible numbers, so a garbled reading is left out instead of reported.
    pub(crate) fn sanitized(mut self) -> Option<Self> {
        self.rpm = Self::plausible(self.rpm)?;
        self.min = self.min.and_then(Self::plausible);
        self.max = self.max.and_then(Self::plausible);
        Some(self)
    }
}

/// What a platform reader found.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Fans {
    /// At least one fan with a speed.
    Present(Vec<Fan>),
    /// The machine reports that it has no fan.
    #[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
    NoFan,
    /// The platform cannot read fans, for the given reason.
    Unavailable(&'static str),
}

/// Reads the fans of this machine with the reader of the platform.
pub(crate) fn read() -> Fans {
    #[cfg(target_os = "macos")]
    {
        native::read()
    }
    #[cfg(target_os = "linux")]
    {
        hwmon::read(std::path::Path::new(hwmon::HWMON_ROOT))
    }
    #[cfg(windows)]
    {
        wmi::read()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        Fans::Unavailable("Fan speeds cannot be read on this platform.")
    }
}

/// The metric rows of a reading.
pub(crate) fn metrics(fans: &Fans) -> Vec<Metric> {
    match fans {
        Fans::NoFan => vec![Metric::new("fan.count", "Fans", GROUP, "fans", 0.0, SCOPE)],
        Fans::Unavailable(reason) => vec![Metric::missing(
            "fan.count",
            "Fans",
            GROUP,
            "fans",
            SCOPE,
            reason,
        )],
        Fans::Present(list) => {
            let mut rows = vec![Metric::new(
                "fan.count",
                "Fans",
                GROUP,
                "fans",
                list.len() as f64,
                SCOPE,
            )];
            for fan in list {
                rows.extend(fan_rows(fan));
            }
            rows
        }
    }
}

fn fan_rows(fan: &Fan) -> Vec<Metric> {
    let name = fan
        .label
        .clone()
        .unwrap_or_else(|| format!("Fan {}", fan.index));
    let speed = if fan.target_only {
        format!("{name} target speed")
    } else {
        format!("{name} speed")
    };
    let mut rows = vec![Metric::new(
        format!("fan.{}.rpm", fan.index),
        speed,
        GROUP,
        UNIT,
        fan.rpm,
        SCOPE,
    )];
    for (suffix, label, value) in [
        ("min", "minimum speed", fan.min),
        ("max", "maximum speed", fan.max),
    ] {
        if let Some(value) = value {
            rows.push(Metric::new(
                format!("fan.{}.{suffix}", fan.index),
                format!("{name} {label}"),
                GROUP,
                UNIT,
                value,
                SCOPE,
            ));
        }
    }
    rows
}

#[cfg(test)]
mod tests;
