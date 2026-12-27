mod access;
mod auth_events;
mod backlog;
mod benchmark;
mod capabilities;
mod cleanup;
mod config;
mod config_cli;
mod control;
mod devices;
mod disk_activity;
mod engine_access;
mod engines;
mod enroll;
mod esxi;
mod hardware;
mod hardware_health;
mod host;
mod image_freshness;
mod image_reference;
mod io_metrics;
#[cfg(target_os = "macos")]
mod iokit;
#[cfg(target_os = "linux")]
mod linux;
mod listeners;
#[cfg(target_os = "macos")]
mod macos;
mod mesh_vpn;
mod metrics;
mod network;
mod network_config;
mod network_sections;
mod platform;
mod policy;
mod process_sample;
mod scheduler;
mod section_command;
mod section_wire;
mod sections;
mod service;
mod service_map;
mod smart;
mod startup_items;
mod status;
mod storage_scan;
mod system_inventory;
mod tasks;
mod update;
mod uptime_checks;
mod volume_drives;
mod watched_processes;
#[cfg(target_os = "windows")]
mod windows;
mod workload_control;
mod workload_deep;
mod workload_inventory;
mod workload_sections;
mod workloads;

use anyhow::{Context, Result, anyhow, bail};
use clap::{Args, Parser, Subcommand};
use flate2::{Compression, write::GzEncoder};
use fs2::FileExt;
use metrics::{Collector, Options as CollectorOptions};
use policy::{Authority, Capability, EntryPoint, Flags, PolicyHandle};
use scheduler::{Scheduler, Tier};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, BufRead, IsTerminal, Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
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
    /// Pair once, then install and start the background agent at machine startup.
    Setup {
        #[arg(long, env = "NODESTATS_SERVER")]
        server: Option<String>,
        #[arg(long, env = "NODESTATS_NAME")]
        name: Option<String>,
        #[arg(long, env = "NODESTATS_STATE_DIR")]
        state_dir: Option<PathBuf>,
        /// Windows only: also add the service account to the Event Log Readers group, so the
        /// authEvents section can read the Security log.
        #[arg(long)]
        audit_log_access: bool,
        /// What this machine lets NodeStats do beyond watching, as a comma separated list. It applies to the
        /// background agent only, never to the desktop app. An existing configuration is never changed.
        #[arg(long, value_enum, value_delimiter = ',')]
        allow: Vec<access::Access>,
    },
    /// Apply the --allow choice of setup to the state directory of the service, from the elevated setup script.
    #[cfg(target_os = "windows")]
    #[command(hide = true)]
    ApplyAccess {
        #[arg(long)]
        state_dir: PathBuf,
        #[arg(long, value_enum, value_delimiter = ',')]
        allow: Vec<access::Access>,
        /// Where to leave the words for the person at the terminal, who cannot see this process.
        #[arg(long)]
        report: PathBuf,
    },
    /// Show the background agent's status.
    Status {
        /// Print the latest readings as JSON for status bars such as Waybar and Polybar. This only
        /// reads the cache the running agent keeps and never starts a collector.
        #[arg(long)]
        json: bool,
        #[arg(long, env = "NODESTATS_STATE_DIR")]
        state_dir: Option<PathBuf>,
        /// Exit with 0 even when the cache is stale, missing or unreadable, for bars that hide a
        /// module whose command fails.
        #[arg(long, requires = "json")]
        exit_zero: bool,
    },
    /// Redeem a one-time enrollment token from the dashboard and store the credential.
    Enroll(enroll::Options),
    /// Watch a VMware ESXi host from this machine and report it as its own node.
    Esxi(esxi::Options),
    /// Apply a signed update through the background service, or show how the last one ended.
    Update(update::cli::Options),
    /// Start the configured background agent.
    Start,
    /// Stop the background agent until the next start. Linux and macOS also start it at the next boot.
    Stop,
    #[cfg(target_os = "windows")]
    #[command(hide = true)]
    UnregisterStartup,
    /// Report in the foreground for containers, troubleshooting, or hardware diagnostics.
    Run(RunOptions),
    /// Collect and print one local sample without pairing or uploading.
    Snapshot,
    /// Run the fixed processor, memory and disk benchmark, or compare stored results.
    Benchmark(benchmark::cli::BenchmarkArgs),
    /// Show or change the settings file of the desktop app, `desktop-settings.toml`.
    #[command(hide = true)]
    Config(config_cli::ConfigArgs),
    /// Stream local samples and respond to process requests over standard I/O.
    #[command(hide = true)]
    DesktopLocal {
        #[arg(long)]
        server: Option<String>,
        #[arg(long)]
        interval_ms: Option<u64>,
        #[arg(long, env = "NODESTATS_STATE_DIR")]
        state_dir: Option<PathBuf>,
        /// Refuse every write capability for this session.
        #[arg(long)]
        read_only: bool,
    },
}
#[derive(Args)]
struct RunOptions {
    #[arg(long, hide = true, conflicts_with_all = ["desktop_events", "allow_task_management", "allow_workload_management", "read_only"])]
    managed: bool,
    #[arg(long, hide = true, requires = "managed")]
    skip_update: bool,
    #[arg(long, env = "NODESTATS_SERVER")]
    server: Option<String>,
    #[arg(long, env = "NODESTATS_NAME")]
    name: Option<String>,
    /// One-time dashboard enrollment token, redeemed on the first start instead of pairing by code.
    #[arg(long, env = "NODESTATS_ENROLL_TOKEN", hide_env_values = true)]
    enroll_token: Option<String>,
    /// Compose project/service or Kubernetes namespace/workload.
    #[arg(long, env = "NODESTATS_WORKLOAD")]
    workload: Option<String>,
    #[arg(long, env = "NODESTATS_STATE_DIR")]
    state_dir: Option<PathBuf>,
    /// Emit pairing and reporting events as JSON lines for the desktop app.
    #[arg(long, hide = true)]
    desktop_events: bool,
    #[arg(long, hide = true, requires = "desktop_events")]
    desktop_samples: bool,
    /// Share the process list and allow confirmed force quits for your own processes.
    #[arg(long)]
    allow_task_management: bool,
    /// Allow the paired account to run the preset Docker and Kubernetes actions and request recent logs.
    #[arg(long)]
    allow_workload_management: bool,
    /// Refuse every write capability, whatever the other switches and config.toml allow.
    #[arg(long)]
    read_only: bool,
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

#[derive(Deserialize, Serialize)]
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

#[cfg(test)]
const OVERLAY_SAMPLE_INTERVAL: Duration = Duration::from_millis(200);
const MIN_SAMPLE_INTERVAL: Duration = Duration::from_millis(10);
const MAX_SAMPLE_INTERVAL: Duration = Duration::from_secs(60);
const DESKTOP_SAMPLE_INTERVAL: Duration = Duration::from_secs(1);
const DEFAULT_SAMPLE_INTERVAL: Duration = Duration::from_secs(2);

fn clamp_sample_interval(interval_ms: u64) -> Duration {
    Duration::from_millis(interval_ms).clamp(MIN_SAMPLE_INTERVAL, MAX_SAMPLE_INTERVAL)
}

fn sample_interval(platform: &str, desktop_mode: bool, desktop_installed: bool) -> Duration {
    if matches!(platform, "macos" | "linux" | "windows") && (desktop_mode || desktop_installed) {
        DESKTOP_SAMPLE_INTERVAL
    } else {
        DEFAULT_SAMPLE_INTERVAL
    }
}

fn is_packaged_desktop_exe(exe: &Path) -> bool {
    let Some(collector_dir) = exe.parent() else {
        return false;
    };
    let Some(resources_dir) = collector_dir.parent() else {
        return false;
    };
    if !collector_dir
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("collector"))
        || !resources_dir
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("resources"))
    {
        return false;
    }
    if let Some(contents_dir) = resources_dir.parent()
        && contents_dir
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("contents"))
        && contents_dir.ancestors().skip(1).any(|ancestor| {
            ancestor
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
        })
    {
        return true;
    }
    resources_dir.parent().is_some_and(|app_root| {
        ["NodeStats.exe", "nodestats", ".nodestats-portable"]
            .iter()
            .any(|marker| app_root.join(marker).exists())
    })
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn has_nodestats_desktop_entry(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        name.ends_with(".desktop") && name.contains("nodestats")
    })
}

