//! Read-only monitoring of a VMware ESXi host over its vSphere API.
//!
//! The agent does not run on ESXi. A separate instance on another machine reads the host and reports it as its own node
//! with platform `esxi`. The instance has its own state directory, so an agent that watches the machine it runs on is
//! not affected, and it starts none of the local providers: nothing of that machine may appear on the ESXi node.

mod readings;
#[cfg(test)]
mod tests;
mod vsphere;

use crate::{
    AccessCredentials, Identity, Upload, agent_http, check_monitor_response, endpoint, lock_state,
    metrics::{Metric, Sample},
    pair, service,
    workloads::vm_id,
    write_private,
};
use anyhow::{Context, Result, anyhow, bail};
use clap::{Args, Subcommand};
use readings::{Host, Reading, collect};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, BufRead, IsTerminal, Read, Write},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant, SystemTime},
};
use time::OffsetDateTime;
use vsphere::{Failure, Fingerprint, Session, Target, presented_fingerprint};

/// File name of the connection settings inside the state directory of the instance.
const CONFIG_FILE: &str = "esxi.json";
const MAX_CONFIG_BYTES: u64 = 64 * 1024;
const MAX_PASSWORD_BYTES: u64 = 4096;
const DEFAULT_SERVER: &str = "https://api.nodestats.hu";

/// How often a sample is sent. The server calls a node offline after 16 seconds of silence, which is less than ESXi
/// needs for a new value, so a reading is sent more than once.
const REPORT_INTERVAL: Duration = Duration::from_secs(10);
/// How often ESXi is asked. Slightly less than its 20 second period, so every second report asks.
const POLL_INTERVAL: Duration = Duration::from_secs(19);
/// The longest time a reading is repeated. After that the node goes silent and shows as offline.
const READING_MAX_AGE: Duration = Duration::from_secs(45);
const MAX_BACKOFF: Duration = Duration::from_secs(300);

#[derive(Args)]
pub struct Options {
    #[command(subcommand)]
    command: Action,
}

#[derive(Subcommand)]
enum Action {
    /// Log in once and print what the host reports. Nothing is stored or uploaded.
    Check {
        #[command(flatten)]
        connection: Connection,
        /// Print every metric as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Test the login, store it, pair the host with a NodeStats account and start a service that reports it.
    Setup {
        #[command(flatten)]
        connection: Connection,
        #[arg(long, env = "NODESTATS_SERVER", default_value = DEFAULT_SERVER)]
        server: String,
        /// Name of the node in the dashboard.
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        state_dir: Option<PathBuf>,
        /// Pair and store the settings only. Prints the run command instead of installing a service.
        #[arg(long)]
        no_service: bool,
    },
    /// Report the host in the foreground.
    Run {
        /// State directory that setup printed.
        #[arg(long)]
        state_dir: PathBuf,
    },
}

#[derive(Args)]
struct Connection {
    /// Name or address of the ESXi host.
    #[arg(long)]
    host: String,
    /// A local ESXi user with the Read-only role.
    #[arg(long, default_value = "nodestats")]
    user: String,
    /// File that contains the password, or `-` for standard input. Without it, the password is asked for on the terminal.
    #[arg(long)]
    password_file: Option<PathBuf>,
    /// SHA-256 fingerprint of the certificate of the host. Without it, the fingerprint is shown and trust is asked for.
    #[arg(long)]
    fingerprint: Option<String>,
}

/// The stored connection. It holds the password, so the file is private and the type has no `Debug`.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Config {
    host: String,
    fingerprint: String,
    user: String,
    password: String,
}

impl Config {
    fn target(&self) -> Result<Target> {
        Ok(Target {
            host: self.host.clone(),
            fingerprint: Fingerprint::parse(&self.fingerprint)
                .context("The fingerprint must have 64 hexadecimal digits.")?,
            user: self.user.clone(),
            password: self.password.clone(),
        })
    }

    fn load(dir: &Path) -> Result<Self> {
        let file = fs::File::open(dir.join(CONFIG_FILE))
            .context("This directory has no ESXi connection. Run nodestats esxi setup first.")?;
        // The parser error could quote the file, which holds the password.
        serde_json::from_reader(file.take(MAX_CONFIG_BYTES)).map_err(|_| {
            anyhow::anyhow!("{CONFIG_FILE} is damaged. Run nodestats esxi setup again.")
        })
    }
}

