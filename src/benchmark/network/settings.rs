//! The settings of this machine for the speed test: the most bytes one phase may move, and the certificate authorities
//! that the TLS servers of the list must chain to. They come from the `[network_speed_test]` table of `config.toml`
//! and the `SPEEDTEST_MAX_BYTES_PER_PHASE` environment variable, which wins. Invalid values refuse the run, they are
//! never clamped. The table has no other key: no server of this machine's choosing can be measured.

use crate::config::{ConfigState, NetworkSpeedTestFileConfig};
use rustls::RootCertStore;
use std::path::Path;

/// The public measuring network of Apple, the one the macOS `networkQuality` tool uses. Every run tries it first.
pub(crate) const APPLE_URL: &str = "https://mensura.cdn-apple.com";
/// The public list of LibreSpeed servers. A run reads it only when Apple's network cannot be measured.
pub(crate) const LIST_URL: &str = "https://librespeed.org/backend-servers/servers.php";
const GIB: u64 = 1024 * 1024 * 1024;
/// The most bytes one phase moves when the settings name no limit: the safety cap of 16 GiB.
pub(crate) const DEFAULT_MAX_PHASE_BYTES: u64 = 16 * GIB;
/// The smallest and largest phase limit a setting may name.
pub(crate) const MIN_PHASE_BYTES: u64 = 1024 * 1024;
pub(crate) const MAX_PHASE_BYTES: u64 = 16 * GIB;
/// The environment variable that overrides `max_phase_bytes` of the file.
pub(crate) const ENV_MAX_PHASE_BYTES: &str = "SPEEDTEST_MAX_BYTES_PER_PHASE";

/// The validated settings of this machine for the speed test.
pub(crate) struct NetworkConfig {
    /// The most bytes one phase moves. A run may lower it, never raise it.
    pub max_phase_bytes: u64,
    /// The origin of Apple's network. Fixed in production; `None` in the tests that cover the list alone.
    pub apple_url: Option<String>,
    /// The address of the public list. Fixed in production; the tests point it at a local server.
    pub list_url: String,
    /// The certificate authorities that the TLS servers must chain to.
    pub roots: RootCertStore,
}

impl NetworkConfig {
    /// The settings of the machine in `state_dir`, read from its `config.toml` and the process environment.
    pub(crate) fn load(state_dir: &Path) -> Result<Self, String> {
        let file = crate::config::load_merged(state_dir);
        Self::resolve(&file, &|name| std::env::var(name).ok())
    }

    /// Resolves the settings from a parsed file and an environment lookup. Tests use the lookup directly.
    pub(crate) fn resolve(
        file: &ConfigState,
        lookup: &dyn Fn(&str) -> Option<String>,
    ) -> Result<Self, String> {
        let table = match file {
            ConfigState::Loaded(layer) => layer.network_speed_test.clone().unwrap_or_default(),
            ConfigState::Missing => NetworkSpeedTestFileConfig::default(),
            ConfigState::Invalid(reason) => {
                return Err(format!("The speed test settings are not valid: {reason}"));
            }
        };
        Self::from_table(&table, lookup)
    }

    fn from_table(
        table: &NetworkSpeedTestFileConfig,
        lookup: &dyn Fn(&str) -> Option<String>,
    ) -> Result<Self, String> {
        let mut max_phase_bytes =
            validate_phase_bytes(table.max_phase_bytes.unwrap_or(DEFAULT_MAX_PHASE_BYTES))?;
        if let Some(text) = lookup(ENV_MAX_PHASE_BYTES) {
            let value = text
                .trim()
                .parse::<u64>()
                .map_err(|_| format!("{ENV_MAX_PHASE_BYTES} is not a number of bytes"))?;
            max_phase_bytes = validate_phase_bytes(value)?;
        }
        Ok(Self {
            max_phase_bytes,
            apple_url: Some(APPLE_URL.to_owned()),
            list_url: LIST_URL.to_owned(),
            roots: RootCertStore {
                roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
            },
        })
    }
}

/// Refuses a phase limit outside the range the specification allows.
pub(crate) fn validate_phase_bytes(bytes: u64) -> Result<u64, String> {
    if (MIN_PHASE_BYTES..=MAX_PHASE_BYTES).contains(&bytes) {
        Ok(bytes)
    } else {
        Err(format!(
            "The phase limit must be between {MIN_PHASE_BYTES} and {MAX_PHASE_BYTES} bytes"
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn none(_: &str) -> Option<String> {
        None
    }

    #[test]
    fn defaults_are_the_public_list_and_the_16_gib_cap() {
        let config = NetworkConfig::resolve(&ConfigState::Missing, &none).unwrap();
        assert_eq!(config.apple_url.as_deref(), Some(APPLE_URL));
        assert_eq!(config.list_url, LIST_URL);
        assert_eq!(config.max_phase_bytes, 16 * 1024 * 1024 * 1024);
    }

    #[test]
    fn the_table_sets_the_limit() {
        let file = crate::config::parse("[network_speed_test]\nmax_phase_bytes = 16777216\n");
        let config = NetworkConfig::resolve(&file, &none).unwrap();
        assert_eq!(config.max_phase_bytes, 16 * 1024 * 1024);
    }

    #[test]
    fn the_environment_overrides_the_file_and_is_validated() {
        let file = crate::config::parse("[network_speed_test]\nmax_phase_bytes = 16777216\n");
        let env = |name: &str| (name == ENV_MAX_PHASE_BYTES).then(|| String::from("2097152"));
        let config = NetworkConfig::resolve(&file, &env).unwrap();
        assert_eq!(config.max_phase_bytes, 2 * 1024 * 1024);

        let bad = |name: &str| (name == ENV_MAX_PHASE_BYTES).then(|| String::from("lots"));
        assert!(NetworkConfig::resolve(&file, &bad).is_err());
        let small = |name: &str| (name == ENV_MAX_PHASE_BYTES).then(|| String::from("1024"));
        assert!(NetworkConfig::resolve(&file, &small).is_err());
    }

    #[test]
    fn invalid_values_refuse_instead_of_clamping() {
        let too_big = crate::config::parse("[network_speed_test]\nmax_phase_bytes = 17179869185\n");
        assert!(
            NetworkConfig::resolve(&too_big, &none).is_err(),
            "one byte above the 16 GiB cap is refused"
        );
    }

    #[test]
    fn the_removed_keys_refuse_the_whole_table() {
        // The keys that named an endpoint, a kind, the private addresses or a provider are gone from the schema, so a
        // file that still carries one is invalid and the policy fails closed.
        for line in [
            "endpoint = \"https://speed.example.test\"\n",
            "kind = \"librespeed\"\n",
            "allow_private = true\n",
            "provider = \"apple\"\n",
        ] {
            let file = crate::config::parse(&format!("[network_speed_test]\n{line}"));
            assert!(
                matches!(file, ConfigState::Invalid(_)),
                "{line} must be refused"
            );
        }
    }
}
