//! The keys the desktop app can show and change, with their groups, defaults and bounds.
//!
//! The table is the only description of the settings schema the UI needs. Keys that are never
//! offered, `allow_remote_exec` and `allow_updater`, are refused here with a reason.

use crate::{
    config::{
        FileConfig, MEDIUM_INTERVAL_DEFAULT, MEDIUM_INTERVAL_MAX, MEDIUM_INTERVAL_MIN,
        SLOW_INTERVAL_DEFAULT, SLOW_INTERVAL_MAX, SLOW_INTERVAL_MIN,
    },
    hardware::power_devices::nut::{NutSettings, settings::DEFAULT_PORT},
    image_freshness::RegistryCheck,
    network_config::{
        CHECK_INTERVAL_DEFAULT, CHECK_INTERVAL_MAX, CHECK_INTERVAL_MIN, CHECK_TIMEOUT_DEFAULT,
        CHECK_TIMEOUT_MAX, CHECK_TIMEOUT_MIN, CheckFileConfig, CheckKind,
        FAILURE_THRESHOLD_DEFAULT, FAILURE_THRESHOLD_MAX, MAX_CHECK_NAME_CHARS, MAX_UPTIME_CHECKS,
        PING_INTERVAL_DEFAULT, PING_INTERVAL_MAX, PING_INTERVAL_MIN, VpnFileConfig,
    },
    policy::Capability,
};
use serde_json::{Value, json};
use std::time::Duration;

/// An inclusive range with the default that applies when nothing is set.
#[derive(Clone, Copy, Debug)]
pub(super) struct Bounds {
    pub min: u64,
    pub max: u64,
    pub default: u64,
}

impl Bounds {
    fn of(min: Duration, max: Duration, default: Duration) -> Self {
        Self {
            min: min.as_secs(),
            max: max.as_secs(),
            default: default.as_secs(),
        }
    }

    pub(super) fn clamp(self, value: u64) -> u64 {
        value.clamp(self.min, self.max)
    }

    pub(super) fn to_json(self) -> Value {
        json!({ "min": self.min, "max": self.max, "default": self.default })
    }
}

/// How the UI should edit a key.
#[derive(Clone, Copy, Debug)]
pub(super) enum Kind {
    Bool,
    Seconds,
    Port,
    Text,
    List,
}

impl Kind {
    pub(super) const fn name(self) -> &'static str {
        match self {
            Self::Bool => "bool",
            Self::Seconds => "seconds",
            Self::Port => "port",
            Self::Text => "text",
            Self::List => "list",
        }
    }
}

type Read = fn(&FileConfig) -> Option<Value>;

/// One key of the settings schema.
pub(super) struct Spec {
    /// The key in file spelling, `table.key` for keys inside a table.
    pub key: &'static str,
    pub group: &'static str,
    pub kind: Kind,
    /// The value a layer holds. `None` means the layer does not set the key. `Some(Value::Null)`
    /// means the layer has the table but leaves this key out.
    pub read: Read,
    pub default: fn() -> Value,
    pub bounds: Option<fn() -> Bounds>,
    /// The capability whose grant is the effective value.
    pub capability: Option<Capability>,
    /// The legacy switch that also decides this key when set.
    pub parent: Option<Read>,
    /// Whether the UI may change the key. Keys the app manages through its own switches are not.
    pub editable: bool,
    /// Whether a change needs the collector to restart on a background agent.
    pub restart_on_host: bool,
    /// The value that raises privilege, so the app asks before it writes it.
    pub raises_privilege_when: Option<bool>,
}

fn no_default() -> Value {
    Value::Null
}

const fn flag(key: &'static str, group: &'static str, read: Read, default: fn() -> Value) -> Spec {
    Spec {
        key,
        group,
        kind: Kind::Bool,
        read,
        default,
        bounds: None,
        capability: None,
        parent: None,
        editable: true,
        restart_on_host: false,
        raises_privilege_when: None,
    }
}