fn desktop_app_installed() -> bool {
    if !matches!(platform_name(), "macos" | "linux" | "windows") {
        return false;
    }
    if env::current_exe()
        .ok()
        .is_some_and(|exe| is_packaged_desktop_exe(&exe))
    {
        return true;
    }
    #[cfg(target_os = "macos")]
    {
        Path::new("/Applications/NodeStats.app").is_dir()
            || dirs::home_dir().is_some_and(|home| home.join("Applications/NodeStats.app").is_dir())
    }
    #[cfg(target_os = "windows")]
    {
        env::var_os("LOCALAPPDATA").is_some_and(|base| {
            Path::new(&base)
                .join("Programs/NodeStats/NodeStats.exe")
                .is_file()
        }) || ["ProgramFiles", "ProgramFiles(x86)"]
            .into_iter()
            .filter_map(env::var_os)
            .any(|base| Path::new(&base).join("NodeStats/NodeStats.exe").is_file())
    }
    #[cfg(target_os = "linux")]
    {
        env::var_os("APPIMAGE").is_some()
            || Path::new("/opt/NodeStats").is_dir()
            || has_nodestats_desktop_entry(Path::new("/usr/share/applications"))
            || dirs::data_local_dir()
                .is_some_and(|dir| has_nodestats_desktop_entry(&dir.join("applications")))
            || dirs::config_dir()
                .is_some_and(|dir| has_nodestats_desktop_entry(&dir.join("autostart")))
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        false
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
    pending_path: Option<&Path>,
) -> Result<Identity> {
    let metadata = enroll::host_identity(&name, workload.as_deref());
    pair(http, server, &metadata, access, pending_path)
}

/// Shows a pairing code and waits until the user enters it. `metadata` describes the new node.
fn pair(
    http: &ureq::Agent,
    server: &str,
    metadata: &serde_json::Value,
    access: Option<&AccessCredentials>,
    pending_path: Option<&Path>,
) -> Result<Identity> {
    let pending = pending_path
        .and_then(|path| fs::File::open(path).ok())
        .and_then(|file| serde_json::from_reader::<_, PairStart>(file).ok())
        .filter(|pending| pending.expires_at > OffsetDateTime::now_utc());
    let start: PairStart = match pending {
        Some(pending) => pending,
        None => loop {
            match monitor_request(http, server, "pair/start", access).send_json(metadata) {
                Ok(response) => break pairing_response(response)?,
                Err(ureq::Error::Transport(_) | ureq::Error::Status(429 | 500..=599, _))
                    if pending_path.is_some() =>
                {
                    thread::sleep(Duration::from_secs(5));
                }
                Err(error) => return Err(error.into()),
            }
        },
    };
    if !valid_pair_code(&start.code) {
        bail!("The server returned an invalid pairing code.");
    }
    if let Some(path) = pending_path {
        write_private(path, &start)?
            .persist(path)
            .context("Saving pending pairing")?;
        println!("{}", json!({"status":"pairing","code":start.code}));
    } else {
        anstream::println!(
            "Open {server}, sign in, choose Connect node, and enter \x1b[1;36m{}\x1b[0m",
            start.code
        );
    }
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
fn write_private(path: &Path, value: &impl Serialize) -> Result<tempfile::NamedTempFile> {
    let mut temp =
        tempfile::NamedTempFile::new_in(path.parent().context("Missing state directory")?)?;
    serde_json::to_writer(&mut temp, value)?;
    temp.as_file().sync_all()?;
    Ok(temp)
}
fn resolve_state_dir(state: Option<PathBuf>) -> Result<PathBuf> {
    let path = state
        .or_else(|| dirs::config_local_dir().map(|p| p.join("NodeStats")))
        .context("Set NODESTATS_STATE_DIR to a writable private directory")?;
    Ok(std::path::absolute(path)?)
}

fn lock_state(dir: &Path) -> Result<fs::File> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(dir)
        .with_context(|| format!("Opening {}", dir.display()))?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("agent.lock"))?;
    lock.try_lock_exclusive()
        .context("NodeStats is already using this installation. Stop the running agent before starting another instance.")?;
    Ok(lock)
}

fn agent_http() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(8))
        .build()
}

struct Enrollment<'a> {
    server: Option<String>,
    name: Option<String>,
    token: Option<String>,
    workload: Option<String>,
    pending: Option<&'a Path>,
    allow_pairing: bool,
    default_server: &'a str,
}

fn load_identity(
    dir: &Path,
    http: &ureq::Agent,
    access: Option<&AccessCredentials>,
    options: Enrollment<'_>,
) -> Result<Identity> {
    let supplied = options.server.as_deref().map(endpoint).transpose()?;
    let identity_path = dir.join("identity.json");
    match fs::File::open(&identity_path) {
        Ok(f) => {
            let mut saved: Identity =
                serde_json::from_reader(f).context("Reading paired identity")?;
            saved.server = endpoint(&saved.server)?;
            if supplied.as_ref().is_some_and(|s| s != &saved.server) {
                bail!(
                    "This installation is paired to a different server. Use a separate --state-dir."
                );
            }
            Ok(saved)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            if !options.allow_pairing {
                bail!("The background agent has no saved pairing. Run nodestats setup first.");
            }
            let server = supplied.unwrap_or_else(|| options.default_server.into());
            let identity = match options.token {
                Some(token) => enroll::redeem_for_host(
                    http,
                    &server,
                    &enroll::Request {
                        token,
                        server: server.clone(),
                        name: options.name,
                        workload: workload_name(options.workload),
                        force: false,
                    },
                    access,
                )?,
                None => enroll(
                    http,
                    &server,
                    node_name(options.name)?,
                    workload_name(options.workload),
                    access,
                    options.pending,
                )?,
            };
            write_private(&identity_path, &identity)?
                .persist_noclobber(&identity_path)
                .context("Saving paired identity")?;
            backlog::clear(dir);
            Ok(identity)
        }
        Err(e) => Err(e.into()),
    }
}

