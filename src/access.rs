//! What the person installing the agent lets this machine do.
//!
//! `nodestats setup --allow` turns the choice into a file in the state directory of the background agent, on the host
//! itself. The server neither asks for it nor stores it, and nothing in an enrollment token carries it. Without the
//! switch nothing is written, which leaves the agent at its defaults.
//!
//! The desktop app keeps its collector's settings in the same directory, so the choice goes to
//! `background-access.toml`, which only the background agent reads. The Windows service has a directory of its own,
//! where the choice is its `config.toml`.
//!
//! A configuration that already exists is never changed. The run reports how it differs from the choice instead.

use crate::{
    config::{BACKGROUND_ACCESS_FILE, CONFIG_FILE, ConfigState, FileConfig, Layers, OVERLAY_FILE},
    policy::{Capability, EntryPoint, Flags, Grants, Policy},
};
use anyhow::{Context, Result, bail};
use clap::ValueEnum;
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

/// The file the choice is written to.
const CHOICE_FILE: &str = if cfg!(target_os = "windows") {
    CONFIG_FILE
} else {
    BACKGROUND_ACCESS_FILE
};

const HEADER: &str = "# Written by nodestats setup on this machine, from its --allow switch.\n# Edit this file to change what the background agent may do here. The agent reads it again within seconds.\n\n";

/// One thing the install command can allow. `allow_remote_exec` and `allow_updater` have no name here on purpose.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub(crate) enum Access {
    /// Send the names of the busiest processes. Force quit stays off.
    Processes,
    /// Start, stop and restart Docker containers.
    DockerControl,
    /// Start, stop and restart Kubernetes workloads.
    KubernetesControl,
    /// Read the recent logs of containers and pods.
    Logs,
    /// Remove unused Docker data. Needs docker-control.
    Cleanup,
    /// Run the benchmark.
    Benchmark,
    /// Run the stress and stability tests.
    Stress,
    /// Send the listening ports.
    NetworkInventory,
    /// Send the VPN and mesh peers.
    VpnInventory,
    /// Send login and audit events.
    AuditEvents,
    /// Read open connections to draw the service map.
    TrafficSummary,
    /// Read the health of the drives.
    DriveHealth,
}

#[cfg(any(target_os = "windows", test))]
impl Access {
    /// The name the command line takes.
    pub(crate) fn name(self) -> String {
        self.to_possible_value()
            .map(|value| value.get_name().to_owned())
            .unwrap_or_default()
    }
}

/// The list as one `--allow` value.
#[cfg(target_os = "windows")]
pub(crate) fn joined(choices: &[Access]) -> String {
    choices
        .iter()
        .map(|choice| choice.name())
        .collect::<Vec<_>>()
        .join(",")
}

/// Refuses a choice that could not work, before anything is paired or installed.
pub(crate) fn validate(choices: &[Access]) -> Result<()> {
    if choices.contains(&Access::Cleanup) && !choices.contains(&Access::DockerControl) {
        bail!(
            "Cleanup removes Docker data, so it needs docker-control. Add docker-control to --allow or leave cleanup out."
        );
    }
    Ok(())
}

/// The configuration keys that express the choice, in the order they are written.
fn entries(choices: &[Access]) -> Vec<(&'static str, bool)> {
    let has = |choice| choices.contains(&choice);
    let mut entries = Vec::new();
    if has(Access::Processes) {
        entries.push(("allow_task_management", true));
        entries.push(("allow_process_kill", false));
    }
    let workloads = [
        ("allow_docker_control", Access::DockerControl),
        ("allow_k8s_control", Access::KubernetesControl),
        ("allow_log_read", Access::Logs),
    ];
    // The master switch grants all three, so each one is written to say which were chosen.
    if workloads.iter().any(|(_, choice)| has(*choice)) {
        entries.push(("allow_workload_management", true));
        entries.extend(workloads.map(|(key, choice)| (key, has(choice))));
    }
    entries.extend(
        [
            ("allow_cleanup", Access::Cleanup),
            ("allow_benchmark", Access::Benchmark),
            ("allow_stress", Access::Stress),
            ("allow_network_inventory", Access::NetworkInventory),
            ("allow_vpn_inventory", Access::VpnInventory),
            ("allow_audit_events", Access::AuditEvents),
            ("allow_traffic_summary", Access::TrafficSummary),
            ("enable_smart", Access::DriveHealth),
        ]
        .into_iter()
        .filter(|(_, choice)| has(*choice))
        .map(|(key, _)| (key, true)),
    );
    entries
}