const fn grant(
    key: &'static str,
    group: &'static str,
    read: Read,
    capability: Capability,
    parent: Option<Read>,
) -> Spec {
    Spec {
        capability: Some(capability),
        parent,
        ..flag(key, group, read, || json!(false))
    }
}

const fn write_grant(
    key: &'static str,
    read: Read,
    capability: Capability,
    parent: Option<Read>,
) -> Spec {
    Spec {
        raises_privilege_when: Some(true),
        ..grant(key, "control", read, capability, parent)
    }
}

const fn seconds(
    key: &'static str,
    group: &'static str,
    read: Read,
    bounds: fn() -> Bounds,
) -> Spec {
    Spec {
        kind: Kind::Seconds,
        bounds: Some(bounds),
        ..flag(key, group, read, || Value::Null)
    }
}

fn medium_bounds() -> Bounds {
    Bounds::of(
        MEDIUM_INTERVAL_MIN,
        MEDIUM_INTERVAL_MAX,
        MEDIUM_INTERVAL_DEFAULT,
    )
}

fn slow_bounds() -> Bounds {
    Bounds::of(SLOW_INTERVAL_MIN, SLOW_INTERVAL_MAX, SLOW_INTERVAL_DEFAULT)
}

pub(super) fn ping_bounds() -> Bounds {
    Bounds::of(PING_INTERVAL_MIN, PING_INTERVAL_MAX, PING_INTERVAL_DEFAULT)
}

pub(super) fn registry_bounds() -> Bounds {
    let probe = |seconds| {
        RegistryCheck {
            enabled: false,
            interval_secs: seconds,
        }
        .interval()
        .as_secs()
    };
    Bounds {
        min: probe(0),
        max: probe(u64::MAX),
        default: probe(RegistryCheck::default().interval_secs),
    }
}

fn task_management(layer: &FileConfig) -> Option<Value> {
    layer.allow_task_management.map(Value::Bool)
}

fn workload_management(layer: &FileConfig) -> Option<Value> {
    layer.allow_workload_management.map(Value::Bool)
}

fn vpn_field(layer: &FileConfig, pick: fn(&VpnFileConfig) -> Option<Value>) -> Option<Value> {
    layer.vpn.as_ref().and_then(pick)
}

fn nut_field(layer: &FileConfig, pick: fn(&NutSettings) -> Value) -> Option<Value> {
    layer.nut.as_ref().map(pick)
}

fn text_or_null(text: Option<&String>) -> Value {
    text.map_or(Value::Null, |text| json!(text))
}