fn setup(
    server: Option<String>,
    name: Option<String>,
    state: Option<PathBuf>,
    audit_log_access: bool,
    allow: &[access::Access],
) -> Result<()> {
    access::validate(allow)?;
    let manager = service::Manager::detect()?;
    manager.check_setup()?;
    let dir = resolve_state_dir(state)?;
    anstream::println!("\x1b[1;36mNodeStats\x1b[0m  Background agent setup");
    {
        let _lock = if dir.join("identity.json").is_file() {
            None
        } else {
            Some(lock_state(&dir)?)
        };
        let access = AccessCredentials::load(&dir)?;
        let identity = load_identity(
            &dir,
            &agent_http(),
            access.as_ref(),
            Enrollment {
                server,
                name,
                token: None,
                workload: None,
                pending: None,
                allow_pairing: true,
                default_server: "https://api.nodestats.hu",
            },
        )?;
        anstream::println!("\x1b[32mPaired\x1b[0m to {}", identity.server);
    }
    // The Windows service has its own state directory, which only the elevated setup script can write.
    #[cfg(not(target_os = "windows"))]
    if let Some(report) = access::apply(&dir, allow)? {
        println!("{report}");
    }
    anstream::println!(
        "Setting up automatic startup. Your operating system may ask for administrator approval."
    );
    manager.install(&dir, audit_log_access, allow)?;
    anstream::println!("\x1b[32mReady\x1b[0m  Background agent started and enabled at boot.");
    #[cfg(target_os = "windows")]
    println!("You can close this window. Use the NodeStats startup task to check the agent.");
    #[cfg(not(target_os = "windows"))]
    println!("You can close this terminal. Use nodestats status to check the agent.");
    Ok(())
}

#[derive(Serialize)]
#[serde(untagged)]
enum ReportingSample {
    Native(metrics::Sample),
    Desktop(serde_json::Value),
}

impl ReportingSample {
    fn status_snapshot(&self, interval: Duration) -> status::Snapshot {
        let now = OffsetDateTime::now_utc();
        match self {
            Self::Native(sample) => status::Snapshot::from_observations(
                status::observe_metrics(&sample.metrics),
                status::Source::Run,
                interval,
                now,
            ),
            Self::Desktop(value) => status::Snapshot::from_observations(
                status::observe_values(value["metrics"].as_array().map_or(&[], Vec::as_slice)),
                status::Source::Run,
                interval,
                now,
            ),
        }
    }

    fn workload_inventory(&self) -> Vec<serde_json::Value> {
        match self {
            Self::Native(sample) => sample
                .metrics
                .iter()
                .filter(|metric| control::is_inventory_key(&metric.key))
                .filter_map(|metric| serde_json::to_value(metric).ok())
                .collect(),
            Self::Desktop(value) => value["metrics"]
                .as_array()
                .map_or(&[][..], Vec::as_slice)
                .iter()
                .filter(|metric| {
                    metric["key"]
                        .as_str()
                        .is_some_and(control::is_inventory_key)
                })
                .cloned()
                .collect(),
        }
    }

    fn attach(&mut self, sections: BTreeMap<&'static str, serde_json::Value>) {
        match self {
            Self::Native(sample) => sample.extensions.extend(sections),
            Self::Desktop(value) => {
                if let Some(object) = value.as_object_mut() {
                    object.extend(
                        sections
                            .into_iter()
                            .map(|(name, section)| (name.to_owned(), section)),
                    );
                }
            }
        }
    }
}

struct Upload<'a> {
    http: &'a ureq::Agent,
    identity: &'a Identity,
    access: Option<&'a AccessCredentials>,
    authorization: String,
    body: Vec<u8>,
    compressed: Vec<u8>,
    gzip_enabled: bool,
}

impl Upload<'_> {
    fn send(&mut self) -> Result<ureq::Response, Box<ureq::Error>> {
        let request = || {
            monitor_request(self.http, &self.identity.server, "samples", self.access)
                .set("Authorization", &self.authorization)
                .set("Content-Type", "application/json")
        };
        if self.gzip_enabled && self.body.len() >= 1024 {
            self.compressed.clear();
            let mut encoder = GzEncoder::new(&mut self.compressed, Compression::fast());
            let encoded = encoder
                .write_all(&self.body)
                .and_then(|()| encoder.finish());
            if encoded.is_ok() && self.compressed.len() < self.body.len() {
                match request()
                    .set("Content-Encoding", "gzip")
                    .send_bytes(&self.compressed)
                {
                    Err(ureq::Error::Status(415, _)) => self.gzip_enabled = false,
                    result => return result.map_err(Box::new),
                }
            }
        }
        request().send_bytes(&self.body).map_err(Box::new)
    }
}

const COMMAND_STATE_MAX_AGE: Duration = Duration::from_secs(5);
const LOCAL_STATE_MAX_AGE: Duration = Duration::from_secs(60);

fn control_settings(
    identity: &Identity,
    access: Option<&AccessCredentials>,
    host: bool,
    state_dir: &Path,
    managed: bool,
    desktop: bool,
) -> control::Settings {
    control::Settings {
        server: identity.server.clone(),
        token: identity.token.clone(),
        access: access
            .filter(|credentials| credentials.server == identity.server)
            .map(|credentials| control::AccessCredentials {
                client_id: credentials.client_id.clone(),
                client_secret: credentials.client_secret.clone(),
            }),
        host,
        state_dir: state_dir.to_path_buf(),
        managed,
        desktop,
    }
}

