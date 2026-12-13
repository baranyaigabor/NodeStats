use super::{Workload, bytes, output};
use serde_json::Value;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Default)]
pub(super) struct Reading {
    pub used: Option<u64>,
    pub capacity: Option<u64>,
}

// Disk accounting can walk the writable layers. Keep it off the fast stats interval.
pub(super) struct Cache<T>(Option<(String, Instant, T)>);

impl<T> Default for Cache<T> {
    fn default() -> Self {
        Self(None)
    }
}

impl<T> Cache<T> {
    pub fn read(&mut self, source: String, collect: impl FnOnce() -> T) -> &T {
        if self.0.as_ref().is_none_or(|(previous, at, _)| {
            *previous != source || at.elapsed() >= Duration::from_secs(60)
        }) {
            self.0 = Some((source, Instant::now(), collect()));
        }
        &self.0.as_ref().unwrap().2
    }
}

pub(super) struct Docker {
    pub runtime: Reading,
    pub containers: HashMap<String, u64>,
}

impl Docker {
    pub fn read(cli: &str, rows: &[Workload]) -> Self {
        let mut args = vec![
            "inspect",
            "--type",
            "container",
            "--size",
            "--format",
            "{{.Id}}\t{{.SizeRw}}",
        ];
        args.extend(rows.iter().map(|row| row.id.as_str()));
        let containers = if rows.is_empty() {
            HashMap::new()
        } else {
            output(cli, &args)
                .unwrap_or_default()
                .lines()
                .filter_map(|line| {
                    let (id, used) = line.split_once('\t')?;
                    // Inventory uses Docker's standard 12-character IDs.
                    Some((id.get(..12)?.to_owned(), used.parse().ok()?))
                })
                .collect()
        };
        let runtime = docker_filesystem(cli).unwrap_or_default();
        Self {
            runtime,
            containers,
        }
    }
}

fn docker_filesystem(cli: &str) -> Option<Reading> {
    let info = output(
        cli,
        &[
            "info",
            "--format",
            "{{.OperatingSystem}}\t{{.DockerRootDir}}",
        ],
    )?;
    let (os, root) = info.trim().split_once('\t')?;
    if os == "Docker Desktop" {
        return docker_desktop_disk();
    }
    // A native daemon's data root is on the collector host. Use its backing volume.
    let root = std::fs::canonicalize(root).ok()?;
    let disks = sysinfo::Disks::new_with_refreshed_list();
    let disk = disks
        .iter()
        .filter(|disk| root.starts_with(disk.mount_point()))
        .max_by_key(|disk| disk.mount_point().components().count())?;
    Some(Reading {
        used: Some(disk.total_space().checked_sub(disk.available_space())?),
        capacity: Some(disk.total_space()),
    })
}

#[cfg(unix)]
fn docker_desktop_disk() -> Option<Reading> {
    use std::{os::unix::fs::MetadataExt, path::PathBuf};

    let home = PathBuf::from(std::env::var_os("HOME")?);
    let (settings, default_image) = if cfg!(target_os = "macos") {
        (
            "Library/Group Containers/group.com.docker/settings-store.json",
            "Library/Containers/com.docker.docker/Data/vms/0/data/Docker.raw",
        )
    } else {
        (
            ".docker/desktop/settings-store.json",
            ".docker/desktop/vms/0/data/Docker.raw",
        )
    };
    let config: Value = std::fs::read(home.join(settings))
        .ok()
        .and_then(|data| serde_json::from_slice(&data).ok())
        .unwrap_or_default();
    let path = match config["DiskImageLocation"]
        .as_str()
        .or_else(|| config["diskImageLocation"].as_str())
    {
        Some(location) if !location.is_empty() => {
            let path = PathBuf::from(location);
            if path.file_name().is_some_and(|name| name == "Docker.raw") {
                path
            } else {
                path.join("Docker.raw")
            }
        }
        _ => home.join(default_image),
    };
    let disk = std::fs::metadata(path).ok()?;
    if !disk.is_file() || disk.size() == 0 {
        return None;
    }
    Some(Reading {
        used: Some(disk.blocks().checked_mul(512)?),
        capacity: Some(disk.size()),
    })
}