impl Connection {
    fn config(self) -> Result<Config> {
        self.config_with(io::stdin().is_terminal())
    }

    /// The settings from the command line. Without a terminal a missing value is an error; with one, the fingerprint and
    /// the password are asked for.
    fn config_with(self, interactive: bool) -> Result<Config> {
        // Checked before the host is contacted, so a refusal here does not reach the network.
        if self.password_file.is_none() && !interactive {
            bail!(
                "Without a terminal the password must come from a file. Pass --password-file, or - to read it from standard input."
            );
        }
        let fingerprint = match self.fingerprint {
            Some(fingerprint) => fingerprint,
            None => {
                let seen = presented_fingerprint(&self.host)?.to_string();
                if !interactive {
                    return Err(untrusted(&self.host, &seen));
                }
                if !confirm_fingerprint(
                    &mut io::stdin().lock(),
                    &mut io::stderr(),
                    &self.host,
                    &seen,
                )? {
                    bail!("The certificate was not trusted. Nothing was saved.");
                }
                seen
            }
        };
        let password = match &self.password_file {
            Some(path) => read_password_file(path)?,
            None => prompt_password(&self.user)?,
        };
        if password.is_empty() {
            bail!("The password is empty.");
        }
        Ok(Config {
            host: self.host,
            fingerprint,
            user: self.user,
            password,
        })
    }
}

/// The refusal without a terminal. It shows the fingerprint, so it can be pinned with `--fingerprint`.
fn untrusted(host: &str, seen: &str) -> anyhow::Error {
    anyhow!(
        "The certificate of {host} is not trusted yet. Its SHA-256 fingerprint is\n{seen}\n\
         Compare it with the certificate the ESXi web interface shows. If it is the same, run the command again \
         with --fingerprint and this value."
    )
}

/// Asks whether the certificate with this fingerprint belongs to the host. Only `y` and `yes` trust it.
fn confirm_fingerprint(
    input: &mut impl BufRead,
    output: &mut impl Write,
    host: &str,
    seen: &str,
) -> Result<bool> {
    writeln!(
        output,
        "The certificate of {host} has the SHA-256 fingerprint"
    )?;
    writeln!(output, "{seen}")?;
    writeln!(
        output,
        "Compare it with the certificate in the ESXi web interface: Host > Manage > Security & users > Certificates."
    )?;
    write!(output, "Trust this certificate? [y/N] ")?;
    output.flush()?;
    let mut answer = String::new();
    input.read_line(&mut answer)?;
    Ok(trusted(&answer))
}

fn trusted(answer: &str) -> bool {
    matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes")
}

fn read_password_file(path: &Path) -> Result<String> {
    let mut password = String::new();
    if path == Path::new("-") {
        io::stdin()
            .take(MAX_PASSWORD_BYTES)
            .read_to_string(&mut password)
    } else {
        fs::File::open(path)
            .context("Opening the password file")?
            .take(MAX_PASSWORD_BYTES)
            .read_to_string(&mut password)
    }
    .context("Reading the password")?;
    Ok(password.trim_end_matches(['\r', '\n']).to_owned())
}