fn env_lookup(name: &str) -> Option<String> {
    env::var(name).ok()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IngestResponse {
    task: Option<tasks::TaskCommand>,
    workload_command: Option<workload_control::Command>,
    refresh_interval_ms: Option<u64>,
    task_list: Option<String>,
    process_watches: Option<Vec<String>>,
}

fn wants_full_task_list(response: &IngestResponse) -> bool {
    response.task_list.as_deref() == Some("full")
}

fn build_task_fields(
    snapshot: &tasks::TaskSnapshot,
    result: Option<&tasks::TaskResult>,
    include_full_task_list: bool,
) -> Result<(serde_json::Value, Option<serde_json::Value>)> {
    let legacy_count = snapshot.processes.len().min(tasks::LEGACY_TASK_LIMIT);
    let mut report = json!({"processes": &snapshot.processes[..legacy_count]});
    if let Some(result) = result {
        report["result"] = serde_json::to_value(result)?;
    }
    let task_list = if include_full_task_list {
        Some(serde_json::to_value(
            snapshot.lean_task_list(tasks::TASK_LIST_MAX_BYTES),
        )?)
    } else {
        None
    };
    Ok((report, task_list))
}

fn run(options: RunOptions) -> Result<()> {
    let RunOptions {
        server,
        name,
        workload,
        state_dir,
        enroll_token,
        managed,
        skip_update,
        desktop_events,
        allow_task_management,
        allow_workload_management,
        read_only,
        desktop_samples,
    } = options;
    let workload_for_tasks = workload.clone();
    let default_interval = sample_interval(
        platform_name(),
        desktop_events || desktop_samples,
        desktop_app_installed(),
    );
    let mut interval = default_interval;
    // Keep only the newest local sample while a server request is in flight.
    let desktop_input = desktop_samples.then(|| {
        let latest = Arc::new((Mutex::new(None), Condvar::new()));
        let input = Arc::clone(&latest);
        thread::spawn(move || {
            for line in io::stdin().lock().lines().map_while(Result::ok) {
                if let Ok(sample) = serde_json::from_str::<serde_json::Value>(&line)
                    && sample
                        .get("metrics")
                        .is_some_and(|metrics| metrics.is_array())
                {
                    let (lock, ready) = &*input;
                    *lock.lock().unwrap() = Some(sample);
                    ready.notify_one();
                }
            }
            std::process::exit(0);
        });
        latest
    });
    let dir = resolve_state_dir(state_dir)?;
    if managed
        && !skip_update
        && dir.join("identity.json").is_file()
        && let Some(result) = update::start(&dir)
    {
        return result;
    }
    let _lock = lock_state(&dir)?;
    let policy = PolicyHandle::load(
        EntryPoint::Host,
        Some(dir.clone()),
        Flags {
            read_only,
            allow_task_management,
            allow_workload_management,
        },
        &env_lookup,
    );
    let http = agent_http();
    let access = AccessCredentials::load(&dir)?;
    let pending = dir.join("pending-pairing.json");
    let identity = load_identity(
        &dir,
        &http,
        access.as_ref(),
        Enrollment {
            server,
            name,
            token: enroll_token,
            workload,
            pending: desktop_events.then_some(pending.as_path()),
            allow_pairing: !managed,
            default_server: "http://localhost:8080",
        },
    )?;
    if desktop_events {
        // Keep an approved pairing recoverable until its identity has been saved.
        let _ = fs::remove_file(&pending);
        println!(
            "{}",
            json!({"status":"reporting","nodeId":identity.node_id})
        );
        io::stdout().flush()?;
    } else if managed {
        println!(
            "NodeStats background agent reporting to {}.",
            identity.server
        );
    } else if interval == DESKTOP_SAMPLE_INTERVAL {
        println!(
            "Reporting to {} every second. Press Ctrl+C to stop.",
            identity.server
        );
    } else {
        println!(
            "Reporting to {} every two seconds. Press Ctrl+C to stop.",
            identity.server
        );
    }
    let sampling = policy.sampling();
    let scheduler = Scheduler::new(interval, &sampling);
    let mut collector = (!desktop_samples).then(|| {
        Collector::with_scheduler(
            &scheduler,
            CollectorOptions {
                workload: matches!(platform_name(), "docker" | "kubernetes"),
                interactive: !managed && io::stdin().is_terminal(),
                desktop: desktop_events,
                smart: sampling.smart,
            },
            interval,
        )
    });
    let host = matches!(platform_name(), "linux" | "macos" | "windows")
        && workload_name(workload_for_tasks).is_none();
    let process_watches = Arc::new(watched_processes::ProcessWatchList::new());
    let (mut registry, engines) =
        sections::standard_with_engines(&scheduler, &policy, host, Arc::clone(&process_watches));
    let control = control::ControlChannel::start(
        control_settings(
            &identity,
            access.as_ref(),
            host,
            &dir,
            managed,
            desktop_events || desktop_samples,
        ),
        Arc::clone(&policy),
        engines,
    );
    let status_cache = status::StatusWriter::new(dir.clone(), true);
    let mut status_cache = if managed {
        status_cache.with_system_copy(status::system_status_directory())
    } else {
        status_cache
    };
    let mut tasks: Option<tasks::Tasks> = None;
    let mut send_full_task_list = false;
    let mut workload_result: Option<workload_control::Result> = None;
    let mut task_result: Option<tasks::TaskResult> = None;
    let ping = (!desktop_samples).then(|| network::Ping::start(&identity.server, interval));
    if !desktop_samples {
        thread::sleep(interval);
    }
    let mut failing = false;
    let mut upload = Upload {
        http: &http,
        identity: &identity,
        access: access.as_ref(),
        authorization: format!("Bearer {}", identity.token),
        body: Vec::new(),
        compressed: Vec::new(),
        gzip_enabled: true,
    };
    let mut confirm_update = skip_update;
    let mut backlog = backlog::Backlog::open(
        &dir,
        &identity.node_id,
        config::BacklogSettings::resolve(&config::load_merged(&dir)),
    );
    let mut backlog_config_at = Instant::now();
    loop {
        let start = Instant::now();
        let sampling = policy.sampling();
        if backlog_config_at.elapsed() >= Duration::from_secs(2) {
            backlog.apply_settings(
                config::BacklogSettings::resolve(&config::load_merged(&dir)),
                OffsetDateTime::now_utc(),
            );
            backlog_config_at = Instant::now();
        }
        scheduler.set_interval(Tier::Medium, sampling.medium);
        scheduler.set_interval(Tier::Slow, sampling.slow);
        let mut sample = if let Some(collector) = &mut collector {
            let mut sample = collector.sample();
            if let Some(ping) = &ping {
                sample.metrics.push(ping.reading());
            }
            if !sampling.smart {
                sample
                    .metrics
                    .retain(|metric| !metric.key.starts_with("storage.smart."));
            }
            ReportingSample::Native(sample)
        } else {
            let Some((lock, ready)) = desktop_input.as_deref() else {
                unreachable!("desktop_samples always initializes desktop_input");
            };
            let mut guard = lock.lock().unwrap();
            if guard.is_none() {
                (guard, _) = ready.wait_timeout(guard, interval).unwrap();
            }
            let Some(sample) = guard.take() else {
                continue;
            };
            ReportingSample::Desktop(sample)
        };
        let mut pending = registry.pending(Instant::now());
        sample.attach(pending.take_sections());
        if let Some(backlog_status) = backlog.status()
            && let Ok(value) = serde_json::to_value(&backlog_status)
        {
            sample.attach(BTreeMap::from([("backlog", value)]));
        }
        if let Some(control) = &control {
            control.publish_inventory(sample.workload_inventory());
        }
        status_cache.publish(&sample.status_snapshot(interval));
        let manage_workloads = host && policy.allows(Capability::WorkloadManagement);
        sync_task_sharing(
            &mut tasks,
            host && policy.allows(Capability::TaskManagement),
        );
        if tasks.is_none() {
            send_full_task_list = false;
        }
        let task_snapshot = tasks.as_mut().map(tasks::Tasks::snapshot);
        let command_sample = if tasks.is_some() || manage_workloads {
            let mut value = serde_json::to_value(&sample)?;
            if let Some(snapshot) = &task_snapshot {
                let (report, task_list) =
                    build_task_fields(snapshot, task_result.as_ref(), send_full_task_list)?;
                value["tasks"] = report;
                if let Some(task_list) = task_list {
                    value["taskList"] = task_list;
                }
            }
            if manage_workloads {
                value["workloadControl"] = match &workload_result {
                    Some(result) => json!({"result":result}),
                    None => json!({}),
                };
            }
            Some(value)
        } else {
            None
        };
        upload.body.clear();
        match &command_sample {
            Some(report) => serde_json::to_writer(&mut upload.body, report)?,
            None => serde_json::to_writer(&mut upload.body, &sample)?,
        }
        let request_at = Instant::now();
        if confirm_update {
            update::confirm_startup(&dir);
            confirm_update = false;
        }
        match upload.send() {
            Ok(response) => {
                check_monitor_response(&response)?;
                registry.confirm(&pending, Instant::now());
                if let Ok(body) = serde_json::from_reader::<_, IngestResponse>(
                    response.into_reader().take(65_536),
                ) {
                    process_watches.set(body.process_watches.clone().unwrap_or_default());
                    let next_interval = body
                        .refresh_interval_ms
                        .map(clamp_sample_interval)
                        .unwrap_or(default_interval);
                    if next_interval != interval {
                        interval = next_interval;
                        if let Some(collector) = &mut collector {
                            collector.set_interval(interval);
                        }
                        if let Some(ping) = &ping {
                            ping.set_interval(interval);
                        }
                        if desktop_events {
                            println!(
                                "{}",
                                json!({
                                    "status": "config",
                                    "refreshIntervalMs": body.refresh_interval_ms.map(|ms| clamp_sample_interval(ms).as_millis() as u64)
                                })
                            );
                            let _ = io::stdout().flush();
                        }
                    }
                    send_full_task_list = tasks.is_some() && wants_full_task_list(&body);
                    if tasks.is_some() || manage_workloads {
                        task_result = None;
                        workload_result = None;
                        let authority =
                            Authority::system(&policy, request_at.elapsed(), COMMAND_STATE_MAX_AGE);
                        let handled = |id: &str| {
                            control
                                .as_ref()
                                .is_some_and(|control| control.has_handled(id))
                        };
                        let task = body.task.filter(|task| !handled(&task.id));
                        let workload_command = body
                            .workload_command
                            .filter(|command| !handled(command.id()));
                        if let (Some(manager), Some(task)) = (&tasks, task) {
                            task_result = Some(manager.force_quit(task, &authority));
                        }
                        if manage_workloads && let Some(command) = workload_command {
                            workload_result = Some(
                                match command_sample
                                    .as_ref()
                                    .and_then(|value| value["metrics"].as_array())
                                {
                                    Some(metrics) => command.execute(metrics, &authority),
                                    None => command.unavailable(),
                                },
                            );
                        }
                    }
                }
                if failing {
                    eprintln!("Reporting resumed.");
                }
                failing = false;
                backlog.drain_one(
                    &http,
                    &identity.server,
                    &upload.authorization,
                    access.as_ref(),
                );
            }
            Err(error) => match *error {
                ureq::Error::Status(401 | 403, _) => bail!(
                    "The node credential was rejected. Revoke the old node and pair again using a new state directory."
                ),
                ureq::Error::Status(s, _) if s < 500 && s != 429 => {
                    return Err(anyhow!("The server rejected this sample (HTTP {s})."));
                }
                e => {
                    if backlog::should_buffer_error(&e) {
                        backlog.record_sample(&sample);
                    }
                    if !failing {
                        eprintln!("Reporting interrupted ({e}). Retrying.");
                    }
                    failing = true;
                }
            },
        }
        if !desktop_samples {
            thread::sleep(interval.saturating_sub(start.elapsed()));
        } else {
            thread::sleep(Duration::from_millis(10).saturating_sub(start.elapsed()));
        }
    }
}
fn local_state_max_age(interval: Duration) -> Duration {
    LOCAL_STATE_MAX_AGE.max(interval * 2)
}

fn sync_task_sharing(tasks: &mut Option<tasks::Tasks>, shared: bool) {
    match (shared, tasks.is_some()) {
        (true, false) => *tasks = Some(tasks::Tasks::for_remote()),
        (false, true) => *tasks = None,
        _ => {}
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum LocalCommand {
    Processes {
        id: String,
    },
    ForceQuit(tasks::TaskCommand),
    ProcessAction(tasks::ProcessActionCommand),
    ProcessDetails(tasks::ProcessDetailsCommand),
    ProcessPath(tasks::TaskCommand),
    #[serde(rename_all = "camelCase")]
    StartupItemAction {
        id: String,
        item_id: String,
        action: startup_items::StartupItemAction,
    },
    WorkloadAction(workload_control::Command),
    #[serde(rename_all = "camelCase")]
    Cleanup {
        id: String,
        #[serde(default)]
        dry_run: bool,
        items: Vec<serde_json::Value>,
    },
    Benchmark {
        id: String,
        #[serde(default)]
        settings: serde_json::Value,
    },
    #[serde(rename_all = "camelCase")]
    CancelBenchmark {
        id: String,
        run_id: String,
    },
    /// Lists what takes up the space of one volume. `mode` is `overview` or `duplicates`; the answer carries the
    /// command id, which the app uses as the scan id. The volume is named by its key only.
    #[serde(rename_all = "camelCase")]
    StorageScan {
        id: String,
        volume: String,
        mode: String,
    },
    #[serde(rename_all = "camelCase")]
    CancelStorageScan {
        id: String,
        scan_id: String,
    },
    #[serde(rename_all = "camelCase")]
    SetInterval {
        interval_ms: u64,
    },
}

/// A progress line of a storage scan. It has no `id`, so the app never reads it as an answer.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StorageScanProgressLine<'a> {
    storage_scan_progress: &'a storage_scan::Progress,
}

#[derive(Serialize)]
struct LocalSample<'a> {
    sample: &'a metrics::Sample,
    #[serde(flatten)]
    sections: &'a BTreeMap<&'static str, serde_json::Value>,
    #[cfg(target_os = "macos")]
    #[serde(rename = "metalFps", skip_serializing_if = "Option::is_none")]
    metal_fps: Option<macos::MetalFrameRate>,
}

#[derive(Serialize)]
struct LocalProcesses<'a> {
    id: &'a str,
    processes: &'a [tasks::TaskProcess],
    totals: &'a tasks::TaskTotals,
    truncated: bool,
}

