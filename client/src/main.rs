#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
mod metrics;
mod platform;
#[cfg(target_os = "windows")]
mod windows;

use anyhow::{Context, Result, anyhow, bail};
use clap::{Parser, Subcommand};
use fs2::FileExt;
use metrics::Collector;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    env, fs,
    io::{self, IsTerminal, Read, Write},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};
use sysinfo::System;
use time::OffsetDateTime;

#[derive(Parser)]
#[command(
    name = "nodestats",
    version,
    about = "Collect system metrics and send them to your paired NodeStats account"
)]
struct Cli {
    #[command(subcommand)]
    command: Cmd,
}
#[derive(Subcommand)]
enum Cmd {
    /// Pair this installation on first use, then continuously report metrics.
    Run {
        #[arg(long, env = "NODESTATS_SERVER")]
        server: Option<String>,
        #[arg(long, env = "NODESTATS_NAME")]
        name: Option<String>,
        /// Compose project/service or Kubernetes namespace/workload.
        #[arg(long, env = "NODESTATS_WORKLOAD")]
        workload: Option<String>,
        #[arg(long, env = "NODESTATS_STATE_DIR")]
        state_dir: Option<PathBuf>,
    },
    /// Collect and print one local sample without pairing or uploading.
    Snapshot,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    server: String,
    node_id: String,
    token: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairStart {
    code: String,
    secret: String,
    #[serde(with = "time::serde::rfc3339")]
    expires_at: OffsetDateTime,
}
#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum Approval {
    Pending,
    Approved {
        #[serde(rename = "nodeId")]
        node_id: String,
        token: String,
    },
}

fn endpoint(s: &str) -> Result<String> {
    server_origin(s, matches!(platform_name(), "docker" | "kubernetes"))
}
fn server_origin(s: &str, container: bool) -> Result<String> {
    let u = url::Url::parse(s).context("Invalid NodeStats server URL")?;
    if !u.username().is_empty()
        || u.password().is_some()
        || u.query().is_some()
        || u.fragment().is_some()
        || u.path() != "/"
    {
        bail!("Use the server origin, such as http://localhost:8081");
    }
    if !matches!(u.scheme(), "http" | "https") {
        bail!("Use an HTTP or HTTPS server URL");
    }
    if u.scheme() == "http"
        && !matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        && !(container && u.host_str() == Some("host.docker.internal"))
    {
        bail!("Use HTTPS for a remote server. HTTP is available for local development.");
    }
    Ok(u.origin().ascii_serialization())
}
fn platform_name() -> &'static str {
    if env::var_os("KUBERNETES_SERVICE_HOST").is_some() || env::var_os("POD_NAMESPACE").is_some() {
        "kubernetes"
    } else if Path::new("/.dockerenv").exists()
        || Path::new("/run/.containerenv").exists()
        || env::var_os("container").is_some()
    {
        "docker"
    } else {
        env::consts::OS
    }
}
fn workload_name(explicit: Option<String>) -> Option<String> {
    explicit
        .or_else(|| {
            let ns = env::var("POD_NAMESPACE").ok()?;
            let app = env::var("WORKLOAD_NAME")
                .or_else(|_| env::var("POD_NAME"))
                .ok()?;
            Some(format!("{ns}/{app}"))
        })
        .or_else(|| {
            Some(format!(
                "{}/{}",
                env::var("COMPOSE_PROJECT_NAME").ok()?,
                env::var("COMPOSE_SERVICE_NAME").ok()?
            ))
        })
}
fn node_name(provided: Option<String>) -> Result<String> {
    let default = System::host_name().unwrap_or_else(|| "Node".into());
    let name = if let Some(name) = provided {
        name
    } else if io::stdin().is_terminal() {
        eprint!("Node name [{default}]: ");
        io::stderr().flush()?;
        let mut input = String::new();
        io::stdin().read_line(&mut input)?;
        let input = input.trim();
        if input.is_empty() {
            default
        } else {
            input.to_owned()
        }
    } else {
        default
    };
    let name = name.trim();
    if name.is_empty() || name.encode_utf16().count() > 160 {
        bail!("Choose a node name between 1 and 160 characters.");
    }
    Ok(name.to_owned())
}

fn pairing_response<T: serde::de::DeserializeOwned>(response: ureq::Response) -> Result<T> {
    // Broker messages are small. Bound the decoded body even with chunked transfer.
    const LIMIT: usize = 4096;
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > LIMIT {
        bail!("Pairing response exceeded the protocol limit.");
    }
    Ok(serde_json::from_slice(&bytes)?)
}

fn valid_pair_code(code: &str) -> bool {
    const ALPHABET: &str = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    code.len() == 8 && code.chars().all(|ch| ALPHABET.contains(ch))
}

