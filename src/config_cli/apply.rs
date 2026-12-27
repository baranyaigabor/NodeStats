//! `config apply`: validates a JSON merge patch and replaces `desktop-settings.toml` atomically.
//!
//! The patch has the shape of the file, `{"vpn": {"wireguard": false}}`. A `null` removes a key or
//! a whole table, so the setting falls back to the layers below. Nothing is written unless every
//! key passes, and out-of-range numbers are clamped the way the agent clamps them.

use super::{
    Inputs,
    catalog::{self, Bounds},
    show,
};
use crate::{
    config::{
        self, BACKGROUND_ACCESS_FILE, ConfigState, FileConfig, MAX_CONFIG_BYTES, OVERLAY_FILE,
    },
    network_config::{MAX_CHECK_NAME_CHARS, MAX_UPTIME_CHECKS, NetworkSettings, UptimeFileConfig},
};
use serde_json::{Map, Value, json};
use std::{
    fs,
    io::{self, Read, Write},
    path::Path,
};
use toml::{Table, Value as Toml};

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

const HEADER: &str = "# Written by the NodeStats desktop app. Changes made here are overwritten.\n# Keys in config.toml, the environment and command-line switches take precedence.\n\n";

/// The result of one `apply`: the JSON body and whether the patch was accepted.
pub(super) struct Outcome {
    pub ok: bool,
    pub body: Value,
    /// Saved keys that a stronger layer keeps from taking effect, one sentence each.
    pub warnings: Vec<String>,
}

struct Problem {
    key: String,
    reason: String,
}

impl Problem {
    fn new(key: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            reason: reason.into(),
        }
    }
}

struct Clamp {
    key: String,
    requested: u64,
    applied: u64,
}

/// Validates `patch_text` and, when it is acceptable, stores it.
pub(super) fn run(inputs: &Inputs, patch_text: &str, master_switches: bool) -> Outcome {
    let before = show::document(inputs);
    let patch = match parse_patch(patch_text) {
        Ok(patch) => patch,
        Err(reason) => return rejected(vec![Problem::new("", reason)], before),
    };
    let (mut table, replaced_invalid) = read_overlay(&inputs.state_dir);
    let mut problems = check_patch(&patch, master_switches);
    if !problems.is_empty() {
        return rejected(problems, before);
    }
    merge_patch(&mut table, &patch, "", &mut problems);
    prune(&mut table);
    problems.extend(typing_problems(&table));
    let mut clamped = Vec::new();
    if problems.is_empty() {
        normalise(&mut table, &mut problems, &mut clamped);
    }
    if !problems.is_empty() {
        return rejected(problems, before);
    }
    if let Err(problem) = store(&inputs.state_dir, &table) {
        return rejected(vec![problem], before);
    }
    let after = show::document(inputs);
    Outcome {
        warnings: overridden(&patch, &after),
        ok: true,
        body: json!({
            "ok": true,
            "clamped": clamped
                .iter()
                .map(|clamp| json!({
                    "key": clamp.key,
                    "requested": clamp.requested,
                    "applied": clamp.applied,
                }))
                .collect::<Vec<_>>(),
            "restartRequired": restart_required(&before, &after),
            "replacedInvalidOverlay": replaced_invalid,
            "previousPolicyRevision": before["policy"]["revision"],
            "state": after,
        }),
    }
}

fn rejected(problems: Vec<Problem>, state: Value) -> Outcome {
    Outcome {
        warnings: Vec::new(),
        ok: false,
        body: json!({
            "ok": false,
            "errors": problems
                .iter()
                .map(|problem| json!({ "key": problem.key, "reason": problem.reason }))
                .collect::<Vec<_>>(),
            "state": state,
        }),
    }
}

fn parse_patch(text: &str) -> Result<Map<String, Value>, String> {
    if text.len() as u64 > MAX_CONFIG_BYTES {
        return Err(format!("the patch is larger than {MAX_CONFIG_BYTES} bytes"));
    }
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(patch)) => Ok(patch),
        Ok(_) => Err("the patch must be a JSON object".into()),
        Err(error) => Err(format!("the patch is not valid JSON: {error}")),
    }
}