fn write_json_line(buffer: &mut Vec<u8>, value: &impl Serialize) -> Result<()> {
    buffer.clear();
    serde_json::to_writer(&mut *buffer, value)?;
    buffer.push(b'\n');
    io::stdout().lock().write_all(buffer)?;
    Ok(())
}

fn desktop_local(
    server: Option<String>,
    interval_ms: Option<u64>,
    state_dir: Option<PathBuf>,
    read_only: bool,
) -> Result<()> {
    let state_dir = resolve_state_dir(state_dir).ok();
    let mut status_cache = state_dir
        .clone()
        .map(|dir| status::StatusWriter::new(dir, false));
    let policy = PolicyHandle::load(
        EntryPoint::DesktopLocal,
        state_dir,
        Flags {
            read_only,
            ..Flags::default()
        },
        &env_lookup,
    );
    let ping = match server {
        Some(server) => network::Ping::start(
            &endpoint(&server)?,
            interval_ms
                .map(clamp_sample_interval)
                .unwrap_or_else(|| sample_interval(platform_name(), true, desktop_app_installed())),
        ),
        None => network::Ping::default(),
    };
    let hostname = System::host_name();
    println!(
        "{}",
        json!({"status":"local", "features": [control::LOCAL_LOG_FEATURE], "node": {
            "name": hostname.as_deref().unwrap_or("This machine"),
            "hostname": hostname,
            "platform": env::consts::OS,
            "arch": env::consts::ARCH,
            "osVersion": System::long_os_version()
        }})
    );
    io::stdout().flush()?;
    let mut interval = interval_ms
        .map(clamp_sample_interval)
        .unwrap_or_else(|| sample_interval(platform_name(), true, desktop_app_installed()));
    let sampling = policy.sampling();
    let scheduler = Scheduler::new(interval, &sampling);
    let mut collector = Collector::with_scheduler(
        &scheduler,
        CollectorOptions {
            workload: false,
            interactive: false,
            desktop: true,
            smart: sampling.smart,
        },
        interval,
    );
    let mut registry = sections::standard(&scheduler, &policy, true);
    let (commands, requests) = mpsc::sync_channel(8);
    // Log streams have their own thread, so sampling never delays them and they never delay it.
    let logs = control::LocalLogs::start(Arc::clone(&policy), |lines| {
        let mut stdout = io::stdout().lock();
        stdout.write_all(lines)?;
        stdout.flush()
    })?;
    let log_commands = logs.commands();
    thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            if let Ok(command) = serde_json::from_str::<control::LocalLogCommand>(&line) {
                let _ = log_commands.send(command);
            } else if let Ok(command) = serde_json::from_str(&line)
                && commands.send(command).is_err()
            {
                break;
            }
        }
    });

    let mut tasks = tasks::Tasks::new();
    let mut workload_inventory = Vec::new();
    let mut inventory_at = Instant::now();
    let mut workload_action: Option<thread::JoinHandle<()>> = None;
    let mut cleanup_job: Option<thread::JoinHandle<()>> = None;
    let local_benchmark = Arc::new(control::LocalBenchmark::new(Arc::clone(&policy)));
    let mut benchmark_job: Option<thread::JoinHandle<()>> = None;
    let mut benchmark_cancel: Option<thread::JoinHandle<()>> = None;
    let mut storage_scan_job: Option<thread::JoinHandle<()>> = None;
    let mut storage_scan_stop: Option<(String, Arc<AtomicBool>)> = None;
    let mut next_sample = Instant::now() + interval;
    let mut output = Vec::new();
    loop {
        match requests.recv_timeout(next_sample.saturating_duration_since(Instant::now())) {
            Ok(LocalCommand::Processes { id }) => {
                let snapshot = if policy.allows(Capability::TaskManagement) {
                    tasks.snapshot()
                } else {
                    tasks::TaskSnapshot::empty()
                };
                write_json_line(
                    &mut output,
                    &LocalProcesses {
                        id: &id,
                        processes: &snapshot.processes,
                        totals: &snapshot.totals,
                        truncated: snapshot.truncated,
                    },
                )?;
            }
            Ok(LocalCommand::ForceQuit(command)) => {
                let authority =
                    Authority::system(&policy, Duration::ZERO, local_state_max_age(interval));
                write_json_line(&mut output, &tasks.force_quit(command, &authority))?;
            }
            Ok(LocalCommand::ProcessAction(command)) => {
                let policy = Arc::clone(&policy);
                let max_state_age = local_state_max_age(interval);
                thread::spawn(move || {
                    let authority = Authority::system(&policy, Duration::ZERO, max_state_age);
                    let result = tasks::Tasks::new().process_action(command, &authority);
                    let _ = write_json_line(&mut Vec::new(), &result);
                });
            }
            Ok(LocalCommand::ProcessDetails(command)) => {
                let policy = Arc::clone(&policy);
                thread::spawn(move || {
                    let result = if policy.allows(Capability::ProcessRead) {
                        tasks::Tasks::new()
                            .process_details(command, tasks::details::DetailMode::Local)
                    } else {
                        tasks::ProcessDetailsResult {
                            id: command.id,
                            status: "denied",
                            details: None,
                        }
                    };
                    let _ = write_json_line(&mut Vec::new(), &result);
                });
            }
            Ok(LocalCommand::ProcessPath(command)) => {
                let result = if policy.allows(Capability::TaskManagement) {
                    tasks.process_path(command)
                } else {
                    tasks::ProcessPathResult {
                        id: command.id,
                        status: "unavailable",
                        path: None,
                    }
                };
                write_json_line(&mut output, &result)?;
            }
            Ok(LocalCommand::StartupItemAction {
                id,
                item_id,
                action,
            }) => {
                let policy = Arc::clone(&policy);
                thread::spawn(move || {
                    let result = startup_items::run_local_action(policy, &id, &item_id, action);
                    let _ = write_json_line(&mut Vec::new(), &result);
                });
            }
            Ok(LocalCommand::WorkloadAction(command)) => {
                if workload_action
                    .as_ref()
                    .is_some_and(|job| !job.is_finished())
                {
                    write_json_line(&mut output, &command.unavailable())?;
                } else {
                    let inventory = workload_inventory.clone();
                    let policy = Arc::clone(&policy);
                    let state_age = inventory_at.elapsed();
                    let max_state_age = local_state_max_age(interval);
                    workload_action = Some(thread::spawn(move || {
                        let authority = Authority::system(&policy, state_age, max_state_age);
                        let outcome = command.execute(&inventory, &authority);
                        let _ = write_json_line(&mut Vec::new(), &outcome);
                    }));
                }
            }
            Ok(LocalCommand::Cleanup { id, dry_run, items }) => {
                if cleanup_job.as_ref().is_some_and(|job| !job.is_finished()) {
                    write_json_line(&mut output, &control::local_cleanup::busy(&id))?;
                } else {
                    let policy = Arc::clone(&policy);
                    cleanup_job = Some(thread::spawn(move || {
                        let result = control::local_cleanup::run(policy, &id, dry_run, items);
                        let _ = write_json_line(&mut Vec::new(), &result);
                    }));
                }
            }
            Ok(LocalCommand::Benchmark { id, settings }) => {
                if benchmark_job.as_ref().is_some_and(|job| !job.is_finished()) {
                    write_json_line(&mut output, &control::local_benchmark_busy(&id))?;
                } else {
                    let benchmark = Arc::clone(&local_benchmark);
                    benchmark_job = Some(thread::spawn(move || {
                        let result = benchmark.run(&id, settings);
                        let _ = write_json_line(&mut Vec::new(), &result);
                    }));
                }
            }
            Ok(LocalCommand::CancelBenchmark { id, run_id }) => {
                if !benchmark_cancel
                    .as_ref()
                    .is_some_and(|job| !job.is_finished())
                {
                    let benchmark = Arc::clone(&local_benchmark);
                    benchmark_cancel = Some(thread::spawn(move || {
                        let result = benchmark.cancel(&id, &run_id);
                        let _ = write_json_line(&mut Vec::new(), &result);
                    }));
                }
            }
            Ok(LocalCommand::StorageScan { id, volume, mode }) => {
                if storage_scan_job
                    .as_ref()
                    .is_some_and(|job| !job.is_finished())
                {
                    write_json_line(&mut output, &storage_scan::busy(&id))?;
                } else {
                    let stop = Arc::new(AtomicBool::new(false));
                    storage_scan_stop = Some((id.clone(), Arc::clone(&stop)));
                    let policy = Arc::clone(&policy);
                    storage_scan_job = Some(thread::spawn(move || {
                        storage_scan::lower_io_priority();
                        // The app waits for one answer, so a panic must not swallow it.
                        let answer = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            storage_scan::run(
                                &id,
                                &volume,
                                &mode,
                                &policy,
                                &stop,
                                &mut |progress| {
                                    let _ = write_json_line(
                                        &mut Vec::new(),
                                        &StorageScanProgressLine {
                                            storage_scan_progress: progress,
                                        },
                                    );
                                },
                            )
                        }))
                        .unwrap_or_else(|_| storage_scan::crashed(&id));
                        let _ = write_json_line(&mut Vec::new(), &answer);
                    }));
                }
            }
            Ok(LocalCommand::CancelStorageScan { id, scan_id }) => {
                let running = storage_scan_job
                    .as_ref()
                    .is_some_and(|job| !job.is_finished());
                let status = match &storage_scan_stop {
                    Some((current, stop)) if running && *current == scan_id => {
                        stop.store(true, Ordering::Relaxed);
                        "stopping"
                    }
                    _ => "notRunning",
                };
                write_json_line(&mut output, &storage_scan::CancelAnswer { id, status })?;
            }
            Ok(LocalCommand::SetInterval { interval_ms }) => {
                let next = clamp_sample_interval(interval_ms);
                if next != interval {
                    interval = next;
                    collector.set_interval(interval);
                    ping.set_interval(interval);
                    next_sample = next_sample.min(Instant::now() + interval);
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if Instant::now() >= next_sample {
            let started = Instant::now();
            let sampling = policy.sampling();
            scheduler.set_interval(Tier::Medium, sampling.medium);
            scheduler.set_interval(Tier::Slow, sampling.slow);
            let mut sample = collector.sample();
            sample.metrics.push(ping.reading());
            workload_inventory = sample
                .metrics
                .iter()
                .filter(|metric| {
                    metric.key.starts_with("workload.")
                        && (metric.key.ends_with(".present") || metric.key.ends_with(".control"))
                })
                .filter_map(|metric| serde_json::to_value(metric).ok())
                .collect();
            inventory_at = Instant::now();
            logs.publish_inventory(workload_inventory.clone());
            if let Some(cache) = &mut status_cache {
                cache.publish(&status::Snapshot::from_observations(
                    status::observe_metrics(&sample.metrics),
                    status::Source::DesktopLocal,
                    interval,
                    OffsetDateTime::now_utc(),
                ));
            }
            let mut pending = registry.pending(Instant::now());
            let extensions = pending.take_sections();
            write_json_line(
                &mut output,
                &LocalSample {
                    sample: &sample,
                    sections: &extensions,
                    #[cfg(target_os = "macos")]
                    metal_fps: sample.metal_fps,
                },
            )?;
            registry.confirm(&pending, Instant::now());
            next_sample = started + interval;
        }
        io::stdout().flush()?;
    }
}