fn capability(key: &str) -> Option<Capability> {
    Some(match key {
        "allow_task_management" => Capability::TaskManagement,
        "allow_process_kill" => Capability::ProcessKill,
        "allow_workload_management" => Capability::WorkloadManagement,
        "allow_docker_control" => Capability::DockerControl,
        "allow_k8s_control" => Capability::KubernetesControl,
        "allow_log_read" => Capability::LogRead,
        "allow_cleanup" => Capability::Cleanup,
        "allow_benchmark" => Capability::Benchmark,
        "allow_stress" => Capability::Stress,
        "allow_network_inventory" => Capability::NetworkInventory,
        "allow_vpn_inventory" => Capability::VpnInventory,
        "allow_audit_events" => Capability::AuditEvents,
        "allow_traffic_summary" => Capability::TrafficSummary,
        _ => return None,
    })
}

/// What the files of the state directory allow a background agent, before any switch or environment variable.
fn resolved(layers: &Layers) -> (Policy, bool) {
    let policy = Policy::resolve_layered(
        EntryPoint::Host,
        layers,
        &Ok(FileConfig::default()),
        Flags::default(),
    );
    let smart = match layers.merged() {
        ConfigState::Loaded(layer) => layer.enable_smart == Some(true),
        ConfigState::Missing | ConfigState::Invalid(_) => false,
    };
    (policy, smart)
}

/// What is granted and not named by `asked`, in words.
fn allowed_beyond(
    grants: &Grants,
    smart: bool,
    asked: &[(&'static str, bool)],
) -> Vec<&'static str> {
    let named = |wanted: Option<Capability>| asked.iter().any(|(key, _)| capability(key) == wanted);
    let mut beyond: Vec<&'static str> = [
        (Capability::TaskManagement, "process list"),
        (Capability::ProcessKill, "force quit"),
        (Capability::DockerControl, "Docker control"),
        (Capability::KubernetesControl, "Kubernetes control"),
        (Capability::LogRead, "workload logs"),
        (Capability::Cleanup, "cleanup"),
        (Capability::ServiceControl, "service control"),
        (Capability::Benchmark, "benchmark"),
        (Capability::Stress, "stress tests"),
        (Capability::Updater, "remote update"),
        (Capability::NetworkInventory, "listening ports"),
        (Capability::VpnInventory, "VPN inventory"),
        (Capability::AuditEvents, "audit events"),
        (Capability::TrafficSummary, "service map traffic"),
        (Capability::StartupInventory, "startup items"),
    ]
    .into_iter()
    .filter(|&(capability, _)| {
        grants.get(capability)
            && capability
                .prerequisite()
                .is_none_or(|master| grants.get(master))
            && !named(Some(capability))
    })
    .map(|(_, label)| label)
    .collect();
    // Drive health is the one choice that is not a capability.
    if smart && !named(None) {
        beyond.push("drive health");
    }
    beyond
}

fn on_off(value: bool) -> &'static str {
    if value { "on" } else { "off" }
}

