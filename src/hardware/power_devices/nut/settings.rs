//! The opt-in `[nut]` configuration of the NUT adapter.
//!
//! Nothing is polled unless the file `config.toml` or the environment names a host. The values are
//! validated before they reach a socket or a protocol line, so a configuration value can never
//! smuggle a second command into the connection.

use crate::config::{ConfigState, FileConfig};
use serde::Deserialize;

/// The port `upsd` listens on by default.
pub(crate) const DEFAULT_PORT: u16 = 3493;
const MAX_HOST_CHARS: usize = 253;
const MAX_UPS_NAME_CHARS: usize = 64;
const ENV_HOST: &str = "NODESTATS_NUT_HOST";
const ENV_PORT: &str = "NODESTATS_NUT_PORT";
const ENV_UPS: &str = "NODESTATS_NUT_UPS";

/// The `[nut]` table of `config.toml`.
///
/// ```toml
/// [nut]
/// host = "127.0.0.1"
/// port = 3493
/// ups = "myups"
/// ```
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct NutSettings {
    pub host: String,
    pub port: Option<u16>,
    pub ups: Option<String>,
}

/// Validated connection parameters.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Endpoint {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) ups: Option<String>,
}

impl NutSettings {
    /// Reads the environment twin of the `[nut]` table.
    ///
    /// `NODESTATS_NUT_HOST` switches the adapter on. A port or UPS name without a host is a
    /// mistake and is reported, so the caller can fail closed like for any other malformed value.
    pub(crate) fn from_env(
        lookup: &dyn Fn(&str) -> Option<String>,
    ) -> Result<Option<Self>, String> {
        let host = lookup(ENV_HOST);
        let port = lookup(ENV_PORT);
        let ups = lookup(ENV_UPS);
        let Some(host) = host else {
            return if port.is_some() || ups.is_some() {
                Err(format!("{ENV_PORT} and {ENV_UPS} need {ENV_HOST}"))
            } else {
                Ok(None)
            };
        };
        let port = port
            .map(|text| {
                text.trim()
                    .parse()
                    .map_err(|_| format!("{ENV_PORT} must be a port number"))
            })
            .transpose()?;
        Ok(Some(Self { host, port, ups }))
    }

    /// The settings that apply, the environment before the file.
    ///
    /// A malformed file or environment contributes nothing, so a broken configuration never
    /// opens a connection.
    pub(crate) fn resolve(file: &ConfigState, env: &Result<FileConfig, String>) -> Option<Self> {
        let from_env = env.as_ref().ok().and_then(|layer| layer.nut.clone());
        let from_file = match file {
            ConfigState::Loaded(layer) => layer.nut.clone(),
            ConfigState::Missing | ConfigState::Invalid(_) => None,
        };
        from_env.or(from_file)
    }

    /// Validates the settings and fills the default port.
    pub(crate) fn endpoint(&self) -> Result<Endpoint, String> {
        let host = self.host.trim();
        if !valid_host(host) {
            return Err("the NUT host is not a valid host name or address".into());
        }
        let port = self.port.unwrap_or(DEFAULT_PORT);
        if port == 0 {
            return Err("the NUT port must not be zero".into());
        }
        let ups = self
            .ups
            .as_deref()
            .map(str::trim)
            .map(|name| {
                valid_ups_name(name)
                    .then(|| name.to_owned())
                    .ok_or_else(|| "the NUT UPS name is not valid".to_owned())
            })
            .transpose()?;
        Ok(Endpoint {
            host: host.to_owned(),
            port,
            ups,
        })
    }
}

/// Whether `name` is safe to send as a UPS name: printable, without spaces or quotes.
pub(crate) fn valid_ups_name(name: &str) -> bool {
    (1..=MAX_UPS_NAME_CHARS).contains(&name.chars().count())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '@'))
}

fn valid_host(host: &str) -> bool {
    (1..=MAX_HOST_CHARS).contains(&host.chars().count())
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'))
}

#[cfg(test)]
mod tests;
