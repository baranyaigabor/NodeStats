//! The JSON document `config show` prints and `config apply` returns after a change.

use super::{
    Inputs, SCHEMA_VERSION,
    catalog::{self, Spec},
};
use crate::{
    config::{BACKGROUND_ACCESS_FILE, CONFIG_FILE, ConfigState, FileConfig, Layers, OVERLAY_FILE},
    network_config::NetworkSettings,
    policy::{EntryPoint, Policy},
};
use serde_json::{Value, json};
use std::path::Path;

/// The names of the layers from the lowest to the highest precedence.
const LAYER_NAMES: [&str; 5] = ["overlay", "background", "file", "env", "flag"];

/// Resolves the settings of one agent and describes every key.
pub(super) fn document(inputs: &Inputs) -> Value {
    let layers = Layers::load_for(&inputs.state_dir, inputs.entry);
    let env = FileConfig::from_env(&inputs.lookup);
    let flags = inputs.flags.layer();
    let policy = Policy::resolve_layered(inputs.entry, &layers, &env, inputs.flags);
    let stack = [
        loaded(&layers.overlay),
        loaded(&layers.background),
        loaded(&layers.file),
        env.as_ref().ok(),
        Some(&flags),
    ];
    let keys: Vec<Value> = catalog::SPECS
        .iter()
        .map(|spec| describe(spec, &stack, &policy, inputs))
        .collect();
    let network = NetworkSettings::resolve(&layers.merged());
    let mut files = json!({
        "overlay": file_report(&inputs.state_dir, OVERLAY_FILE, &layers.overlay),
        "file": file_report(&inputs.state_dir, CONFIG_FILE, &layers.file),
    });
    if inputs.entry == EntryPoint::Host {
        files["background"] = file_report(
            &inputs.state_dir,
            BACKGROUND_ACCESS_FILE,
            &layers.background,
        );
    }
    json!({
        "schemaVersion": SCHEMA_VERSION,
        "stateDir": inputs.state_dir,
        "entry": entry_name(inputs),
        "files": files,
        "envInvalidReason": env.as_ref().err(),
        "policy": {
            "readOnly": policy.read_only(),
            "invalidReason": policy.invalid_reason(),
            "revision": policy.revision(),
        },
        "limits": { "uptime": catalog::uptime_limits() },
        "keys": keys,
        "uptimeRejected": network
            .uptime
            .rejected
            .iter()
            .map(|check| json!({ "name": check.name, "reason": check.reason }))
            .collect::<Vec<_>>(),
    })
}

fn entry_name(inputs: &Inputs) -> &'static str {
    match inputs.entry {
        EntryPoint::Host => "host",
        EntryPoint::DesktopLocal => "desktop-local",
    }
}

fn loaded(state: &ConfigState) -> Option<&FileConfig> {
    match state {
        ConfigState::Loaded(layer) => Some(layer),
        ConfigState::Missing | ConfigState::Invalid(_) => None,
    }
}

fn file_report(dir: &Path, name: &str, state: &ConfigState) -> Value {
    let (label, reason) = match state {
        ConfigState::Missing => ("missing", None),
        ConfigState::Loaded(_) => ("loaded", None),
        ConfigState::Invalid(reason) => ("invalid", Some(reason.as_str())),
    };
    json!({ "path": dir.join(name), "state": label, "invalidReason": reason })
}

fn describe(
    spec: &Spec,
    stack: &[Option<&FileConfig>; 5],
    policy: &Policy,
    inputs: &Inputs,
) -> Value {
    let reads: Vec<Option<Value>> = stack
        .iter()
        .map(|layer| layer.and_then(|layer| (spec.read)(layer)))
        .collect();
    let touches: Vec<bool> = stack
        .iter()
        .zip(&reads)
        .map(|(layer, read)| {
            read.is_some()
                || layer
                    .zip(spec.parent)
                    .is_some_and(|(layer, parent)| parent(layer).is_some())
        })
        .collect();
    let source = source_of(spec, &reads, &touches);
    let effective = effective_of(spec, &reads, policy);
    let layer_values: serde_json::Map<String, Value> = LAYER_NAMES
        .iter()
        .zip(reads)
        .map(|(name, read)| ((*name).to_owned(), read.unwrap_or(Value::Null)))
        .collect();
    let mut entry = json!({
        "key": spec.key,
        "group": spec.group,
        "kind": spec.kind.name(),
        "editable": spec.editable,
        "locked": spec.editable && matches!(source, "background" | "file" | "env" | "flag"),
        "restartRequired": spec.restart_on_host && inputs.entry == EntryPoint::Host,
        "raisesPrivilegeWhen": spec.raises_privilege_when,
        "layers": layer_values,
        "effective": effective,
        "source": source,
    });
    if let Some(bounds) = spec.bounds {
        entry["bounds"] = bounds().to_json();
    }
    entry
}

fn source_of(spec: &Spec, reads: &[Option<Value>], touches: &[bool]) -> &'static str {
    if spec.key == "read_only" {
        let sticky = reads
            .iter()
            .rposition(|read| read.as_ref().is_some_and(|value| value == &json!(true)));
        if let Some(index) = sticky {
            return LAYER_NAMES[index];
        }
    }
    touches
        .iter()
        .rposition(|touched| *touched)
        .map_or("default", |index| LAYER_NAMES[index])
}

fn effective_of(spec: &Spec, reads: &[Option<Value>], policy: &Policy) -> Value {
    if let Some(capability) = spec.capability {
        return Value::Bool(policy.grants().get(capability));
    }
    if spec.key == "read_only" {
        return Value::Bool(policy.read_only());
    }
    let set = reads
        .iter()
        .rev()
        .flatten()
        .find(|value| !value.is_null())
        .cloned();
    match (set, spec.bounds) {
        (Some(value), Some(bounds)) => value
            .as_u64()
            .map_or(value, |seconds| json!(bounds().clamp(seconds))),
        (Some(value), None) => value,
        (None, Some(bounds)) => json!(bounds().default),
        (None, None) => (spec.default)(),
    }
}
