//! Fans from the Linux hwmon class: `fan<k>_input`, `fan<k>_min`, `fan<k>_max` and `fan<k>_label`.
//! The reader takes the class directory as an argument, so tests run it on a fixture tree.

use super::{Fan, Fans, MAX_FANS};
use std::{fs, path::Path};

/// The class directory the kernel exposes.
#[cfg(target_os = "linux")]
pub(super) const HWMON_ROOT: &str = "/sys/class/hwmon";
const NO_SENSOR: &str = "No fan sensor is exposed through hwmon.";
const MAX_LABEL_CHARS: usize = 32;

fn number(path: &Path) -> Option<f64> {
    fs::read_to_string(path).ok()?.trim().parse().ok()
}

fn index_of(name: &str, prefix: &str) -> Option<u32> {
    name.strip_prefix(prefix)?.parse().ok()
}

fn sorted_names(directory: &Path, prefix: &str) -> Vec<(u32, String)> {
    let mut names: Vec<(u32, String)> = fs::read_dir(directory)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter_map(|name| Some((index_of(&name, prefix)?, name)))
        .collect();
    names.sort();
    names
}

fn fan_numbers(device: &Path) -> Vec<u32> {
    let mut numbers: Vec<u32> = fs::read_dir(device)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter_map(|name| {
            name.strip_prefix("fan")?
                .strip_suffix("_input")?
                .parse()
                .ok()
        })
        .collect();
    numbers.sort_unstable();
    numbers
}

/// Reads every fan of every hwmon device below `root`.
pub(super) fn read(root: &Path) -> Fans {
    let mut fans = Vec::new();
    for (_, device_name) in sorted_names(root, "hwmon") {
        let device = root.join(device_name);
        for number_of_fan in fan_numbers(&device) {
            if fans.len() >= MAX_FANS {
                break;
            }
            let base = format!("fan{number_of_fan}");
            let Some(rpm) = number(&device.join(format!("{base}_input"))) else {
                continue;
            };
            let label = fs::read_to_string(device.join(format!("{base}_label")))
                .ok()
                .map(|text| {
                    text.trim()
                        .chars()
                        .take(MAX_LABEL_CHARS)
                        .collect::<String>()
                })
                .filter(|text| !text.is_empty());
            let fan = Fan {
                label,
                min: number(&device.join(format!("{base}_min"))),
                max: number(&device.join(format!("{base}_max"))),
                ..Fan::new(fans.len(), rpm)
            };
            fans.extend(fan.sanitized());
        }
    }
    if fans.is_empty() {
        Fans::Unavailable(NO_SENSOR)
    } else {
        Fans::Present(fans)
    }
}