/// The settings schema, in the order the UI shows it.
pub(super) static SPECS: &[Spec] = &[
    grant(
        "allow_network_inventory",
        "network",
        |layer| layer.allow_network_inventory.map(Value::Bool),
        Capability::NetworkInventory,
        None,
    ),
    grant(
        "allow_vpn_inventory",
        "network",
        |layer| layer.allow_vpn_inventory.map(Value::Bool),
        Capability::VpnInventory,
        None,
    ),
    flag(
        "vpn.wireguard",
        "network",
        |layer| vpn_field(layer, |vpn| vpn.wireguard.map(Value::Bool)),
        || json!(true),
    ),
    flag(
        "vpn.tailscale",
        "network",
        |layer| vpn_field(layer, |vpn| vpn.tailscale.map(Value::Bool)),
        || json!(true),
    ),
    flag(
        "vpn.tailscale_ping",
        "network",
        |layer| vpn_field(layer, |vpn| vpn.tailscale_ping.map(Value::Bool)),
        || json!(false),
    ),
    seconds(
        "vpn.tailscale_ping_interval_secs",
        "network",
        |layer| {
            vpn_field(layer, |vpn| {
                vpn.tailscale_ping_interval_secs.map(Value::from)
            })
        },
        ping_bounds,
    ),
    grant(
        "allow_traffic_summary",
        "network",
        |layer| layer.allow_traffic_summary.map(Value::Bool),
        Capability::TrafficSummary,
        None,
    ),
    grant(
        "allow_audit_events",
        "audit",
        |layer| layer.allow_audit_events.map(Value::Bool),
        Capability::AuditEvents,
        None,
    ),
    flag(
        "audit.include_sources",
        "audit",
        |layer| {
            layer
                .audit
                .as_ref()
                .and_then(|audit| audit.include_sources.map(Value::Bool))
        },
        || json!(false),
    ),
    Spec {
        kind: Kind::List,
        ..flag(
            "uptime.check",
            "uptime",
            |layer| {
                layer
                    .uptime
                    .as_ref()
                    .map(|uptime| Value::Array(uptime.check.iter().map(check_json).collect()))
            },
            || json!([]),
        )
    },
    flag(
        "registry_check.enabled",
        "image-freshness",
        |layer| layer.registry_check.map(|check| json!(check.enabled)),
        || json!(false),
    ),
    seconds(
        "registry_check.interval_secs",
        "image-freshness",
        |layer| layer.registry_check.map(|check| json!(check.interval_secs)),
        registry_bounds,
    ),
    Spec {
        kind: Kind::Text,
        ..flag(
            "nut.host",
            "ups",
            |layer| nut_field(layer, |nut| json!(nut.host)),
            no_default,
        )
    },
    Spec {
        kind: Kind::Port,
        ..flag(
            "nut.port",
            "ups",
            |layer| nut_field(layer, |nut| nut.port.map_or(Value::Null, Value::from)),
            || json!(DEFAULT_PORT),
        )
    },
    Spec {
        kind: Kind::Text,
        ..flag(
            "nut.ups",
            "ups",
            |layer| nut_field(layer, |nut| text_or_null(nut.ups.as_ref())),
            no_default,
        )
    },
    Spec {
        restart_on_host: true,
        ..flag(
            "enable_smart",
            "storage",
            |layer| layer.enable_smart.map(Value::Bool),
            || json!(false),
        )
    },
    seconds(
        "medium_interval_secs",
        "sampling",
        |layer| layer.medium_interval_secs.map(Value::from),
        medium_bounds,
    ),
    seconds(
        "slow_interval_secs",
        "sampling",
        |layer| layer.slow_interval_secs.map(Value::from),
        slow_bounds,
    ),
    grant(
        "allow_storage_scan",
        "storage",
        |layer| layer.allow_storage_scan.map(Value::Bool),
        Capability::StorageScan,
        None,
    ),
    grant(
        "allow_startup_inventory",
        "management",
        |layer| layer.allow_startup_inventory.map(Value::Bool),
        Capability::StartupInventory,
        None,
    ),
    write_grant(
        "allow_cleanup",
        |layer| layer.allow_cleanup.map(Value::Bool),
        Capability::Cleanup,
        None,
    ),
    write_grant(
        "allow_service_control",
        |layer| layer.allow_service_control.map(Value::Bool),
        Capability::ServiceControl,
        None,
    ),
    write_grant(
        "allow_benchmark",
        |layer| layer.allow_benchmark.map(Value::Bool),
        Capability::Benchmark,
        None,
    ),
    write_grant(
        "allow_stress",
        |layer| layer.allow_stress.map(Value::Bool),
        Capability::Stress,
        None,
    ),
    write_grant(
        "allow_docker_control",
        |layer| layer.allow_docker_control.map(Value::Bool),
        Capability::DockerControl,
        Some(workload_management),
    ),
    write_grant(
        "allow_k8s_control",
        |layer| layer.allow_k8s_control.map(Value::Bool),
        Capability::KubernetesControl,
        Some(workload_management),
    ),
    write_grant(
        "allow_process_kill",
        |layer| layer.allow_process_kill.map(Value::Bool),
        Capability::ProcessKill,
        Some(task_management),
    ),
    write_grant(
        "allow_log_read",
        |layer| layer.allow_log_read.map(Value::Bool),
        Capability::LogRead,
        Some(workload_management),
    ),
    Spec {
        raises_privilege_when: Some(true),
        ..flag(
            "control_enabled",
            "control",
            |layer| layer.control_enabled.map(Value::Bool),
            || json!(true),
        )
    },
    Spec {
        raises_privilege_when: Some(false),
        ..flag(
            "read_only",
            "control",
            |layer| layer.read_only.map(Value::Bool),
            || json!(false),
        )
    },
    Spec {
        editable: false,
        ..grant(
            "allow_task_management",
            "management",
            task_management,
            Capability::TaskManagement,
            None,
        )
    },
    Spec {
        editable: false,
        ..grant(
            "allow_workload_management",
            "management",
            workload_management,
            Capability::WorkloadManagement,
            None,
        )
    },
];

