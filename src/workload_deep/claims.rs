//! Persistent volume claim saturation from real volume statistics.
//!
//! A percentage is only produced from a kubelet statistics entry that names the claim. A request
//! or a provisioned size alone never yields one, and a claim that no running pod mounts is shown as
//! not mounted instead of zero.

use super::model::{ClaimState, ClaimUsage, MAX_NAME_CHARS, UsageState};
use crate::engine_access::{Engine, bounded, object_id};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const PERCENT_SCALE: f64 = 100.0;
const PERCENT_ROUNDING: f64 = 10.0;
const PODS_THAT_MOUNT: [&str; 2] = ["Pending", "Running"];
const BINARY_UNITS: [(&str, u64); 6] = [
    ("Ki", 1 << 10),
    ("Mi", 1 << 20),
    ("Gi", 1 << 30),
    ("Ti", 1 << 40),
    ("Pi", 1 << 50),
    ("Ei", 1 << 60),
];
const DECIMAL_UNITS: [(&str, u64); 6] = [
    ("k", 1_000),
    ("M", 1_000_000),
    ("G", 1_000_000_000),
    ("T", 1_000_000_000_000),
    ("P", 1_000_000_000_000_000),
    ("E", 1_000_000_000_000_000_000),
];

type ClaimKey = (String, String);

/// A Kubernetes quantity of bytes such as `10Gi` or `500M`. Fractions and unknown suffixes are
/// rejected instead of guessed.
pub(crate) fn quantity_bytes(quantity: &str) -> Option<u64> {
    let text = quantity.trim();
    let split = text
        .find(|character: char| !character.is_ascii_digit())
        .unwrap_or(text.len());
    let (digits, suffix) = text.split_at(split);
    let amount: u64 = digits.parse().ok()?;
    if suffix.is_empty() {
        return Some(amount);
    }
    BINARY_UNITS
        .iter()
        .chain(DECIMAL_UNITS.iter())
        .find(|(unit, _)| *unit == suffix)
        .and_then(|(_, factor)| amount.checked_mul(*factor))
}

#[derive(Clone, Copy)]
struct Statistics {
    used: Option<u64>,
    capacity: Option<u64>,
    available: Option<u64>,
}

/// The claims that a pod is bound to and that run or wait to run on a node.
fn mounted_claims(pods: &[Value]) -> BTreeSet<ClaimKey> {
    let mut mounted = BTreeSet::new();
    for pod in pods {
        let phase = pod["status"]["phase"].as_str().unwrap_or_default();
        let scheduled = pod["spec"]["nodeName"]
            .as_str()
            .is_some_and(|node| !node.is_empty());
        let Some(namespace) = pod["metadata"]["namespace"].as_str() else {
            continue;
        };
        if !scheduled || !PODS_THAT_MOUNT.contains(&phase) {
            continue;
        }
        for volume in pod["spec"]["volumes"].as_array().into_iter().flatten() {
            if let Some(claim) = volume["persistentVolumeClaim"]["claimName"].as_str() {
                mounted.insert((namespace.to_owned(), claim.to_owned()));
            }
        }
    }
    mounted
}

/// The kubelet statistics of every claim. A claim mounted by several pods keeps the entry with the
/// largest use, so the result does not depend on the order of the pods.
fn statistics(summary: &Value) -> BTreeMap<ClaimKey, Statistics> {
    let mut found: BTreeMap<ClaimKey, Statistics> = BTreeMap::new();
    for pod in summary["pods"].as_array().into_iter().flatten() {
        for volume in pod["volume"].as_array().into_iter().flatten() {
            let (Some(namespace), Some(name)) = (
                volume["pvcRef"]["namespace"].as_str(),
                volume["pvcRef"]["name"].as_str(),
            ) else {
                continue;
            };
            let entry = Statistics {
                used: volume["usedBytes"].as_u64(),
                capacity: volume["capacityBytes"].as_u64(),
                available: volume["availableBytes"].as_u64(),
            };
            let key = (namespace.to_owned(), name.to_owned());
            let replace = found
                .get(&key)
                .is_none_or(|current| entry.used > current.used);
            if replace {
                found.insert(key, entry);
            }
        }
    }
    found
}

fn percent(used: u64, capacity: u64) -> f64 {
    let ratio = used as f64 / capacity as f64 * PERCENT_SCALE;
    (ratio * PERCENT_ROUNDING).round() / PERCENT_ROUNDING
}

fn usage(
    mounted: bool,
    statistics: Option<&BTreeMap<ClaimKey, Statistics>>,
    key: &ClaimKey,
) -> ClaimUsage {
    if !mounted {
        return ClaimUsage::without_numbers(UsageState::NotMounted);
    }
    let Some(statistics) = statistics else {
        return ClaimUsage::without_numbers(UsageState::Unknown);
    };
    let Some(entry) = statistics.get(key) else {
        return ClaimUsage::without_numbers(UsageState::Unavailable);
    };
    match (entry.used, entry.capacity.filter(|capacity| *capacity > 0)) {
        (Some(used), Some(capacity)) => ClaimUsage {
            state: UsageState::Measured,
            used_bytes: Some(used),
            capacity_bytes: Some(capacity),
            available_bytes: entry.available,
            percent: Some(percent(used, capacity).min(PERCENT_SCALE)),
        },
        _ => ClaimUsage::without_numbers(UsageState::Unavailable),
    }
}

fn claim(
    object: &Value,
    cluster: &str,
    mounted: &BTreeSet<ClaimKey>,
    statistics: Option<&BTreeMap<ClaimKey, Statistics>>,
) -> Option<ClaimState> {
    let namespace = object["metadata"]["namespace"].as_str()?;
    let name = object["metadata"]["name"].as_str()?;
    let key = (namespace.to_owned(), name.to_owned());
    let is_mounted = mounted.contains(&key);
    Some(ClaimState {
        id: object_id(Engine::Kubernetes, cluster, namespace, "pvc", name),
        namespace: namespace.to_owned(),
        name: bounded(name, MAX_NAME_CHARS),
        phase: object["status"]["phase"].as_str().map_or_else(
            || "Unknown".to_owned(),
            |phase| bounded(phase, MAX_NAME_CHARS),
        ),
        mounted: is_mounted,
        storage_class: object["spec"]["storageClassName"]
            .as_str()
            .filter(|class| !class.is_empty())
            .map(|class| bounded(class, MAX_NAME_CHARS)),
        requested_bytes: object["spec"]["resources"]["requests"]["storage"]
            .as_str()
            .and_then(quantity_bytes),
        provisioned_bytes: object["status"]["capacity"]["storage"]
            .as_str()
            .and_then(quantity_bytes),
        usage: usage(is_mounted, statistics, &key),
    })
}

/// Builds the claim records.
///
/// `summary` is the kubelet stats summary, or `None` when it could not be read, which makes the
/// usage of mounted claims `unknown` rather than `unavailable`.
pub(super) fn claims(
    objects: &[Value],
    pods: &[Value],
    summary: Option<&Value>,
    cluster: &str,
) -> Vec<ClaimState> {
    let mounted = mounted_claims(pods);
    let statistics = summary.map(statistics);
    objects
        .iter()
        .filter_map(|object| claim(object, cluster, &mounted, statistics.as_ref()))
        .collect()
}
