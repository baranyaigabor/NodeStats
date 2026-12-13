use crate::disk_activity::Counters;
#[cfg(any(unix, test))]
use serde_json::Value;
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct Activity {
    pub rates: Option<[f64; 2]>,
    pub represented: u32,
    pub expected: u32,
    pub reason: Option<&'static str>,
}

impl Activity {
    pub fn from_rates(rates: Option<[f64; 2]>) -> Self {
        Self {
            rates,
            represented: u32::from(rates.is_some()),
            expected: 1,
            reason: rates
                .is_none()
                .then_some("Waiting for consecutive disk I/O samples."),
        }
    }

    pub fn add(&mut self, other: &Self) {
        self.expected += other.expected.max(1);
        self.represented += other.represented;
        self.reason = match (self.reason, other.reason) {
            (Some(current), Some(next)) if current != next => {
                Some("Disk I/O counters are unavailable for one or more containers.")
            }
            (current, next) => current.or(next),
        };
        if let Some([read, write]) = other.rates {
            let [total_read, total_write] = self.rates.unwrap_or_default();
            self.rates = Some([total_read + read, total_write + write]);
        }
    }
}

fn pair_counters(devices: HashMap<String, [Option<u64>; 2]>) -> Option<Counters> {
    if devices.is_empty() {
        return None;
    }
    devices
        .into_iter()
        .map(|(device, [read, write])| Some((device, [read?, write?])))
        .collect()
}

#[cfg(any(unix, test))]
fn docker_counters(sample: &Value) -> Option<Counters> {
    let mut devices: HashMap<String, [Option<u64>; 2]> = HashMap::new();
    for entry in sample["blkio_stats"]["io_service_bytes_recursive"].as_array()? {
        let direction = match entry["op"].as_str()?.to_ascii_lowercase().as_str() {
            "read" => 0,
            "write" => 1,
            _ => continue,
        };
        let device = format!("{}:{}", entry["major"].as_u64()?, entry["minor"].as_u64()?);
        let counters = devices.entry(device).or_default();
        if counters[direction]
            .replace(entry["value"].as_u64()?)
            .is_some()
        {
            return None;
        }
    }
    pair_counters(devices)
}

#[cfg(unix)]
pub(super) fn docker_raw(socket: &str, ids: &[&str]) -> HashMap<String, Counters> {
    use std::{fs, path::Path};

    let Some(curl) = super::tool("curl") else {
        return HashMap::new();
    };
    let Ok(temp) = tempfile::tempdir() else {
        return HashMap::new();
    };
    let results = ids
        .iter()
        .map(|id| {
            (
                id,
                format!("http://localhost/containers/{id}/stats?stream=false&one-shot=true"),
                temp.path().join(id),
            )
        })
        .collect::<Vec<_>>();
    let mut args = vec![
        "--disable",
        "--silent",
        "--fail",
        "--parallel",
        "--parallel-max",
        "12",
        "--max-filesize",
        "32768",
        "--max-time",
        "2",
        "--noproxy",
        "*",
        "--unix-socket",
        socket,
    ];
    for (_, url, file) in &results {
        let Some(file) = file.to_str() else {
            return HashMap::new();
        };
        args.extend(["--url", url, "--output", file]);
    }
    // A disconnected container may fail its own request while other responses succeed.
    let _ = super::output(&curl, &args);
    let load = |file: &Path| serde_json::from_slice::<Value>(&fs::read(file).ok()?).ok();
    results
        .into_iter()
        .filter_map(|(id, _, file)| {
            let sample = load(&file)?;
            let full_id = sample["id"].as_str()?;
            full_id.starts_with(id).then_some(())?;
            Some((full_id.to_owned(), docker_counters(&sample)?))
        })
        .collect()
}

#[cfg(not(unix))]
pub(super) fn docker_raw(_socket: &str, _ids: &[&str]) -> HashMap<String, Counters> {
    HashMap::new()
}

#[derive(Default)]
pub(super) struct KubernetesCounters(HashMap<(String, String, String, String), Counters>);

