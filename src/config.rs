//! The optional `config.toml` in the agent state directory and its environment twin.
//!
//! One schema serves three sources: the file, `NODESTATS_*` environment variables and the legacy
//! command-line switches. Unknown keys are rejected so a typo can never silently relax a safeguard.

use crate::hardware::power_devices::nut::NutSettings;
use crate::image_freshness::RegistryCheck;
use crate::network_config::{AuditFileConfig, UptimeFileConfig, VpnFileConfig};
use serde::Deserialize;
use std::{
    fs,
    io::{self, Read},
    path::Path,
    time::Duration,
};

/// File name of the agent configuration inside the state directory.
pub(crate) const CONFIG_FILE: &str = "config.toml";
const MAX_CONFIG_BYTES: u64 = 64 * 1024;
const ENV_PREFIX: &str = "NODESTATS_";

/// Bounds and defaults of the medium sampling tier.
pub(crate) const MEDIUM_INTERVAL_DEFAULT: Duration = Duration::from_secs(10);
pub(crate) const MEDIUM_INTERVAL_MIN: Duration = Duration::from_secs(2);
pub(crate) const MEDIUM_INTERVAL_MAX: Duration = Duration::from_secs(120);

/// Bounds and defaults of the slow sampling tier.
pub(crate) const SLOW_INTERVAL_DEFAULT: Duration = Duration::from_secs(300);
pub(crate) const SLOW_INTERVAL_MIN: Duration = Duration::from_secs(60);
pub(crate) const SLOW_INTERVAL_MAX: Duration = Duration::from_secs(3600);

/// Every key accepted in `config.toml`, in the snake case spelling used by the file.
///
/// The environment spells the same keys as `NODESTATS_` plus the upper-case key name.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct FileConfig {
    pub read_only: Option<bool>,
    pub allow_task_management: Option<bool>,
    pub allow_workload_management: Option<bool>,
    pub allow_docker_control: Option<bool>,
    pub allow_k8s_control: Option<bool>,
    pub allow_process_kill: Option<bool>,
    pub allow_log_read: Option<bool>,
    pub allow_benchmark: Option<bool>,
    pub allow_updater: Option<bool>,
    pub allow_cleanup: Option<bool>,
    pub allow_remote_exec: Option<bool>,
    pub medium_interval_secs: Option<u64>,
    pub slow_interval_secs: Option<u64>,
    pub enable_smart: Option<bool>,
    pub control_enabled: Option<bool>,
    pub allow_network_inventory: Option<bool>,
    pub allow_vpn_inventory: Option<bool>,
    pub allow_audit_events: Option<bool>,
    pub allow_traffic_summary: Option<bool>,
    pub vpn: Option<VpnFileConfig>,
    pub audit: Option<AuditFileConfig>,
    pub uptime: Option<UptimeFileConfig>,
    pub nut: Option<NutSettings>,
    pub registry_check: Option<RegistryCheck>,
}

/// The outcome of looking for `config.toml`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ConfigState {
    /// No file exists, so defaults apply.
    Missing,
    /// The file parsed and every key is known.
    Loaded(FileConfig),
    /// The file could not be read or parsed. The reason is safe to log.
    Invalid(String),
}

impl FileConfig {
    /// Reads the environment twin of the file schema.
    ///
    /// `lookup` returns the raw value of a variable. The first malformed value aborts the read so
    /// the caller can fail closed.
    pub(crate) fn from_env(lookup: &dyn Fn(&str) -> Option<String>) -> Result<Self, String> {
        let flag = |key: &str| parse_flag(&env_name(key), lookup(&env_name(key)));
        let seconds = |key: &str| parse_seconds(&env_name(key), lookup(&env_name(key)));
        Ok(Self {
            read_only: flag("read_only")?,
            allow_task_management: flag("allow_task_management")?,
            allow_workload_management: flag("allow_workload_management")?,
            allow_docker_control: flag("allow_docker_control")?,
            allow_k8s_control: flag("allow_k8s_control")?,
            allow_process_kill: flag("allow_process_kill")?,
            allow_log_read: flag("allow_log_read")?,
            allow_benchmark: flag("allow_benchmark")?,
            allow_updater: flag("allow_updater")?,
            allow_cleanup: flag("allow_cleanup")?,
            allow_remote_exec: flag("allow_remote_exec")?,
            medium_interval_secs: seconds("medium_interval_secs")?,
            slow_interval_secs: seconds("slow_interval_secs")?,
            enable_smart: flag("enable_smart")?,
            control_enabled: flag("control_enabled")?,
            allow_network_inventory: flag("allow_network_inventory")?,
            allow_vpn_inventory: flag("allow_vpn_inventory")?,
            allow_audit_events: flag("allow_audit_events")?,
            allow_traffic_summary: flag("allow_traffic_summary")?,
            nut: NutSettings::from_env(lookup)?,
            ..Self::default()
        })
    }
}

