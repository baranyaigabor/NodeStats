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
struct AccessCredentials {
    server: String,
    client_id: String,
    client_secret: String,
}

impl AccessCredentials {
    fn load(dir: &Path) -> Result<Option<Self>> {
        let file = match fs::File::open(dir.join("cloudflare-access.json")) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error).context("Opening Cloudflare Access credentials"),
        };
        let mut credentials: Self =
            serde_json::from_reader(file).context("Invalid Cloudflare Access credentials file")?;
        credentials.server = endpoint(&credentials.server)?;
        if !credentials.server.starts_with("https://")
            || [&credentials.client_id, &credentials.client_secret]
                .iter()
                .any(|value| value.is_empty() || value.bytes().any(|byte| !byte.is_ascii_graphic()))
        {
            bail!(
                "Cloudflare Access credentials require an HTTPS origin, client ID and client secret."
            );
        }
        Ok(Some(credentials))
    }
}

fn monitor_request(
    http: &ureq::Agent,
    server: &str,
    route: &str,
    access: Option<&AccessCredentials>,
) -> ureq::Request {
    let request = http.post(&format!("{server}/api/monitor/{route}"));
    match access.filter(|credentials| credentials.server == server) {
        Some(credentials) => request
            // Access can append its own cookie before proxying the request.
            .set("Origin", server)
            .set("CF-Access-Client-Id", &credentials.client_id)
            .set("CF-Access-Client-Secret", &credentials.client_secret),
        None => request,
    }
}

fn check_monitor_response(response: &ureq::Response) -> Result<()> {
    if (300..400).contains(&response.status()) {
        if response.header("Location").is_some_and(|location| {
            url::Url::parse(location)
                .ok()
                .and_then(|url| url.host_str().map(str::to_owned))
                .is_some_and(|host| host.ends_with(".cloudflareaccess.com"))
        }) {
            bail!(
                "Cloudflare Access requires valid service credentials in cloudflare-access.json."
            );
        }
        bail!(
            "NodeStats server returned an unexpected redirect (HTTP {}).",
            response.status()
        );
    }
    Ok(())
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
    check_monitor_response(&response)?;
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
    access: Option<&AccessCredentials>,
) -> Result<Identity> {
    let metadata = json!({"name":name,"platform":platform_name(),"workload":workload,"hostname":System::host_name(),
        "arch":env::consts::ARCH,"osVersion":System::long_os_version()});
    let start: PairStart =
        pairing_response(monitor_request(http, server, "pair/start", access).send_json(metadata)?)?;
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
        let request = monitor_request(http, server, "pair/poll", access)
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
    let access = AccessCredentials::load(&dir)?;
    let supplied = server.as_deref().map(endpoint).transpose()?;
    let identity = match fs::File::open(dir.join("identity.json")) {
        Ok(f) => {
            let mut saved: Identity =
                serde_json::from_reader(f).context("Reading paired identity")?;
            saved.server = endpoint(&saved.server)?;
            if supplied.as_ref().is_some_and(|s| s != &saved.server) {
                bail!(
                    "This installation is paired to a different server. Use a separate --state-dir."
                );
            }
            saved
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let server = supplied.unwrap_or_else(|| "http://localhost:8080".into());
            let name = node_name(name)?;
            let identity = enroll(
                &http,
                &server,
                name,
                workload_name(workload),
                access.as_ref(),
            )?;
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
        match monitor_request(&http, &identity.server, "samples", access.as_ref())
            .set("Authorization", &format!("Bearer {}", identity.token))
            .send_json(&sample)
        {
            Ok(response) => {
                check_monitor_response(&response)?;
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
    fn access_headers_are_only_sent_to_the_configured_origin() {
        let http = ureq::AgentBuilder::new().redirects(0).build();
        let access = super::AccessCredentials {
            server: "https://nodestats.example".into(),
            client_id: "test-client-id".into(),
            client_secret: "test-client-secret".into(),
        };
        for route in ["pair/start", "pair/poll", "samples"] {
            let request = super::monitor_request(&http, &access.server, route, Some(&access));
            assert_eq!(request.header("Origin"), Some(access.server.as_str()));
            assert_eq!(
                request.header("CF-Access-Client-Id"),
                Some("test-client-id")
            );
            assert_eq!(
                request.header("CF-Access-Client-Secret"),
                Some("test-client-secret")
            );
        }
        for origin in ["https://other.example", "http://localhost:8081"] {
            let request = super::monitor_request(&http, origin, "pair/start", Some(&access));
            assert_eq!(request.header("CF-Access-Client-Id"), None);
            assert_eq!(request.header("CF-Access-Client-Secret"), None);
        }
    }

    #[test]
    fn explains_access_redirect_before_parsing_json() {
        let response: ureq::Response = "HTTP/1.1 302 Found\r\nLocation: https://team.cloudflareaccess.com/cdn-cgi/access/login\r\n\r\n"
            .parse()
            .unwrap();
        let error = super::pairing_response::<super::PairStart>(response)
            .err()
            .unwrap();
        assert!(
            error
                .to_string()
                .contains("Cloudflare Access requires valid service credentials")
        );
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