impl KubernetesCounters {
    pub fn parse(text: &str) -> Self {
        let mut containers = HashMap::new();
        for line in text.lines() {
            let Some((metric, data)) = line.split_once('{') else {
                continue;
            };
            let direction = match metric {
                "container_fs_reads_bytes_total" => 0,
                "container_fs_writes_bytes_total" => 1,
                _ => continue,
            };
            let Some((labels, value)) = labels_and_value(data) else {
                continue;
            };
            let [
                Some(namespace),
                Some(pod),
                Some(container),
                Some(cgroup),
                Some(device),
            ] = ["namespace", "pod", "container", "id", "device"]
                .map(|key| labels.get(key).copied())
            else {
                continue;
            };
            if namespace.is_empty()
                || pod.is_empty()
                || container.is_empty()
                || container == "POD"
                || device.is_empty()
            {
                continue;
            }
            // Match a full runtime ID in the final cgroup component, including systemd scopes.
            let Some(runtime_id) = cgroup.rsplit('/').next().and_then(|component| {
                let name = component.strip_suffix(".scope").unwrap_or(component);
                name.rsplit('-')
                    .next()
                    .filter(|id| id.len() == 64 && super::valid_id(id))
            }) else {
                continue;
            };
            let entry = containers
                .entry((
                    namespace.to_owned(),
                    pod.to_owned(),
                    container.to_owned(),
                    runtime_id.to_owned(),
                ))
                .or_insert_with(HashMap::new);
            // Reject repeated device counters instead of accidentally counting duplicate series.
            let pair = entry.entry(device.to_owned()).or_insert(([None; 2], false));
            pair.1 |= pair.0[direction].replace(value).is_some();
        }
        Self(
            containers
                .into_iter()
                .filter_map(|(identity, counters)| {
                    let mut devices = HashMap::new();
                    for (device, (pair, duplicate)) in counters {
                        if duplicate {
                            return None;
                        }
                        devices.insert(device, pair);
                    }
                    Some((identity, pair_counters(devices)?))
                })
                .collect(),
        )
    }

    pub fn take(
        &mut self,
        namespace: &str,
        pod: &str,
        container: &str,
        runtime_id: &str,
    ) -> Option<Counters> {
        self.0.remove(&(
            namespace.into(),
            pod.into(),
            container.into(),
            runtime_id.into(),
        ))
    }
}

fn labels_and_value(mut line: &str) -> Option<(HashMap<&str, &str>, u64)> {
    let mut labels = HashMap::new();
    loop {
        let (key, quoted) = line.trim_start().split_once("=\"")?;
        let mut escaped = false;
        let end = quoted.char_indices().find_map(|(index, ch)| {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                return Some(index);
            }
            None
        })?;
        labels.insert(key, &quoted[..end]);
        let rest = quoted[end + 1..].trim_start();
        if let Some(next) = rest.strip_prefix(',') {
            line = next;
            continue;
        }
        let bytes = rest.strip_prefix('}')?.split_whitespace().next()?;
        let bytes = bytes.parse::<u64>().ok().or_else(|| {
            let value = bytes.parse::<f64>().ok()?;
            (value.is_finite() && value >= 0. && value < u64::MAX as f64 && value.fract() == 0.)
                .then_some(value as u64)
        })?;
        return Some((labels, bytes));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn docker_counts_read_and_write_once_per_device() {
        let payload = json!({"blkio_stats":{"io_service_bytes_recursive":[
            {"major":8,"minor":0,"op":"Read","value":231},
            {"major":8,"minor":0,"op":"Write","value":941},
            {"major":8,"minor":0,"op":"Total","value":1172}
        ]}});
        assert_eq!(
            docker_counters(&payload),
            Some([("8:0".into(), [231, 941])].into())
        );
        assert_eq!(docker_counters(&json!({"blkio_stats":{}})), None);
    }

    #[test]
    fn cadvisor_matches_the_current_container_and_excludes_sandbox_and_duplicate_series() {
        let current = "a".repeat(64);
        let old = "b".repeat(64);
        let series = |operation, container, runtime, device, value| {
            format!(
                "container_fs_{operation}_bytes_total{{namespace=\"app\",pod=\"api\",container=\"{container}\",id=\"/kubepods/cri-containerd-{runtime}.scope\",device=\"{device}\",image=\"a,b\"}} {value}"
            )
        };
        let data = [
            series("reads", "main", &current, "/dev/a", "1.25e+02"),
            series("writes", "main", &current, "/dev/a", "132"),
            series("reads", "main", &old, "/dev/a", "600"),
            series("reads", "main", &old, "/dev/a", "600"),
            series("writes", "main", &old, "/dev/a", "600"),
            series("reads", "POD", &current, "/dev/a", "0"),
            series("writes", "POD", &current, "/dev/a", "10"),
        ]
        .join("\n");
        let mut parsed = KubernetesCounters::parse(&data);
        assert_eq!(
            parsed.take("app", "api", "main", &current),
            Some([("/dev/a".into(), [125, 132])].into())
        );
        assert_eq!(parsed.take("app", "api", "main", &old), None);
        assert_eq!(parsed.take("app", "api", "POD", &current), None);
    }
}
