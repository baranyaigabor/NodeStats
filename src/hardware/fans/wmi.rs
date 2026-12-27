//! Fans from the Windows `Win32_Fan` WMI class, where the board firmware provides it.
//!
//! The class exposes `DesiredSpeed`, the speed the firmware asks for, and no measured speed.
//! The reading is therefore marked as a target. Most boards register no fan at all, which is
//! reported as unavailable and never as "no fan".

use super::{Fan, Fans, MAX_FANS};
use serde::Deserialize;
#[cfg(windows)]
use std::{
    sync::{Mutex, PoisonError},
    time::{Duration, Instant},
};

#[cfg(windows)]
const SCRIPT: &str = r#"
$ErrorActionPreference='SilentlyContinue'
ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Fan | ForEach-Object { @{name=$_.Name;desiredSpeed=[double]$_.DesiredSpeed} })
"#;
#[cfg(windows)]
const TIMEOUT: Duration = Duration::from_secs(6);
#[cfg(windows)]
const CACHE_TTL: Duration = Duration::from_secs(30);
#[cfg(windows)]
static CACHE: Mutex<Option<(Instant, Fans)>> = Mutex::new(None);
const NOT_EXPOSED: &str = "This board exposes no fan through WMI.";
const MAX_LABEL_CHARS: usize = 32;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Instance {
    name: Option<String>,
    desired_speed: Option<f64>,
}

/// Reads the JSON the PowerShell script printed.
pub(super) fn parse(output: &[u8]) -> Fans {
    let Ok(instances) = serde_json::from_slice::<Vec<Instance>>(output) else {
        return Fans::Unavailable(NOT_EXPOSED);
    };
    let fans: Vec<Fan> = instances
        .into_iter()
        .filter(|instance| instance.desired_speed.is_some_and(|speed| speed > 0.0))
        .take(MAX_FANS)
        .enumerate()
        .filter_map(|(index, instance)| {
            Fan {
                label: instance
                    .name
                    .map(|name| {
                        name.trim()
                            .chars()
                            .take(MAX_LABEL_CHARS)
                            .collect::<String>()
                    })
                    .filter(|name| !name.is_empty()),
                target_only: true,
                ..Fan::new(index, instance.desired_speed?)
            }
            .sanitized()
        })
        .collect();
    if fans.is_empty() {
        Fans::Unavailable(NOT_EXPOSED)
    } else {
        Fans::Present(fans)
    }
}

/// Reads the fans WMI lists. The answer is reused for [`CACHE_TTL`], because a PowerShell run is
/// far too expensive for the fast tier.
#[cfg(windows)]
pub(super) fn read() -> Fans {
    let mut cache = CACHE.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some((at, fans)) = cache.as_ref()
        && at.elapsed() < CACHE_TTL
    {
        return fans.clone();
    }
    let fans = match crate::hardware::powershell::run_json(SCRIPT, TIMEOUT) {
        Some(output) => parse(&output),
        None => Fans::Unavailable(NOT_EXPOSED),
    };
    *cache = Some((Instant::now(), fans.clone()));
    fans
}