/// Reads and validates `config.toml` from `state_dir`.
///
/// A missing file is normal. Anything else that prevents a clean parse is reported as
/// [`ConfigState::Invalid`] so the policy can fail closed.
pub(crate) fn load(state_dir: &Path) -> ConfigState {
    let path = state_dir.join(CONFIG_FILE);
    let file = match fs::File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return ConfigState::Missing,
        Err(error) => return ConfigState::Invalid(format!("{CONFIG_FILE} is unreadable: {error}")),
    };
    match read_regular_file(file) {
        Ok(text) => parse(&text),
        Err(reason) => ConfigState::Invalid(format!("{CONFIG_FILE} is unreadable: {reason}")),
    }
}

/// Parses the text of a configuration file.
pub(crate) fn parse(text: &str) -> ConfigState {
    match toml::from_str::<FileConfig>(text) {
        Ok(config) => ConfigState::Loaded(config),
        Err(error) => {
            let line = error
                .span()
                .map(|span| text[..span.start.min(text.len())].matches('\n').count() + 1);
            ConfigState::Invalid(match line {
                Some(line) => format!("{CONFIG_FILE} line {line}: {}", error.message()),
                None => format!("{CONFIG_FILE}: {}", error.message()),
            })
        }
    }
}

fn read_regular_file(file: fs::File) -> Result<String, String> {
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err("not a regular file".into());
    }
    let mut text = String::new();
    file.take(MAX_CONFIG_BYTES + 1)
        .read_to_string(&mut text)
        .map_err(|error| error.to_string())?;
    if text.len() as u64 > MAX_CONFIG_BYTES {
        return Err(format!("larger than {MAX_CONFIG_BYTES} bytes"));
    }
    Ok(text)
}

fn env_name(key: &str) -> String {
    format!("{ENV_PREFIX}{}", key.to_ascii_uppercase())
}

fn parse_flag(name: &str, value: Option<String>) -> Result<Option<bool>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    match value.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Ok(Some(true)),
        "0" | "false" | "no" | "off" => Ok(Some(false)),
        _ => Err(format!("{name} must be true or false")),
    }
}

fn parse_seconds(name: &str, value: Option<String>) -> Result<Option<u64>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    value
        .trim()
        .parse()
        .map(Some)
        .map_err(|_| format!("{name} must be a whole number of seconds"))
}

/// Tier cadences and optional collectors resolved from configuration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Sampling {
    pub medium: Duration,
    pub slow: Duration,
    pub smart: bool,
    pub registry_check: RegistryCheck,
}

impl Default for Sampling {
    fn default() -> Self {
        Self {
            medium: MEDIUM_INTERVAL_DEFAULT,
            slow: SLOW_INTERVAL_DEFAULT,
            smart: false,
            registry_check: RegistryCheck::default(),
        }
    }
}

impl Sampling {
    /// Applies one configuration layer. Out-of-range cadences are clamped, never rejected.
    pub(crate) fn apply(&mut self, layer: &FileConfig) {
        if let Some(seconds) = layer.medium_interval_secs {
            self.medium =
                Duration::from_secs(seconds).clamp(MEDIUM_INTERVAL_MIN, MEDIUM_INTERVAL_MAX);
        }
        if let Some(seconds) = layer.slow_interval_secs {
            self.slow = Duration::from_secs(seconds).clamp(SLOW_INTERVAL_MIN, SLOW_INTERVAL_MAX);
        }
        if let Some(enabled) = layer.enable_smart {
            self.smart = enabled;
        }
        if let Some(check) = layer.registry_check {
            self.registry_check = check;
        }
    }

    /// Resolves the file layer first and the environment layer on top of it.
    ///
    /// A malformed file or environment contributes nothing, so cadences stay at their defaults.
    pub(crate) fn resolve(file: &ConfigState, env: &Result<FileConfig, String>) -> Self {
        let mut sampling = Self::default();
        if let ConfigState::Loaded(layer) = file {
            sampling.apply(layer);
        }
        if let Ok(layer) = env {
            sampling.apply(layer);
        }
        sampling
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn lookup(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(key, value)| ((*key).into(), (*value).into()))
            .collect();
        move |name| map.get(name).cloned()
    }