/// The switches of the patch that were saved but do not decide the outcome, because `config.toml`, the
/// environment or a command line switch says otherwise.
fn overridden(patch: &Map<String, Value>, after: &Value) -> Vec<String> {
    let keys = after["keys"].as_array().map_or(&[][..], Vec::as_slice);
    keys.iter()
        .filter_map(|entry| {
            let key = entry["key"].as_str()?;
            let wanted = match key.split_once('.') {
                Some((table, name)) => patch.get(table)?.get(name)?,
                None => patch.get(key)?,
            }
            .as_bool()?;
            let source = match entry["source"].as_str()? {
                "background" => BACKGROUND_ACCESS_FILE,
                "file" => "config.toml",
                "env" => "an environment variable",
                "flag" => "a command line switch",
                _ => return None,
            };
            (entry["effective"] != json!(wanted)).then(|| {
                format!("{key} was saved but has no effect, because {source} sets it differently. Change it there.")
            })
        })
        .collect()
}

fn check_patch(patch: &Map<String, Value>, master_switches: bool) -> Vec<Problem> {
    let mut problems = Vec::new();
    for (key, value) in patch {
        if master_switches
            && matches!(
                key.as_str(),
                "allow_task_management" | "allow_workload_management"
            )
        {
            continue;
        }
        if let Some(reason) = catalog::refusal(key) {
            problems.push(Problem::new(key, reason));
        } else if let Some(allowed) = catalog::table_keys(key) {
            match value {
                Value::Null => {}
                Value::Object(inner) => {
                    for name in inner
                        .keys()
                        .filter(|name| !allowed.contains(&name.as_str()))
                    {
                        problems.push(Problem::new(format!("{key}.{name}"), "unknown key"));
                    }
                }
                _ => problems.push(Problem::new(key, "must be an object or null")),
            }
        } else if catalog::editable(key).is_none() {
            problems.push(Problem::new(key, "unknown key"));
        }
    }
    problems
}

fn merge_patch(
    target: &mut Table,
    patch: &Map<String, Value>,
    path: &str,
    problems: &mut Vec<Problem>,
) {
    for (key, value) in patch {
        let full = if path.is_empty() {
            key.clone()
        } else {
            format!("{path}.{key}")
        };
        match value {
            Value::Null => {
                target.remove(key);
            }
            Value::Object(inner) => {
                let slot = target
                    .entry(key.clone())
                    .or_insert_with(|| Toml::Table(Table::new()));
                if !slot.is_table() {
                    *slot = Toml::Table(Table::new());
                }
                if let Some(table) = slot.as_table_mut() {
                    merge_patch(table, inner, &full, problems);
                }
            }
            other => match to_toml(other) {
                Ok(converted) => {
                    target.insert(key.clone(), converted);
                }
                Err(reason) => problems.push(Problem::new(full, reason)),
            },
        }
    }
}

fn to_toml(value: &Value) -> Result<Toml, String> {
    match value {
        Value::Null => Err("null is not allowed inside a list".into()),
        Value::Bool(flag) => Ok(Toml::Boolean(*flag)),
        Value::String(text) => Ok(Toml::String(text.clone())),
        Value::Number(number) => number
            .as_i64()
            .map(Toml::Integer)
            .ok_or_else(|| "numbers must be whole and fit 64 bits".to_owned()),
        Value::Array(items) => items
            .iter()
            .map(to_toml)
            .collect::<Result<Vec<_>, _>>()
            .map(Toml::Array),
        Value::Object(fields) => fields
            .iter()
            .filter(|(_, field)| !field.is_null())
            .map(|(name, field)| to_toml(field).map(|converted| (name.clone(), converted)))
            .collect::<Result<Table, _>>()
            .map(Toml::Table),
    }
}

fn prune(table: &mut Table) {
    if let Some(uptime) = table.get_mut("uptime").and_then(Toml::as_table_mut)
        && uptime
            .get("check")
            .and_then(Toml::as_array)
            .is_some_and(Vec::is_empty)
    {
        uptime.remove("check");
    }
    table.retain(|_, value| value.as_table().is_none_or(|inner| !inner.is_empty()));
}

fn probe(table: Table) -> Result<(), String> {
    Toml::Table(table)
        .try_into::<FileConfig>()
        .map(|_| ())
        .map_err(|error| error.message().to_owned())
}

fn single(key: &str, value: Toml) -> Table {
    let mut table = Table::new();
    table.insert(key.to_owned(), value);
    table
}