fn enroll(
    http: &ureq::Agent,
    server: &str,
    name: String,
    workload: Option<String>,
) -> Result<Identity> {
    let metadata = json!({"name":name,"platform":platform_name(),"workload":workload,"hostname":System::host_name(),
        "arch":env::consts::ARCH,"osVersion":System::long_os_version()});
    let start: PairStart = pairing_response(
        http.post(&format!("{server}/api/monitor/pair/start"))
            .send_json(metadata)?,
    )?;
    if !valid_pair_code(&start.code) {
        bail!("The server returned an invalid pairing code.");
    }
    println!(
        "Open {server}, sign in, choose Connect node, and enter {}",
        start.code
    );
    io::stdout().flush()?;
    while OffsetDateTime::now_utc() < start.expires_at {
        thread::sleep(Duration::from_secs(2));
        let request = http
            .post(&format!("{server}/api/monitor/pair/poll"))
            .send_json(json!({"secret":start.secret}));
        match request {
            Ok(r) => match pairing_response(r)? {
                Approval::Pending => continue,
                Approval::Approved { node_id, token } => {
                    return Ok(Identity {
                        node_id,
                        token,
                        server: server.into(),
                    });
                }
            },
            Err(ureq::Error::Transport(_) | ureq::Error::Status(429 | 500..=599, _)) => continue,
            Err(e) => return Err(e.into()),
        }
    }
    bail!("Pairing code expired. Run the client again for a new code.")
}
fn save(dir: &Path, identity: &Identity) -> Result<()> {
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(&mut temp, identity)?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(dir.join("identity.json"))
        .context("Saving paired identity")?;
    Ok(())
}
fn run(
    server: Option<String>,
    name: Option<String>,
    workload: Option<String>,
    state: Option<PathBuf>,
) -> Result<()> {
    let dir = state
        .or_else(|| dirs::config_local_dir().map(|p| p.join("NodeStats")))
        .context("Set NODESTATS_STATE_DIR to a writable private directory")?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(&dir)
        .with_context(|| format!("Opening {}", dir.display()))?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("agent.lock"))?;
    lock.try_lock_exclusive()
        .context("A NodeStats client already uses this installation")?;
    let http = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(8))
        .build();
    let supplied = server.as_deref().map(endpoint).transpose()?;
    let identity = match fs::File::open(dir.join("identity.json")) {
        Ok(f) => {
            let saved: Identity = serde_json::from_reader(f).context("Reading paired identity")?;
            if supplied.as_ref().is_some_and(|s| s != &saved.server) {
                bail!(
                    "This installation is paired to a different server. Use a separate --state-dir."
                );
            }
            endpoint(&saved.server)?;
            saved
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let server = supplied.unwrap_or_else(|| "http://localhost:8080".into());
            let name = node_name(name)?;
            let identity = enroll(&http, &server, name, workload_name(workload))?;
            save(&dir, &identity)?;
            identity
        }
        Err(e) => return Err(e.into()),
    };
    println!(
        "Reporting to {} every two seconds. Press Ctrl+C to stop.",
        identity.server
    );
    let mut collector = Collector::new(
        matches!(platform_name(), "docker" | "kubernetes"),
        io::stdin().is_terminal(),
    );
    thread::sleep(Duration::from_secs(2));
    let mut failing = false;
    loop {
        let start = Instant::now();
        let sample = collector.sample();
        match http
            .post(&format!("{}/api/monitor/samples", identity.server))
            .set("Authorization", &format!("Bearer {}", identity.token))
            .send_json(&sample)
        {
            Ok(_) => {
                if failing {
                    eprintln!("Reporting resumed.");
                }
                failing = false;
            }
            Err(ureq::Error::Status(401 | 403, _)) => bail!(
                "The node credential was rejected. Revoke the old node and pair again using a new state directory."
            ),
            Err(ureq::Error::Status(s, _)) if s < 500 && s != 429 => {
                return Err(anyhow!("The server rejected this sample (HTTP {s})."));
            }
            Err(e) => {
                if !failing {
                    eprintln!("Reporting interrupted ({e}). Retrying.");
                }
                failing = true;
            }
        }
        thread::sleep(Duration::from_secs(2).saturating_sub(start.elapsed()));
    }
}
fn main() -> Result<()> {
    match Cli::parse().command {
        Cmd::Run {
            server,
            name,
            workload,
            state_dir,
        } => run(server, name, workload, state_dir),
        Cmd::Snapshot => {
            let mut c = Collector::new(matches!(platform_name(), "docker" | "kubernetes"), false);
            thread::sleep(Duration::from_secs(2));
            println!("{}", serde_json::to_string_pretty(&c.sample())?);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn printable_pairing_code_matches_protocol() {
        assert!(super::valid_pair_code("AB9X7J2L"));
        assert!(!super::valid_pair_code("ABCDEFG\r"));
        assert!(!super::valid_pair_code("ABCD"));
    }

    #[test]
    fn restricts_cleartext_origins() {
        for origin in ["http://localhost:8081", "http://127.0.0.1", "http://[::1]"] {
            assert!(super::server_origin(origin, false).is_ok());
        }
        let gateway = "http://host.docker.internal:8081";
        assert!(super::server_origin(gateway, true).is_ok());
        assert!(super::server_origin(gateway, false).is_err());
        assert!(super::server_origin("http://example.com", true).is_err());
        assert!(super::server_origin("https://example.com", false).is_ok());
    }
}
