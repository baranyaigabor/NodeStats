use crate::{
    metrics::{Metric, id},
    platform::probe,
};
use plist::{Dictionary, Value};
use std::{
    collections::HashMap,
    io::{self, BufRead, BufReader, Write},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

fn registry(class: &str) -> Vec<Dictionary> {
    probe("/usr/sbin/ioreg", &["-rc", class, "-d", "1", "-a"])
        .and_then(|b| Value::from_reader_xml(b.as_slice()).ok())
        .and_then(Value::into_array)
        .unwrap_or_default()
        .into_iter()
        .filter_map(Value::into_dictionary)
        .collect()
}
fn number(v: &Value) -> Option<f64> {
    v.as_real()
        .or_else(|| v.as_signed_integer().map(|i| i as f64))
        .or_else(|| v.as_unsigned_integer().map(|i| i as f64))
}
pub fn sensors() -> Vec<Metric> {
    let mut m = Vec::new();
    for (i, dev) in registry("IOAccelerator").iter().enumerate() {
        let Some(stats) = dev
            .get("PerformanceStatistics")
            .and_then(Value::as_dictionary)
        else {
            continue;
        };
        for (prop, key, label, unit) in [
            ("Device Utilization %", "usage", "GPU utilization", "%"),
            ("Renderer Utilization %", "renderer", "Renderer engine", "%"),
            ("Tiler Utilization %", "tiler", "Tiler engine", "%"),
            ("In use system memory", "memory", "GPU memory in use", "B"),
            (
                "Alloc system memory",
                "allocated",
                "GPU memory allocated",
                "B",
            ),
        ] {
            if let Some(v) = stats.get(prop).and_then(number) {
                m.push(Metric::new(
                    format!("gpu.{i}.{key}"),
                    label,
                    "gpu",
                    unit,
                    v,
                    "host GPU",
                ));
            }
        }
    }
    for b in registry("AppleSmartBattery") {
        if let Some(stats) = b.get("PowerTelemetryData").and_then(Value::as_dictionary) {
            for (prop, key, label) in [
                ("SystemPowerIn", "input", "System input power"),
                ("SystemLoad", "load", "System load power"),
            ] {
                if let Some(v) = stats
                    .get(prop)
                    .and_then(number)
                    .filter(|v| *v >= 0. && *v < 2_000_000.)
                {
                    m.push(Metric::new(
                        format!("power.system.{key}"),
                        label,
                        "power",
                        "W",
                        v / 1000.,
                        "host",
                    ));
                }
            }
        }
        if let Some(v) = b
            .get("CurrentCapacity")
            .and_then(number)
            .filter(|v| *v <= 100.)
        {
            m.push(Metric::new(
                "system.battery",
                "Battery charge",
                "system",
                "%",
                v,
                "battery",
            ));
        }
        if let Some(v) = b.get("Voltage").and_then(number) {
            m.push(Metric::new(
                "power.battery.voltage",
                "Battery voltage",
                "power",
                "V",
                v / 1000.,
                "battery",
            ));
        }
        if let (Some(ma), Some(mv)) = (
            b.get("InstantAmperage").and_then(|v| {
                v.as_unsigned_integer()
                    .map(|i| i as i64)
                    .or_else(|| v.as_signed_integer())
            }),
            b.get("Voltage").and_then(number),
        ) {
            m.push(Metric::new(
                "power.battery.flow",
                "Battery power (+ charging)",
                "power",
                "W",
                ma as f64 * mv / 1e6,
                "battery",
            ));
        }
    }
    m
}

type PowerCache = Arc<Mutex<HashMap<String, (Instant, Metric)>>>;
pub struct Power {
    cache: PowerCache,
    declined: bool,
}
impl Power {
    pub fn start(interactive: bool) -> Self {
        Self::start_with_input(interactive, io::stdin().lock())
    }
    fn start_with_input(interactive: bool, mut input: impl BufRead) -> Self {
        let cache = PowerCache::default();
        if interactive {
            eprint!(
                "Allow macOS to request administrator permission for CPU and GPU power readings? [Y/n] "
            );
            let _ = io::stderr().flush();
            let mut answer = String::new();
            let agreed = matches!(input.read_line(&mut answer), Ok(n) if n > 0)
                && matches!(
                    answer.trim().to_ascii_lowercase().as_str(),
                    "" | "y" | "yes"
                );
            if !agreed {
                return Self {
                    cache,
                    declined: true,
                };
            }
        }
        let mut cmd = Command::new("/usr/bin/sudo");
        if !interactive {
            cmd.arg("-n");
        }
        let out = Arc::downgrade(&cache);
        thread::spawn(move || {
            let mut cmd = cmd;
            cmd.args([
                "/usr/bin/powermetrics",
                "-b",
                "1",
                "-i",
                "2000",
                "-s",
                "cpu_power,gpu_power",
            ])
            .stdout(Stdio::piped());
            if !interactive {
                cmd.stderr(Stdio::null());
            }
            let Ok(mut child) = cmd.spawn() else {
                return;
            };
            if let Some(stdout) = child.stdout.take() {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    let Some(cache) = out.upgrade() else { break };
                    if let Some(metric) = power_line(&line) {
                        cache
                            .lock()
                            .unwrap()
                            .insert(metric.key.clone(), (Instant::now(), metric));
                    }
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        });
        Self {
            cache,
            declined: false,
        }
    }
    pub fn read(&self) -> Vec<Metric> {
        let mut m = self
            .cache
            .lock()
            .unwrap()
            .values()
            .filter(|(t, _)| t.elapsed() < Duration::from_secs(6))
            .map(|(_, m)| m.clone())
            .collect::<Vec<_>>();
        if m.is_empty() {
            let reason = if self.declined {
                "Administrator permission for chip power readings was declined."
            } else {
                "The macOS powermetrics sampler needs administrator approval and compatible hardware."
            };
            m.push(Metric::missing(
                "power.soc",
                "Chip power",
                "power",
                "W",
                "host",
                reason,
            ));
        }
        m
    }
}
fn power_line(line: &str) -> Option<Metric> {
    let (label, reading) = line.trim().split_once(':')?;
    if ![
        "CPU Power",
        "GPU Power",
        "ANE Power",
        "Package Power",
        "Combined Power (CPU + GPU + ANE)",
    ]
    .contains(&label)
    {
        return None;
    }
    let mut parts = reading.split_whitespace();
    let amount: f64 = parts.next()?.parse().ok()?;
    let watts = match parts.next()? {
        "mW" => amount / 1000.,
        "W" => amount,
        _ => return None,
    };
    Some(Metric::new(
        format!("power.soc.{}", id(label)),
        label,
        "power",
        "W",
        watts,
        "host chip",
    ))
}

#[cfg(test)]
mod tests {
    #[test]
    fn declined_or_missing_input_skips_privileged_sampler() {
        for input in ["n\n", "no\n", "invalid\n", ""] {
            let power = super::Power::start_with_input(true, input.as_bytes());
            assert!(power.declined);
            assert!(power.read()[0].reason.unwrap().contains("declined"));
        }
    }
    #[test]
    fn converts_milliwatts() {
        assert_eq!(
            super::power_line("CPU Power: 987 mW").unwrap().value,
            Some(0.987)
        );
    }
}