fn typing_problems(candidate: &Table) -> Vec<Problem> {
    let mut problems = Vec::new();
    for (key, value) in candidate {
        match (key.as_str(), value) {
            ("vpn" | "audit" | "registry_check", Toml::Table(inner)) => {
                for (name, field) in inner {
                    let probed = probe(single(key, Toml::Table(single(name, field.clone()))));
                    if let Err(reason) = probed {
                        problems.push(Problem::new(format!("{key}.{name}"), reason));
                    }
                }
            }
            ("uptime", Toml::Table(inner)) => match inner.get("check") {
                Some(Toml::Array(entries)) => {
                    for (index, entry) in entries.iter().enumerate() {
                        let wrapped = single(
                            "uptime",
                            Toml::Table(single("check", Toml::Array(vec![entry.clone()]))),
                        );
                        if let Err(reason) = probe(wrapped) {
                            problems.push(Problem::new(format!("uptime.check[{index}]"), reason));
                        }
                    }
                }
                Some(_) => problems.push(Problem::new("uptime.check", "must be a list")),
                None => {}
            },
            _ => {
                if let Err(reason) = probe(single(key, value.clone())) {
                    problems.push(Problem::new(key, reason));
                }
            }
        }
    }
    problems
}

fn normalise(table: &mut Table, problems: &mut Vec<Problem>, clamped: &mut Vec<Clamp>) {
    let Ok(config) = Toml::Table(table.clone()).try_into::<FileConfig>() else {
        problems.push(Problem::new("", "the settings could not be read back"));
        return;
    };
    clamp_seconds(table, clamped);
    check_nut(&config, problems);
    check_uptime(table, &config, problems, clamped);
    if let Err(reason) = config::validate_overlay(&config) {
        problems.push(Problem::new("", reason));
    }
}

fn clamp_seconds(table: &mut Table, clamped: &mut Vec<Clamp>) {
    for spec in catalog::SPECS.iter().filter(|spec| spec.editable) {
        let Some(bounds) = spec.bounds else {
            continue;
        };
        let mut path = spec.key.split('.');
        let (Some(first), second) = (path.next(), path.next()) else {
            continue;
        };
        let slot = match second {
            Some(second) => table
                .get_mut(first)
                .and_then(Toml::as_table_mut)
                .and_then(|inner| inner.get_mut(second)),
            None => table.get_mut(first),
        };
        if let Some(slot) = slot {
            clamp_slot(spec.key, slot, bounds(), clamped);
        }
    }
}

fn clamp_slot(key: &str, slot: &mut Toml, bounds: Bounds, clamped: &mut Vec<Clamp>) {
    let Some(requested) = slot
        .as_integer()
        .and_then(|value| u64::try_from(value).ok())
    else {
        return;
    };
    let applied = bounds.clamp(requested);
    if applied != requested {
        *slot = Toml::Integer(i64::try_from(applied).unwrap_or(i64::MAX));
        clamped.push(Clamp {
            key: key.to_owned(),
            requested,
            applied,
        });
    }
}

fn check_nut(config: &FileConfig, problems: &mut Vec<Problem>) {
    let Some(nut) = &config.nut else {
        return;
    };
    if let Err(reason) = nut.endpoint() {
        let key = if reason.contains("host") {
            "nut.host"
        } else if reason.contains("port") {
            "nut.port"
        } else {
            "nut.ups"
        };
        problems.push(Problem::new(key, reason));
    }
}

fn resolve_checks(config: &FileConfig, count: usize) -> NetworkSettings {
    let check = config
        .uptime
        .as_ref()
        .map(|uptime| uptime.check[..count].to_vec())
        .unwrap_or_default();
    NetworkSettings::resolve(&ConfigState::Loaded(FileConfig {
        uptime: Some(UptimeFileConfig { check }),
        ..FileConfig::default()
    }))
}