    #[test]
    fn parses_every_documented_key() {
        let text = "read_only = true\nallow_task_management = true\nallow_workload_management = false\n\
            allow_docker_control = true\nallow_k8s_control = true\nallow_process_kill = true\n\
            allow_log_read = true\nallow_benchmark = true\nallow_updater = true\n\
            allow_cleanup = true\nallow_remote_exec = false\nmedium_interval_secs = 7\n\
            slow_interval_secs = 600\nenable_smart = true\n";
        let ConfigState::Loaded(config) = parse(text) else {
            panic!("the documented keys must parse");
        };
        assert_eq!(config.read_only, Some(true));
        assert_eq!(config.allow_workload_management, Some(false));
        assert_eq!(config.allow_k8s_control, Some(true));
        assert_eq!(config.medium_interval_secs, Some(7));
        assert_eq!(config.enable_smart, Some(true));
    }

    #[test]
    fn unknown_keys_and_wrong_types_are_invalid_with_a_line_number() {
        let ConfigState::Invalid(reason) = parse("read_only = false\nallow_docker_contol = true\n")
        else {
            panic!("a typo must not be ignored");
        };
        assert!(reason.contains("line 2"), "{reason}");
        assert!(matches!(
            parse("allow_cleanup = \"yes\"\n"),
            ConfigState::Invalid(_)
        ));
        assert!(matches!(parse("not toml ["), ConfigState::Invalid(_)));
    }

    #[test]
    fn loads_missing_invalid_oversized_and_irregular_files() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load(dir.path()), ConfigState::Missing);

        fs::write(dir.path().join(CONFIG_FILE), "read_only = true\n").unwrap();
        assert!(matches!(load(dir.path()), ConfigState::Loaded(_)));

        fs::write(dir.path().join(CONFIG_FILE), vec![b'#'; 70_000]).unwrap();
        assert!(
            matches!(load(dir.path()), ConfigState::Invalid(reason) if reason.contains("larger"))
        );

        fs::write(dir.path().join(CONFIG_FILE), [0xff, 0xfe, 0x00]).unwrap();
        assert!(matches!(load(dir.path()), ConfigState::Invalid(_)));

        fs::remove_file(dir.path().join(CONFIG_FILE)).unwrap();
        fs::create_dir(dir.path().join(CONFIG_FILE)).unwrap();
        assert!(matches!(load(dir.path()), ConfigState::Invalid(_)));
    }

    #[test]
    fn environment_twin_reads_upper_case_keys_and_rejects_malformed_values() {
        let env = lookup(&[
            ("NODESTATS_READ_ONLY", "TRUE"),
            ("NODESTATS_ALLOW_DOCKER_CONTROL", "off"),
            ("NODESTATS_SLOW_INTERVAL_SECS", " 900 "),
        ]);
        let config = FileConfig::from_env(&env).unwrap();
        assert_eq!(config.read_only, Some(true));
        assert_eq!(config.allow_docker_control, Some(false));
        assert_eq!(config.slow_interval_secs, Some(900));
        assert_eq!(config.allow_cleanup, None);

        let bad = lookup(&[("NODESTATS_READ_ONLY", "maybe")]);
        assert!(
            FileConfig::from_env(&bad)
                .unwrap_err()
                .contains("NODESTATS_READ_ONLY")
        );
        let bad = lookup(&[("NODESTATS_MEDIUM_INTERVAL_SECS", "soon")]);
        assert!(FileConfig::from_env(&bad).is_err());
    }

    #[test]
    fn sampling_defaults_clamp_and_layer_in_priority_order() {
        let defaults = Sampling::resolve(&ConfigState::Missing, &Ok(FileConfig::default()));
        assert_eq!(defaults.medium, MEDIUM_INTERVAL_DEFAULT);
        assert_eq!(defaults.slow, SLOW_INTERVAL_DEFAULT);
        assert!(!defaults.smart);

        let file = ConfigState::Loaded(FileConfig {
            medium_interval_secs: Some(1),
            slow_interval_secs: Some(10_000),
            enable_smart: Some(true),
            ..FileConfig::default()
        });
        let env = Ok(FileConfig {
            medium_interval_secs: Some(15),
            ..FileConfig::default()
        });
        let resolved = Sampling::resolve(&file, &env);
        assert_eq!(resolved.medium, Duration::from_secs(15));
        assert_eq!(resolved.slow, SLOW_INTERVAL_MAX);
        assert!(resolved.smart);

        let invalid = Sampling::resolve(&ConfigState::Invalid("broken".into()), &Err("bad".into()));
        assert_eq!(invalid, Sampling::default());
    }
}