fn main() -> Result<()> {
    match Cli::parse().command {
        Cmd::Setup {
            server,
            name,
            state_dir,
            audit_log_access,
            allow,
        } => setup(server, name, state_dir, audit_log_access, &allow),
        #[cfg(target_os = "windows")]
        Cmd::ApplyAccess {
            state_dir,
            allow,
            report,
        } => {
            let words = access::apply(&state_dir, &allow)?.unwrap_or_default();
            fs::write(&report, words).context("Writing the access report")
        }
        Cmd::Status {
            json: true,
            state_dir,
            exit_zero,
        } => match status::print(resolve_state_dir(state_dir).ok().as_deref(), exit_zero)? {
            0 => Ok(()),
            code => std::process::exit(code.into()),
        },
        Cmd::Status { json: false, .. } => {
            service::Manager::detect()?.control(service::Action::Status)
        }
        Cmd::Enroll(options) => enroll::run(options),
        Cmd::Esxi(options) => esxi::run(options),
        Cmd::Update(options) => update::cli::run(options),
        Cmd::Start => service::Manager::detect()?.control(service::Action::Start),
        Cmd::Stop => service::Manager::detect()?.control(service::Action::Stop),
        #[cfg(target_os = "windows")]
        Cmd::UnregisterStartup => service::unregister_windows_startup(),
        Cmd::Run(options) => run(options),
        Cmd::DesktopLocal {
            server,
            interval_ms,
            state_dir,
            read_only,
        } => desktop_local(server, interval_ms, state_dir, read_only),
        Cmd::Benchmark(args) => benchmark::cli::execute(args),
        Cmd::Config(args) => match config_cli::run(args)? {
            true => Ok(()),
            false => std::process::exit(1),
        },
        Cmd::Snapshot => {
            let interval = sample_interval(platform_name(), false, desktop_app_installed());
            let mut c = Collector::new(
                matches!(platform_name(), "docker" | "kubernetes"),
                false,
                false,
                interval,
            );
            thread::sleep(interval);
            println!("{}", serde_json::to_string_pretty(&c.sample())?);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn setup_takes_a_list_of_access_choices_and_refuses_anything_else() {
        use super::{Cli, Cmd, access::Access};
        use clap::Parser;
        let parsed = Cli::try_parse_from(["nodestats", "setup", "--allow=logs,docker-control"])
            .unwrap_or_else(|error| panic!("{error}"));
        let Cmd::Setup { allow, .. } = parsed.command else {
            panic!("setup must parse as setup");
        };
        assert_eq!(allow, [Access::Logs, Access::DockerControl]);
        for refused in ["updater", "remote-exec", "everything", ""] {
            let line = ["nodestats", "setup", "--allow", refused];
            assert!(Cli::try_parse_from(line).is_err(), "{refused}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn metal_fps_provenance_is_only_in_the_desktop_local_envelope() {
        let source = super::macos::MetalFrameRate {
            pid: 42,
            value: 59.5,
            at: 1_795_456_801_000,
        };
        let sample = super::metrics::Sample {
            at: time::OffsetDateTime::UNIX_EPOCH,
            metrics: vec![],
            sections: Default::default(),
            extensions: Default::default(),
            metal_fps: Some(source),
        };
        let wire = serde_json::to_value(super::LocalSample {
            sample: &sample,
            sections: &Default::default(),
            metal_fps: sample.metal_fps,
        })
        .unwrap();
        assert_eq!(
            wire["metalFps"],
            serde_json::json!({"pid": 42, "value": 59.5, "at": 1_795_456_801_000_i64}),
        );
        assert_eq!(wire["sample"], serde_json::to_value(&sample).unwrap());
        assert!(wire["sample"].get("metalFps").is_none());
    }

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

    #[test]
    fn uses_one_second_cadence_only_on_desktop_os_with_desktop_app() {
        use std::time::Duration;
        let one = Duration::from_secs(1);
        let two = Duration::from_secs(2);
        for platform in ["macos", "linux", "windows"] {
            assert_eq!(super::sample_interval(platform, true, false), one);
            assert_eq!(super::sample_interval(platform, false, true), one);
            assert_eq!(super::sample_interval(platform, false, false), two);
        }
        for platform in ["docker", "kubernetes", "freebsd"] {
            assert_eq!(super::sample_interval(platform, true, true), two);
        }
    }

    #[test]
    fn clamps_sample_interval_and_parses_commands_and_ingest_config() {
        use std::time::Duration;
        assert_eq!(super::OVERLAY_SAMPLE_INTERVAL, Duration::from_millis(200));
        assert_eq!(super::clamp_sample_interval(1), Duration::from_millis(10));
        assert_eq!(super::clamp_sample_interval(10), Duration::from_millis(10));
        assert_eq!(
            super::clamp_sample_interval(200),
            Duration::from_millis(200)
        );
        assert_eq!(super::clamp_sample_interval(1000), Duration::from_secs(1));
        assert_eq!(
            super::clamp_sample_interval(60_000),
            Duration::from_secs(60)
        );
        assert_eq!(
            super::clamp_sample_interval(99_999),
            Duration::from_secs(60)
        );

        let parsed: super::LocalCommand =
            serde_json::from_str(r#"{"type":"setInterval","intervalMs":10}"#).unwrap();
        assert!(matches!(
            parsed,
            super::LocalCommand::SetInterval { interval_ms: 10 }
        ));

        let cleanup: super::LocalCommand = serde_json::from_str(
            r#"{"type":"cleanup","id":"c1","dryRun":true,"items":[{"id":"a"}]}"#,
        )
        .unwrap();
        assert!(matches!(
            cleanup,
            super::LocalCommand::Cleanup { ref id, dry_run: true, ref items }
                if id == "c1" && items.len() == 1
        ));
        let benchmark: super::LocalCommand = serde_json::from_str(
            r#"{"type":"benchmark","id":"b1","settings":{"cases":["cpu"],"threads":1}}"#,
        )
        .unwrap();
        assert!(matches!(
            benchmark,
            super::LocalCommand::Benchmark { ref id, ref settings }
                if id == "b1" && settings["threads"] == 1
        ));
        let standard: super::LocalCommand =
            serde_json::from_str(r#"{"type":"benchmark","id":"b2"}"#).unwrap();
        assert!(matches!(
            standard,
            super::LocalCommand::Benchmark { ref settings, .. } if settings.is_null()
        ));
        let cancel: super::LocalCommand =
            serde_json::from_str(r#"{"type":"cancelBenchmark","id":"c1","runId":"b1"}"#).unwrap();
        assert!(matches!(
            cancel,
            super::LocalCommand::CancelBenchmark { ref id, ref run_id }
                if id == "c1" && run_id == "b1"
        ));
        let defaulted: super::LocalCommand =
            serde_json::from_str(r#"{"type":"cleanup","id":"c2","items":[]}"#).unwrap();
        assert!(matches!(
            defaulted,
            super::LocalCommand::Cleanup { dry_run: false, .. }
        ));
        let process_action: super::LocalCommand = serde_json::from_str(
            r#"{"type":"processAction","id":"a1","pid":42,"started":"100","action":"setPriority","scope":"tree","priority":"belowNormal"}"#,
        )
        .unwrap();
        assert!(matches!(
            process_action,
            super::LocalCommand::ProcessAction(ref cmd)
                if cmd.id == "a1"
                    && cmd.pid == 42
                    && cmd.started == "100"
                    && cmd.action == crate::tasks::ProcessActionKind::SetPriority
                    && cmd.scope == crate::tasks::ProcessActionScope::Tree
                    && cmd.priority == Some(crate::tasks::ProcessPriority::BelowNormal)
        ));
        let process_details: super::LocalCommand =
            serde_json::from_str(r#"{"type":"processDetails","id":"d1","pid":42,"started":"100"}"#)
                .unwrap();
        assert!(matches!(
            process_details,
            super::LocalCommand::ProcessDetails(ref cmd) if cmd.id == "d1" && cmd.pid == 42
        ));
        let process_path: super::LocalCommand =
            serde_json::from_str(r#"{"type":"processPath","id":"p1","pid":42,"started":"100"}"#)
                .unwrap();
        assert!(matches!(
            process_path,
            super::LocalCommand::ProcessPath(ref cmd) if cmd.id == "p1"
        ));
        let startup_action: super::LocalCommand = serde_json::from_str(
            r#"{"type":"startupItemAction","id":"s1","itemId":"launchAgent:abc","action":"disable"}"#,
        )
        .unwrap();
        assert!(matches!(
            startup_action,
            super::LocalCommand::StartupItemAction { ref id, ref item_id, action }
                if id == "s1"
                    && item_id == "launchAgent:abc"
                    && action == crate::startup_items::StartupItemAction::Disable
        ));

        let with_refresh: super::IngestResponse =
            serde_json::from_str(r#"{"ok":true,"refreshIntervalMs":250}"#).unwrap();
        assert_eq!(with_refresh.refresh_interval_ms, Some(250));
        assert!(!super::wants_full_task_list(&with_refresh));
        let with_full_list: super::IngestResponse =
            serde_json::from_str(r#"{"ok":true,"taskList":"full"}"#).unwrap();
        assert!(super::wants_full_task_list(&with_full_list));
        let with_other_list: super::IngestResponse =
            serde_json::from_str(r#"{"ok":true,"taskList":"legacy"}"#).unwrap();
        assert!(!super::wants_full_task_list(&with_other_list));
        let with_watches: super::IngestResponse =
            serde_json::from_str(r#"{"ok":true,"processWatches":["postgres","node"]}"#).unwrap();
        assert_eq!(
            with_watches.process_watches.as_deref(),
            Some(&["postgres".to_owned(), "node".to_owned()][..])
        );
        let default_refresh: super::IngestResponse =
            serde_json::from_str(r#"{"ok":true}"#).unwrap();
        assert_eq!(default_refresh.refresh_interval_ms, None);
        assert_eq!(default_refresh.process_watches, None);
        assert!(!super::wants_full_task_list(&default_refresh));
    }

    #[test]
    fn task_fields_keep_legacy_200_cut_and_gate_task_list_on_server_negotiation() {
        let mut manager = super::tasks::Tasks::new();
        let snapshot = manager.snapshot();
        let expected_legacy = snapshot
            .processes
            .len()
            .min(super::tasks::LEGACY_TASK_LIMIT);

        let (legacy_only, task_list_none) =
            super::build_task_fields(&snapshot, None, false).unwrap();
        assert_eq!(
            legacy_only["processes"].as_array().unwrap().len(),
            expected_legacy
        );
        assert!(task_list_none.is_none());

        let (legacy_with_full, task_list_some) =
            super::build_task_fields(&snapshot, None, true).unwrap();
        assert_eq!(
            legacy_with_full["processes"].as_array().unwrap().len(),
            expected_legacy
        );
        let full = task_list_some.expect("taskList emitted when server negotiates full");
        assert!(serde_json::to_vec(&full).unwrap().len() <= super::tasks::TASK_LIST_MAX_BYTES);
        assert_eq!(full["totals"]["count"], snapshot.totals.count);
        if let Some(first) = full["processes"].as_array().and_then(|rows| rows.first()) {
            assert!(first.get("exe").is_none());
            assert!(first.get("command").is_none());
            assert!(first.get("virtualMemory").is_none());
        }
    }

    #[test]
    fn detects_packaged_desktop_collectors_and_linux_desktop_entries() {
        use std::{fs, path::Path};
        assert!(super::is_packaged_desktop_exe(Path::new(
            "/Applications/NodeStats.app/Contents/Resources/collector/nodestats"
        )));
        assert!(!super::is_packaged_desktop_exe(Path::new(
            "/usr/local/bin/nodestats"
        )));

        let portable = tempfile::tempdir().unwrap();
        let collector = portable.path().join("resources/collector");
        fs::create_dir_all(&collector).unwrap();
        fs::write(portable.path().join(".nodestats-portable"), "").unwrap();
        assert!(super::is_packaged_desktop_exe(&collector.join("nodestats")));

        let apps = tempfile::tempdir().unwrap();
        assert!(!super::has_nodestats_desktop_entry(apps.path()));
        fs::write(apps.path().join("other.desktop"), "[Desktop Entry]\n").unwrap();
        assert!(!super::has_nodestats_desktop_entry(apps.path()));
        fs::write(
            apps.path().join("com.example.nodestats7fe7ee.desktop"),
            "[Desktop Entry]\n",
        )
        .unwrap();
        assert!(super::has_nodestats_desktop_entry(apps.path()));
        assert!(!super::has_nodestats_desktop_entry(
            &apps.path().join("missing")
        ));
    }
}