fn differences(layers: &Layers, asked: &[(&'static str, bool)]) -> Vec<String> {
    let (policy, smart) = resolved(layers);
    asked
        .iter()
        .filter_map(|&(key, wanted)| {
            let current =
                capability(key).map_or(smart, |capability| policy.grants().get(capability));
            (current != wanted).then(|| {
                format!(
                    "  {key}: {} here, the command asked for {}",
                    on_off(current),
                    on_off(wanted)
                )
            })
        })
        .collect()
}

/// Writes `text` as the file of the choice unless one appeared in the meantime, which is reported as `false`.
fn create_choice(state_dir: &Path, text: &str) -> io::Result<bool> {
    let mut file = tempfile::Builder::new()
        .prefix(".access")
        .suffix(".tmp")
        .tempfile_in(state_dir)?;
    file.write_all(text.as_bytes())?;
    file.as_file().sync_all()?;
    match file.persist_noclobber(state_dir.join(CHOICE_FILE)) {
        Ok(_) => Ok(true),
        Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        Err(error) => Err(error.error),
    }
}

fn kept(state_dir: &Path, layers: &Layers, asked: &[(&'static str, bool)]) -> String {
    let at = |name: &str| state_dir.join(name).display().to_string();
    let exists = |state: &ConfigState| !matches!(state, ConfigState::Missing);
    let (source, edit) = if exists(&layers.file) {
        (at(CONFIG_FILE), at(CONFIG_FILE))
    } else if exists(&layers.background) {
        (at(CHOICE_FILE), at(CHOICE_FILE))
    } else {
        (at(OVERLAY_FILE), at(CHOICE_FILE))
    };
    let differences = differences(layers, asked);
    let (policy, smart) = resolved(layers);
    let beyond = allowed_beyond(policy.grants(), smart, asked);
    let mut report = format!("Access: kept the choices in {source} and changed nothing.");
    if !differences.is_empty() {
        report.push_str(" They differ from the install command:\n");
        report.push_str(&differences.join("\n"));
    } else if beyond.is_empty() {
        report.push_str(" They already match the install command.");
    } else {
        report.push_str(" Everything the install command asked for is set that way.");
    }
    if !beyond.is_empty() {
        report.push_str(&format!(
            "\nThis machine also allows {}.",
            beyond.join(", ")
        ));
    }
    if !differences.is_empty() || !beyond.is_empty() {
        report.push_str(&format!("\nTo change them, edit {edit}."));
    }
    if policy.read_only() {
        report.push_str("\nread_only is on, so every action stays blocked.");
    }
    report
}

/// Applies the choice of the install command to the state directory of the background agent.
///
/// Returns what to tell the person at the terminal, or `None` when there is nothing to say. It writes the choice
/// only when it is not empty and no file of this machine has decided anything about access yet.
pub(crate) fn apply(state_dir: &Path, choices: &[Access]) -> Result<Option<String>> {
    validate(choices)?;
    let load = || Layers::load_for(state_dir, EntryPoint::Host);
    let layers = load();
    for (name, state) in [
        (CONFIG_FILE, &layers.file),
        (BACKGROUND_ACCESS_FILE, &layers.background),
    ] {
        if let ConfigState::Invalid(reason) = state {
            return Ok(Some(format!(
                "Access: left the configuration as it is because it cannot be read. {reason}\nThe agent stays read-only until {} is fixed.",
                state_dir.join(name).display()
            )));
        }
    }
    let asked = entries(choices);
    if asked.is_empty() {
        let (policy, smart) = resolved(&layers);
        let allowed = allowed_beyond(policy.grants(), smart, &[]);
        return Ok((!allowed.is_empty()).then(|| {
            format!(
                "Access: this machine already allows {}. Setup did not change that.",
                allowed.join(", ")
            )
        }));
    }
    let chosen_before = !matches!(layers.file, ConfigState::Missing)
        || !matches!(layers.background, ConfigState::Missing)
        || matches!(&layers.overlay, ConfigState::Loaded(layer) if layer.decides_access());
    if chosen_before {
        return Ok(Some(kept(state_dir, &layers, &asked)));
    }
    let body: String = asked
        .iter()
        .map(|(key, value)| format!("{key} = {value}\n"))
        .collect();
    fs::create_dir_all(state_dir).with_context(|| format!("Opening {}", state_dir.display()))?;
    let path = state_dir.join(CHOICE_FILE);
    let created = create_choice(state_dir, &format!("{HEADER}{body}"))
        .with_context(|| format!("Writing {}", path.display()))?;
    if !created {
        return Ok(Some(kept(state_dir, &load(), &asked)));
    }
    let (policy, smart) = resolved(&load());
    Ok(Some(format!(
        "Access: wrote {}. This machine now allows {}.",
        path.display(),
        allowed_beyond(policy.grants(), smart, &[]).join(", ")
    )))
}

#[cfg(test)]
mod tests;