/// Why a key that exists in the file schema cannot be written by the app, or `None` when it can
/// or when the key is unknown.
pub(super) fn refusal(key: &str) -> Option<&'static str> {
    match key {
        "allow_remote_exec" => Some("allow_remote_exec is reserved and cannot be enabled"),
        "allow_updater" => Some("the desktop app updates itself, allow_updater cannot be set here"),
        "allow_task_management" | "allow_workload_management" => {
            Some("this switch belongs to the desktop app and is not stored in the settings file")
        }
        _ => None,
    }
}

/// The spec of an editable key given by its full name.
pub(super) fn editable(key: &str) -> Option<&'static Spec> {
    SPECS.iter().find(|spec| spec.editable && spec.key == key)
}

/// The keys of one table that can be edited, or `None` when `table` is not a table of the schema.
pub(super) fn table_keys(table: &str) -> Option<Vec<&'static str>> {
    let keys: Vec<&'static str> = SPECS
        .iter()
        .filter(|spec| spec.editable)
        .filter_map(|spec| spec.key.strip_prefix(table)?.strip_prefix('.'))
        .collect();
    (!keys.is_empty()).then_some(keys)
}

/// One uptime check in the spelling of the file.
pub(super) fn check_json(check: &CheckFileConfig) -> Value {
    let mut entry = serde_json::Map::new();
    entry.insert("name".into(), json!(check.name));
    entry.insert(
        "kind".into(),
        json!(match check.kind {
            CheckKind::Http => "http",
            CheckKind::Tcp => "tcp",
        }),
    );
    entry.insert("target".into(), json!(check.target));
    let optional = [
        ("interval_s", check.interval_s.map(Value::from)),
        ("timeout_s", check.timeout_s.map(Value::from)),
        ("expect_status", check.expect_status.map(Value::from)),
        ("allow_private", check.allow_private.map(Value::Bool)),
        (
            "failure_threshold",
            check.failure_threshold.map(Value::from),
        ),
    ];
    for (name, value) in optional {
        if let Some(value) = value {
            entry.insert(name.into(), value);
        }
    }
    Value::Object(entry)
}

/// The limits the agent applies to uptime checks, for the editor.
pub(super) fn uptime_limits() -> Value {
    let range =
        |min: Duration, max: Duration, default: Duration| Bounds::of(min, max, default).to_json();
    json!({
        "maxChecks": MAX_UPTIME_CHECKS,
        "nameMaxChars": MAX_CHECK_NAME_CHARS,
        "intervalSecs": range(CHECK_INTERVAL_MIN, CHECK_INTERVAL_MAX, CHECK_INTERVAL_DEFAULT),
        "timeoutSecs": range(CHECK_TIMEOUT_MIN, CHECK_TIMEOUT_MAX, CHECK_TIMEOUT_DEFAULT),
        "failureThreshold": {
            "min": 1,
            "max": FAILURE_THRESHOLD_MAX,
            "default": FAILURE_THRESHOLD_DEFAULT,
        },
    })
}
