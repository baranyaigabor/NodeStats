//! Enrollment from a dashboard generated, single use token.
//!
//! `nodestats enroll` redeems the token for a device credential and stores it in the same
//! `identity.json` the pairing flow writes. Every later start therefore behaves as if the node had
//! been paired by code. The token is never persisted and never printed.

use crate::{
    AccessCredentials, Identity, agent_http, check_monitor_response, endpoint, lock_state,
    monitor_request, node_name, pairing_response, platform_name, resolve_state_dir, write_private,
};
use anyhow::{Context, Result, bail};
use clap::Args;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    thread,
    time::Duration,
};
use sysinfo::System;

const IDENTITY_FILE: &str = "identity.json";
const REDEEM_ROUTE: &str = "enroll/redeem";
const DEFAULT_SERVER: &str = "https://api.nodestats.hu";
const TOKEN_PREFIX: &str = "nsenr_";
const TOKEN_BODY_LENGTH: usize = 43;
const CREDENTIAL_PREFIX: &str = "ns_";
const CREDENTIAL_BODY_LENGTH: usize = 64;
const NODE_ID_LENGTH: usize = 36;
const MAX_RATE_LIMITED_ATTEMPTS: u32 = 3;
const DEFAULT_RETRY_DELAY: Duration = Duration::from_secs(5);
const MAX_RETRY_DELAY: Duration = Duration::from_secs(30);

/// Command line options of `nodestats enroll`.
#[derive(Args)]
pub struct Options {
    /// One-time enrollment token from the install command the dashboard generated.
    #[arg(long, env = "NODESTATS_ENROLL_TOKEN", hide_env_values = true)]
    token: String,
    /// Origin of the NodeStats server, such as https://nodestats.example.
    #[arg(long, env = "NODESTATS_SERVER")]
    server: Option<String>,
    /// Name of the node in the dashboard. Defaults to the host name.
    #[arg(long, env = "NODESTATS_NAME")]
    name: Option<String>,
    #[arg(long, env = "NODESTATS_STATE_DIR")]
    state_dir: Option<PathBuf>,
    /// Replace an existing credential. Without it an enrolled installation is left untouched.
    #[arg(long)]
    force: bool,
}

/// What an enrollment run did to the credential store.
pub enum Outcome {
    /// A credential was redeemed and stored.
    Enrolled(Identity),
    /// A credential already existed, so nothing was contacted or changed.
    Kept(Identity),
}