fn check_uptime(
    table: &mut Table,
    config: &FileConfig,
    problems: &mut Vec<Problem>,
    clamped: &mut Vec<Clamp>,
) {
    let Some(uptime) = &config.uptime else {
        return;
    };
    let total = uptime.check.len();
    if total > MAX_UPTIME_CHECKS {
        problems.push(Problem::new(
            "uptime.check",
            format!("at most {MAX_UPTIME_CHECKS} checks can run"),
        ));
        return;
    }
    let mut long_names = false;
    for (index, entry) in uptime.check.iter().enumerate() {
        if entry.name.chars().count() > MAX_CHECK_NAME_CHARS {
            long_names = true;
            problems.push(Problem::new(
                format!("uptime.check[{index}]"),
                format!("the name is longer than {MAX_CHECK_NAME_CHARS} characters"),
            ));
        }
    }
    if long_names {
        return;
    }
    let accepted = resolve_checks(config, total).uptime.checks;
    let mut seen_rejected = 0;
    let mut next_accepted = 0;
    for index in 0..total {
        let rejected = resolve_checks(config, index + 1).uptime.rejected;
        if rejected.len() > seen_rejected {
            seen_rejected = rejected.len();
            let reason = rejected.last().map(|check| check.reason.clone());
            problems.push(Problem::new(
                format!("uptime.check[{index}]"),
                reason.unwrap_or_default(),
            ));
            continue;
        }
        let Some(check) = accepted.get(next_accepted) else {
            continue;
        };
        next_accepted += 1;
        let Some(entry) = table
            .get_mut("uptime")
            .and_then(Toml::as_table_mut)
            .and_then(|inner| inner.get_mut("check"))
            .and_then(Toml::as_array_mut)
            .and_then(|entries| entries.get_mut(index))
            .and_then(Toml::as_table_mut)
        else {
            continue;
        };
        let applied = [
            ("interval_s", check.interval.as_secs()),
            ("timeout_s", check.timeout.as_secs()),
            ("failure_threshold", u64::from(check.failure_threshold)),
        ];
        for (name, applied) in applied {
            if let Some(slot) = entry.get_mut(name) {
                let bounds = Bounds {
                    min: applied,
                    max: applied,
                    default: applied,
                };
                clamp_slot(
                    &format!("uptime.check[{index}].{name}"),
                    slot,
                    bounds,
                    clamped,
                );
            }
        }
    }
}

fn read_text(path: &Path) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let mut text = String::new();
    file.take(MAX_CONFIG_BYTES + 1)
        .read_to_string(&mut text)
        .ok()?;
    (text.len() as u64 <= MAX_CONFIG_BYTES).then_some(text)
}

fn read_overlay(state_dir: &Path) -> (Table, bool) {
    match config::load_overlay(state_dir) {
        ConfigState::Missing => (Table::new(), false),
        ConfigState::Invalid(_) => (Table::new(), true),
        ConfigState::Loaded(_) => read_text(&state_dir.join(OVERLAY_FILE))
            .and_then(|text| toml::from_str::<Table>(&text).ok())
            .map_or_else(|| (Table::new(), true), |table| (table, false)),
    }
}

fn store(state_dir: &Path, table: &Table) -> Result<(), Problem> {
    let path = state_dir.join(OVERLAY_FILE);
    if table.is_empty() {
        return match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(Problem::new(
                "",
                format!("could not remove the settings: {error}"),
            )),
        };
    }
    let body = toml::to_string(table)
        .map_err(|error| Problem::new("", format!("could not write the settings: {error}")))?;
    let text = format!("{HEADER}{body}");
    if text.len() as u64 > MAX_CONFIG_BYTES {
        return Err(Problem::new(
            "",
            format!("the settings exceed {MAX_CONFIG_BYTES} bytes"),
        ));
    }
    if read_text(&path).as_deref() == Some(text.as_str()) {
        return Ok(());
    }
    write_atomic(state_dir, &path, &text)
        .map_err(|error| Problem::new("", format!("could not write the settings: {error}")))
}

fn create_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(dir)
}

fn write_atomic(dir: &Path, path: &Path, text: &str) -> io::Result<()> {
    create_private_dir(dir)?;
    let mut file = tempfile::Builder::new()
        .prefix(".desktop-settings")
        .suffix(".tmp")
        .tempfile_in(dir)?;
    #[cfg(unix)]
    fs::set_permissions(file.path(), fs::Permissions::from_mode(0o600))?;
    file.write_all(text.as_bytes())?;
    file.as_file().sync_all()?;
    file.persist(path).map(|_| ()).map_err(|error| error.error)
}

fn restart_required(before: &Value, after: &Value) -> bool {
    let (Some(before), Some(after)) = (before["keys"].as_array(), after["keys"].as_array()) else {
        return false;
    };
    before.iter().zip(after).any(|(old, new)| {
        new["restartRequired"] == json!(true) && old["effective"] != new["effective"]
    })
}