#[cfg(not(unix))]
fn docker_desktop_disk() -> Option<Reading> {
    None
}

#[derive(Default)]
pub(super) struct Kubernetes {
    pub cluster: Reading,
    pub pods: HashMap<String, Pod>,
}

pub(super) struct Pod {
    pub used: Option<u64>,
    pub containers: HashMap<String, u64>,
}

impl Kubernetes {
    pub fn read(cli: &str, root: &[&str], node: &str) -> Self {
        let get = |args: &[&str]| output(cli, &[root, args].concat());
        let capacity = get(&[
            "get",
            "node",
            node,
            "-o",
            r"jsonpath={.status.allocatable.ephemeral-storage}",
        ])
        .as_deref()
        .and_then(bytes)
        .map(|value| value as u64);
        let path = format!("/api/v1/nodes/{node}/proxy/stats/summary");
        let summary = get(&["get", "--raw", &path])
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default();
        Self::from_summary(capacity, &summary)
    }

    fn from_summary(capacity: Option<u64>, summary: &Value) -> Self {
        let pods = summary["pods"].as_array();
        let used = pods.and_then(|pods| {
            pods.iter().try_fold(0_u64, |sum, pod| {
                sum.checked_add(pod["ephemeral-storage"]["usedBytes"].as_u64()?)
            })
        });
        let pods = pods
            .into_iter()
            .flatten()
            .filter_map(|pod| {
                let uid = pod["podRef"]["uid"].as_str()?.to_owned();
                let containers = pod["containers"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|container| {
                        let name = container["name"].as_str()?.to_owned();
                        let used = container["rootfs"]["usedBytes"]
                            .as_u64()?
                            .checked_add(container["logs"]["usedBytes"].as_u64()?)?;
                        Some((name, used))
                    })
                    .collect();
                Some((
                    uid,
                    Pod {
                        used: pod["ephemeral-storage"]["usedBytes"].as_u64(),
                        containers,
                    },
                ))
            })
            .collect();
        Self {
            cluster: Reading { used, capacity },
            pods,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn kubernetes_storage_distinguishes_pod_usage_from_its_writable_layers_and_logs() {
        let summary = json!({
            "pods": [{
                "podRef": { "uid": "pod-a" },
                "ephemeral-storage": { "usedBytes": 100 },
                "containers": [
                    { "name": "app", "rootfs": { "usedBytes": 20 }, "logs": { "usedBytes": 5 } },
                    { "name": "idle", "rootfs": { "usedBytes": 0 }, "logs": { "usedBytes": 0 } },
                    { "name": "incomplete", "rootfs": { "usedBytes": 10 } }
                ]
            }, {
                "podRef": { "uid": "pod-b" },
                "ephemeral-storage": { "usedBytes": 50 }
            }]
        });
        let disk = Kubernetes::from_summary(Some(1_000), &summary);
        assert_eq!(disk.cluster.capacity, Some(1_000));
        assert_eq!(disk.cluster.used, Some(150));
        assert_eq!(disk.pods["pod-a"].used, Some(100));
        assert_eq!(disk.pods["pod-a"].containers.get("app"), Some(&25));
        assert_eq!(disk.pods["pod-a"].containers.get("idle"), Some(&0));
        assert_eq!(disk.pods["pod-a"].containers.get("incomplete"), None);
    }

    #[test]
    fn kubernetes_missing_usage_does_not_report_zero() {
        for summary in [
            json!({}),
            json!({ "pods": [{ "podRef": { "uid": "pod-a" } }] }),
        ] {
            let disk = Kubernetes::from_summary(Some(1_000), &summary);
            assert_eq!(disk.cluster.used, None);
            assert_eq!(disk.cluster.capacity, Some(1_000));
        }
        let empty = Kubernetes::from_summary(None, &json!({ "pods": [] }));
        assert_eq!(empty.cluster.used, Some(0));
    }
}