/// Reads the password from the terminal with echo off. The prompt goes to the terminal as well, so a redirected standard
/// input or output never shows it.
#[cfg(unix)]
fn prompt_password(user: &str) -> Result<String> {
    use std::os::fd::AsRawFd;
    let mut tty = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/tty")
        .context("Reading the password needs a terminal. Pass --password-file instead.")?;
    write!(tty, "Password of {user}: ")?;
    tty.flush()?;
    let line = {
        let _echo = EchoOff::new(tty.as_raw_fd())?;
        let mut line = String::new();
        io::BufReader::new(&tty)
            .take(MAX_PASSWORD_BYTES)
            .read_line(&mut line)?;
        line
    };
    writeln!(tty)?;
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

#[cfg(not(unix))]
fn prompt_password(_user: &str) -> Result<String> {
    bail!(
        "This system cannot read a password from the terminal without showing it. Put the password in a file and pass it with --password-file."
    )
}

/// Turns echo off on a terminal until it is dropped. The drop runs on every path out of the read, errors included.
#[cfg(unix)]
struct EchoOff {
    fd: std::os::fd::RawFd,
    original: libc::termios,
}

#[cfg(unix)]
impl EchoOff {
    fn new(fd: std::os::fd::RawFd) -> Result<Self> {
        // SAFETY: an all-zero termios is a valid value, and tcgetattr overwrites all of it.
        let mut original: libc::termios = unsafe { std::mem::zeroed() };
        // SAFETY: fd is an open terminal and original is a valid, writable termios.
        if unsafe { libc::tcgetattr(fd, &mut original) } != 0 {
            return Err(io::Error::last_os_error()).context("Reading the terminal settings");
        }
        let mut quiet = original;
        quiet.c_lflag &= !libc::ECHO;
        // SAFETY: as above. The new settings differ only in echo.
        if unsafe { libc::tcsetattr(fd, libc::TCSANOW, &quiet) } != 0 {
            return Err(io::Error::last_os_error()).context("Hiding the typed password");
        }
        Ok(Self { fd, original })
    }
}

#[cfg(unix)]
impl Drop for EchoOff {
    fn drop(&mut self) {
        // SAFETY: the descriptor belongs to the terminal that EchoOff::new changed, and the caller keeps it open
        // longer than this guard.
        let _ = unsafe { libc::tcsetattr(self.fd, libc::TCSANOW, &self.original) };
    }
}

pub fn run(options: Options) -> Result<()> {
    match options.command {
        Action::Check { connection, json } => check(&connection.config()?, json),
        Action::Setup {
            connection,
            server,
            name,
            state_dir,
            no_service,
        } => setup(&connection.config()?, &server, name, state_dir, no_service),
        Action::Run { state_dir } => report(&std::path::absolute(state_dir)?),
    }
}

fn check(config: &Config, as_json: bool) -> Result<()> {
    let session = Session::open(&config.target()?)?;
    let reading = collect(&session)?;
    if as_json {
        println!("{}", serde_json::to_string_pretty(&reading.metrics)?);
        return Ok(());
    }
    print_summary(session.product(), &reading);
    Ok(())
}

fn print_summary(product: &str, reading: &Reading) {
    println!(
        "{product} on {}",
        reading.host.model.as_deref().unwrap_or("unknown hardware")
    );
    println!(
        "{} metrics, {} datastores, {} virtual machines:",
        reading.metrics.len(),
        reading.datastores,
        reading.machines.len()
    );
    for machine in &reading.machines {
        println!(
            "  {} ({})",
            machine.name,
            if machine.running {
                "running"
            } else {
                "stopped"
            }
        );
    }
    if reading.truncated {
        println!("The host has more objects than NodeStats reports, so some are left out.");
    }
}

/// How the host introduces itself to the server.
///
/// ESXi is often called `localhost.localdomain`. The server merges nodes with equal host names, so two such hosts would
/// become one. The hardware UUID keeps them apart.
fn identity_metadata(host: &Host, product: &str, name: &str) -> Value {
    json!({
        "name": name,
        "platform": "esxi",
        "workload": null,
        "hostname": format!("esxi-{}", vm_id("esxi-host", &host.uuid)),
        "arch": "x86_64",
        "osVersion": product,
    })
}

/// The name of the node: what the user chose, else the host name unless it says nothing.
fn display_name(chosen: Option<String>, host: &Host) -> Result<String> {
    let name = chosen.unwrap_or_else(|| {
        if host.name.to_ascii_lowercase().starts_with("localhost") {
            "ESXi".into()
        } else {
            host.name.clone()
        }
    });
    let name = name.trim();
    if name.is_empty() || name.encode_utf16().count() > 160 {
        bail!("Choose a node name between 1 and 160 characters.");
    }
    Ok(name.to_owned())
}

fn default_state_dir(host: &Host) -> Result<PathBuf> {
    Ok(dirs::config_local_dir()
        .context("Use --state-dir with a writable private directory")?
        .join("NodeStats-esxi")
        .join(vm_id("esxi-host", &host.uuid)))
}

fn read_identity(dir: &Path) -> Result<Option<Identity>> {
    match fs::File::open(dir.join("identity.json")) {
        Ok(file) => serde_json::from_reader(file)
            .map(Some)
            .context("Reading paired identity"),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Setup needs the lock only to pair a new directory. A paired one has nothing to write but its settings, so setup can
/// run while the collector of that directory is running.
fn setup_lock(dir: &Path) -> Result<Option<fs::File>> {
    if dir.join("identity.json").is_file() {
        return Ok(None);
    }
    lock_state(dir).map(Some)
}

/// The name of the unit of one state directory. The default directory is already named by a hash of the host, so its
/// name is used as it is. A custom directory gets a hash of its path, which is safe in a file name.
fn service_unit(dir: &Path, custom: bool) -> Result<String> {
    let id = if custom {
        vm_id(
            "esxi-state",
            dir.to_str()
                .context("Use a UTF-8 path for the state directory")?,
        )
    } else {
        dir.file_name()
            .and_then(|name| name.to_str())
            .context("The state directory has no name")?
            .to_owned()
    };
    Ok(format!("nodestats-esxi-{id}.service"))
}

fn setup(
    config: &Config,
    server: &str,
    name: Option<String>,
    state_dir: Option<PathBuf>,
    no_service: bool,
) -> Result<()> {
    let server = endpoint(server)?;
    let session = Session::open(&config.target()?)?;
    let reading = collect(&session)?;
    print_summary(session.product(), &reading);
    let name = display_name(name, &reading.host)?;
    let custom = state_dir.is_some();
    let dir = match state_dir {
        Some(dir) => std::path::absolute(dir)?,
        None => default_state_dir(&reading.host)?,
    };
    let _lock = setup_lock(&dir)?;
    let paired = read_identity(&dir)?;
    if paired
        .as_ref()
        .is_some_and(|identity| identity.server != server)
    {
        bail!("This host is paired to a different server. Use a separate --state-dir.");
    }
    write_private(&dir.join(CONFIG_FILE), config)?
        .persist(dir.join(CONFIG_FILE))
        .context("Saving the ESXi connection")?;
    if paired.is_none() {
        let metadata = identity_metadata(&reading.host, session.product(), &name);
        let access = AccessCredentials::load(&dir)?;
        let identity = pair(&agent_http(), &server, &metadata, access.as_ref(), None)?;
        let path = dir.join("identity.json");
        write_private(&path, &identity)?
            .persist_noclobber(&path)
            .context("Saving paired identity")?;
    }
    println!("Paired to {server}.");
    let run = format!("nodestats esxi run --state-dir '{}'", dir.display());
    if no_service {
        println!("Start reporting with: {run}");
        return Ok(());
    }
    let unit = service_unit(&dir, custom)?;
    if service::install_esxi(&unit, &dir)? {
        println!("Installed and started {unit}. It runs as you and starts at boot.");
        println!("Status: systemctl status {unit}");
        println!("Log:    journalctl -u {unit}");
        println!("To remove it:");
        println!("  sudo systemctl disable --now {unit}");
        println!("  sudo rm /etc/systemd/system/{unit} && sudo systemctl daemon-reload");
        println!("  rm -r '{}'", dir.display());
    } else {
        println!("No service was installed on this system. Start reporting with: {run}");
    }
    Ok(())
}

/// The wait after `failures` failed polls in a row.
fn backoff(failures: u32) -> Duration {
    (POLL_INTERVAL * 2u32.saturating_pow(failures.saturating_sub(1).min(8))).min(MAX_BACKOFF)
}

/// What the collector knows about the host between two reports.
struct Source {
    dir: PathBuf,
    session: Option<Session>,
    latest: Option<(Instant, Vec<Metric>)>,
    next_poll: Instant,
    failures: u32,
    /// Set after a refused login: the time the settings had. Nothing is tried until they change, because repeated
    /// logins lock the account.
    refused: Option<Option<SystemTime>>,
}

impl Source {
    fn new(dir: &Path) -> Self {
        Self {
            dir: dir.to_path_buf(),
            session: None,
            latest: None,
            next_poll: Instant::now(),
            failures: 0,
            refused: None,
        }
    }

    fn config_time(&self) -> Option<SystemTime> {
        fs::metadata(self.dir.join(CONFIG_FILE))
            .and_then(|file| file.modified())
            .ok()
    }

    fn read(&mut self) -> Result<Reading, Failure> {
        // An idle session can end at any time, which is worth exactly one new login.
        if let Some(session) = &self.session {
            match collect(session) {
                Err(Failure::Expired) => self.session = None,
                result => return result,
            }
        }
        let target = Config::load(&self.dir)
            .and_then(|config| config.target())
            .map_err(|error| Failure::Protocol(error.to_string()))?;
        let session = self.session.insert(Session::open(&target)?);
        collect(session)
    }

    /// Asks the host when it is time to.
    fn refresh(&mut self, now: Instant) {
        if let Some(refused) = self.refused {
            if refused == self.config_time() {
                return;
            }
            self.refused = None;
            self.next_poll = now;
        }
        if now < self.next_poll {
            return;
        }
        let config_time = self.config_time();
        match self.read() {
            Ok(reading) => {
                if self.failures > 0 {
                    eprintln!("ESXi answers again.");
                }
                self.failures = 0;
                self.next_poll = now + POLL_INTERVAL;
                self.latest = Some((now, reading.metrics));
            }
            Err(failure) => {
                self.session = None;
                self.failures = self.failures.saturating_add(1);
                self.next_poll = now + backoff(self.failures);
                if failure == Failure::Rejected {
                    self.refused = Some(config_time);
                    eprintln!("{failure} Waiting for new settings from nodestats esxi setup.");
                } else if self.failures == 1 {
                    eprintln!("{failure} Retrying.");
                }
            }
        }
    }

    /// The last reading while it is recent enough to be sent.
    fn current(&self, now: Instant) -> Option<&[Metric]> {
        self.latest
            .as_ref()
            .filter(|(at, _)| now.saturating_duration_since(*at) <= READING_MAX_AGE)
            .map(|(_, metrics)| metrics.as_slice())
    }
}

fn report(dir: &Path) -> Result<()> {
    let _lock = lock_state(dir)?;
    Config::load(dir)?;
    let identity =
        read_identity(dir)?.context("This host is not paired. Run nodestats esxi setup first.")?;
    let access = AccessCredentials::load(dir)?;
    let http = agent_http();
    let mut upload = Upload {
        http: &http,
        identity: &identity,
        access: access.as_ref(),
        authorization: format!("Bearer {}", identity.token),
        body: Vec::new(),
        compressed: Vec::new(),
        gzip_enabled: true,
    };
    println!("Reporting ESXi to {}.", identity.server);
    let mut source = Source::new(dir);
    let mut failing = false;
    loop {
        let start = Instant::now();
        source.refresh(start);
        if let Some(metrics) = source.current(Instant::now()) {
            let sample = Sample {
                // The clock of the host can be wrong by hours, so the time of this machine counts.
                at: OffsetDateTime::now_utc(),
                metrics: metrics.to_vec(),
                sections: BTreeMap::new(),
                extensions: BTreeMap::new(),
                #[cfg(target_os = "macos")]
                metal_fps: None,
            };
            upload.body.clear();
            serde_json::to_writer(&mut upload.body, &sample)?;
            match upload.send() {
                Ok(response) => {
                    check_monitor_response(&response)?;
                    if failing {
                        eprintln!("Reporting resumed.");
                    }
                    failing = false;
                }
                Err(error) => match *error {
                    ureq::Error::Status(401 | 403, _) => bail!(
                        "The node credential was rejected. Remove identity.json from the state directory and run setup again."
                    ),
                    ureq::Error::Status(status, _) if status < 500 && status != 429 => {
                        bail!("The server rejected this sample (HTTP {status}).")
                    }
                    error => {
                        if !failing {
                            eprintln!("Reporting interrupted ({error}). Retrying.");
                        }
                        failing = true;
                    }
                },
            }
        }
        thread::sleep(REPORT_INTERVAL.saturating_sub(start.elapsed()));
    }
}