/// The inputs of one enrollment, independent of how they were supplied.
pub struct Request {
    pub token: String,
    pub server: String,
    pub name: Option<String>,
    pub workload: Option<String>,
    pub force: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Redeemed {
    node_id: String,
    token: String,
}

/// Describes this host the way the pairing flow does, so the server treats both alike.
pub fn host_identity(name: &str, workload: Option<&str>) -> Value {
    json!({
        "name": name,
        "platform": platform_name(),
        "workload": workload,
        "hostname": System::host_name(),
        "arch": env::consts::ARCH,
        "osVersion": System::long_os_version(),
    })
}

fn token_is_well_formed(token: &str) -> bool {
    token.strip_prefix(TOKEN_PREFIX).is_some_and(|body| {
        body.len() == TOKEN_BODY_LENGTH
            && body
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    })
}

fn credential_is_well_formed(credential: &str) -> bool {
    credential
        .strip_prefix(CREDENTIAL_PREFIX)
        .is_some_and(|body| {
            body.len() == CREDENTIAL_BODY_LENGTH
                && body
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
}

fn node_id_is_well_formed(node_id: &str) -> bool {
    node_id.len() == NODE_ID_LENGTH
        && node_id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
}

fn retry_delay(response: &ureq::Response) -> Duration {
    response
        .header("Retry-After")
        .and_then(|value| value.trim().parse::<u64>().ok())
        .map_or(DEFAULT_RETRY_DELAY, Duration::from_secs)
        .min(MAX_RETRY_DELAY)
}

fn rejection(error: ureq::Error, server: &str) -> anyhow::Error {
    match error {
        ureq::Error::Status(410, _) => anyhow::anyhow!(
            "The enrollment token is invalid, expired or already used. Generate a new install command in the dashboard."
        ),
        ureq::Error::Status(429, _) => anyhow::anyhow!(
            "The server is limiting enrollment attempts right now. Wait a minute and run the command again."
        ),
        ureq::Error::Status(400, _) => {
            anyhow::anyhow!(
                "The server rejected the enrollment request. Update NodeStats and try again."
            )
        }
        ureq::Error::Status(code, _) => {
            anyhow::anyhow!("The server at {server} answered HTTP {code}.")
        }
        ureq::Error::Transport(error) => anyhow::anyhow!("Could not reach {server}: {error}"),
    }
}

fn redeem(
    http: &ureq::Agent,
    server: &str,
    token: &str,
    metadata: &Value,
    access: Option<&AccessCredentials>,
) -> Result<Identity> {
    let body = json!({ "token": token, "identity": metadata });
    let mut attempts = 0;
    let response = loop {
        attempts += 1;
        match monitor_request(http, server, REDEEM_ROUTE, access).send_json(&body) {
            Ok(response) => break response,
            Err(ureq::Error::Status(429, response)) if attempts < MAX_RATE_LIMITED_ATTEMPTS => {
                thread::sleep(retry_delay(&response));
            }
            Err(error) => return Err(rejection(error, server)),
        }
    };
    check_monitor_response(&response)?;
    let redeemed: Redeemed = pairing_response(response)?;
    if !credential_is_well_formed(&redeemed.token) || !node_id_is_well_formed(&redeemed.node_id) {
        bail!("The server returned an invalid credential.");
    }
    Ok(Identity {
        server: server.to_owned(),
        node_id: redeemed.node_id,
        token: redeemed.token,
    })
}

fn saved_identity(dir: &Path) -> Result<Option<Identity>> {
    match fs::File::open(dir.join(IDENTITY_FILE)) {
        Ok(file) => {
            let mut identity: Identity =
                serde_json::from_reader(file).context("Reading the saved identity")?;
            identity.server = endpoint(&identity.server)?;
            Ok(Some(identity))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).context("Opening the saved identity"),
    }
}

fn keep_existing(existing: Identity, server: &str) -> Result<Outcome> {
    if existing.server != server {
        bail!(
            "This installation is enrolled with a different server. Use a separate --state-dir or add --force."
        );
    }
    Ok(Outcome::Kept(existing))
}

/// Redeems a token for a credential without touching the credential store.
///
/// Used by the container start path, which saves the identity itself.
pub fn redeem_for_host(
    http: &ureq::Agent,
    server: &str,
    request: &Request,
    access: Option<&AccessCredentials>,
) -> Result<Identity> {
    if !token_is_well_formed(&request.token) {
        bail!(
            "The enrollment token is malformed. Copy the complete install command from the dashboard."
        );
    }
    let default_name = System::host_name().unwrap_or_else(|| "Node".into());
    let name = node_name(Some(request.name.clone().unwrap_or(default_name)))?;
    let metadata = host_identity(&name, request.workload.as_deref());
    redeem(http, server, &request.token, &metadata, access)
}

/// Enrolls this host in the installation under `dir`.
///
/// An existing credential is kept unless `request.force` is set, which makes the install command safe
/// to run again. A kept credential never contacts the server and never consumes the token.
pub fn enroll_host(
    dir: &Path,
    http: &ureq::Agent,
    access: Option<&AccessCredentials>,
    request: &Request,
) -> Result<Outcome> {
    let server = endpoint(&request.server)?;
    if let Some(existing) = saved_identity(dir)?
        && !request.force
    {
        return keep_existing(existing, &server);
    }
    let _lock = lock_state(dir)?;
    let identity = redeem_for_host(http, &server, request, access)?;
    let path = dir.join(IDENTITY_FILE);
    write_private(&path, &identity)?
        .persist(&path)
        .context("Saving the enrolled identity")?;
    Ok(Outcome::Enrolled(identity))
}

/// Runs `nodestats enroll`.
pub fn run(options: Options) -> Result<()> {
    let dir = resolve_state_dir(options.state_dir)?;
    let access = AccessCredentials::load(&dir)?;
    let request = Request {
        token: options.token,
        server: options.server.unwrap_or_else(|| DEFAULT_SERVER.to_owned()),
        name: options.name,
        workload: None,
        force: options.force,
    };
    match enroll_host(&dir, &agent_http(), access.as_ref(), &request)? {
        Outcome::Enrolled(identity) => anstream::println!(
            "\x1b[32mEnrolled\x1b[0m with {}. Run nodestats setup to start the background agent.",
            identity.server
        ),
        Outcome::Kept(identity) => anstream::println!(
            "Already enrolled with {}. The existing identity was kept. Use --force to replace it.",
            identity.server
        ),
    }
    Ok(())
}

#[cfg(test)]
mod tests;
