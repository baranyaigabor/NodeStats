//! The status cache and `nodestats status --json`.
//!
//! The running agent publishes a small private file in its state directory on every fast tick. A
//! system service also publishes a world-readable copy in a system location, see [`location`].
//! `status --json` only reads those files, so a status bar polling it never starts a second
//! collector. The output carries the `text`, `tooltip` and `class` fields of a Waybar module next
//! to the machine readable values.

use crate::metrics::Metric;
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tempfile::NamedTempFile;
use time::OffsetDateTime;

pub(crate) mod location;

pub use location::{Found, Location, candidates, discover, system_status_directory};

/// File name of the status cache inside the state directory.
pub const STATUS_FILE: &str = "status.json";
/// Exit code for a fresh cache.
pub const EXIT_FRESH: u8 = 0;
/// Exit code for a cache that is older than its freshness limit.
pub const EXIT_STALE: u8 = 3;
/// Exit code when no cache exists.
pub const EXIT_MISSING: u8 = 4;
/// Exit code when the cache cannot be trusted.
pub const EXIT_CORRUPT: u8 = 5;

const STATUS_VERSION: u8 = 1;
const MAX_STATUS_BYTES: u64 = 8 * 1024;
const STALE_INTERVALS: u32 = 3;
const MIN_STALE_AFTER: Duration = Duration::from_secs(10);
const FUTURE_TOLERANCE: Duration = Duration::from_secs(5);
const MAX_LABEL_CHARS: usize = 80;
const WARNING_LOAD_PERCENT: f64 = 75.;
const CRITICAL_LOAD_PERCENT: f64 = 90.;
const WARNING_MEMORY_PERCENT: f64 = 85.;
const CRITICAL_MEMORY_PERCENT: f64 = 95.;
const WARNING_TEMPERATURE: f64 = 80.;
const CRITICAL_TEMPERATURE: f64 = 90.;
const MAX_PERCENT: f64 = 100.;
const MAX_RATE: f64 = 1e12;
const MAX_WATTS: f64 = 1e5;
const MIN_TEMPERATURE: f64 = -100.;
const MAX_TEMPERATURE: f64 = 250.;
const KILO: f64 = 1000.;

/// Which entry point published the cache.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Source {
    /// `nodestats run`, including the background service.
    Run,
    /// The desktop app's local collector.
    DesktopLocal,
}

/// One metric as the status extraction sees it, whatever its origin.
pub struct Observation<'a> {
    key: &'a str,
    label: &'a str,
    group: &'a str,
    unit: &'a str,
    value: f64,
}

/// Observations of native metrics. Metrics without a value are skipped.
pub fn observe_metrics(metrics: &[Metric]) -> impl Iterator<Item = Observation<'_>> {
    metrics.iter().filter_map(|metric| {
        Some(Observation {
            key: &metric.key,
            label: &metric.label,
            group: metric.group,
            unit: metric.unit,
            value: metric.value?,
        })
    })
}

/// Observations of metrics that arrived as JSON, such as the samples a desktop app pipes in.
pub fn observe_values(values: &[serde_json::Value]) -> impl Iterator<Item = Observation<'_>> {
    values.iter().filter_map(|metric| {
        Some(Observation {
            key: metric["key"].as_str()?,
            label: metric["label"].as_str().unwrap_or_default(),
            group: metric["group"].as_str()?,
            unit: metric["unit"].as_str()?,
            value: metric["value"].as_f64()?,
        })
    })
}

/// The contents of the status cache file.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub version: u8,
    pub source: Source,
    pub agent_version: String,
    #[serde(with = "time::serde::rfc3339")]
    pub updated_at: OffsetDateTime,
    pub interval_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ram: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub net_down: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub net_up: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub power_watts: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub power_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature_label: Option<String>,
}

impl Snapshot {
    /// Condenses a sample into the headline values of a status bar.
    ///
    /// GPU is the busiest engine, power the largest single reading because the domains overlap and
    /// must never be added up, and temperature the hottest sensor.
    pub fn from_observations<'a>(
        observations: impl Iterator<Item = Observation<'a>>,
        source: Source,
        interval: Duration,
        updated_at: OffsetDateTime,
    ) -> Self {
        let mut snapshot = Self {
            version: STATUS_VERSION,
            source,
            agent_version: env!("CARGO_PKG_VERSION").to_owned(),
            updated_at,
            interval_ms: u64::try_from(interval.as_millis()).unwrap_or(u64::MAX),
            cpu: None,
            ram: None,
            gpu: None,
            net_down: None,
            net_up: None,
            power_watts: None,
            power_label: None,
            temperature: None,
            temperature_label: None,
        };
        for observation in observations {
            snapshot.observe(&observation);
        }
        snapshot
    }

    fn observe(&mut self, observation: &Observation<'_>) {
        let value = observation.value;
        if !value.is_finite() {
            return;
        }
        match (observation.key, observation.group, observation.unit) {
            ("cpu.usage", _, _) => self.cpu = Some(value),
            ("memory.usage", _, _) => self.ram = Some(value),
            ("network.download", _, _) => self.net_down = Some(value),
            ("network.upload", _, _) => self.net_up = Some(value),
            (key, "gpu", "%") if !key.ends_with("memory_busy") => {
                self.gpu = Some(self.gpu.map_or(value, |current| current.max(value)));
            }
            (_, "power", "W") if self.power_watts.is_none_or(|current| value > current) => {
                self.power_watts = Some(value);
                self.power_label = Some(clean_label(observation.label));
            }
            (_, "temperature", "°C") if self.temperature.is_none_or(|current| value > current) => {
                self.temperature = Some(value);
                self.temperature_label = Some(clean_label(observation.label));
            }
            _ => {}
        }
    }
}

fn clean_label(label: &str) -> String {
    label
        .chars()
        .filter(|ch| !ch.is_control())
        .take(MAX_LABEL_CHARS)
        .collect()
}

const PUBLIC_FILE_MODE: u32 = 0o644;
const PUBLIC_DIRECTORY_MODE: u32 = 0o755;

/// Who may read a published cache.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Visibility {
    /// Only the owner, as in a private state directory.
    Private,
    /// Every user of the machine, as in the system location.
    Public,
}

struct Target {
    directory: PathBuf,
    create_directory: bool,
    visibility: Visibility,
    failure_logged: bool,
}

impl Target {
    fn publish(&mut self, snapshot: &Snapshot) {
        match self.write(snapshot) {
            Ok(()) => self.failure_logged = false,
            Err(error) if !self.failure_logged => {
                self.failure_logged = true;
                eprintln!(
                    "Cannot update the status cache in {} ({error}).",
                    self.directory.display()
                );
            }
            Err(_) => {}
        }
    }

    fn write(&self, snapshot: &Snapshot) -> io::Result<()> {
        if !self.directory.is_dir() {
            if !self.create_directory {
                return Ok(());
            }
            fs::create_dir_all(&self.directory)?;
            self.open_created_directory()?;
        }
        let bytes = serde_json::to_vec(snapshot)?;
        if bytes.len() as u64 > MAX_STATUS_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "the status snapshot exceeds its size bound",
            ));
        }
        let mut file = NamedTempFile::new_in(&self.directory)?;
        file.write_all(&bytes)?;
        self.open_file(&file)?;
        file.persist(status_path(&self.directory))
            .map_err(|error| error.error)?;
        Ok(())
    }

    fn open_created_directory(&self) -> io::Result<()> {
        match self.visibility {
            Visibility::Private => Ok(()),
            Visibility::Public => set_directory_mode(&self.directory, PUBLIC_DIRECTORY_MODE),
        }
    }

    fn open_file(&self, file: &NamedTempFile) -> io::Result<()> {
        match self.visibility {
            Visibility::Private => Ok(()),
            Visibility::Public => set_file_mode(file.as_file(), PUBLIC_FILE_MODE),
        }
    }
}

#[cfg(unix)]
fn set_directory_mode(directory: &Path, mode: u32) -> io::Result<()> {
    fs::set_permissions(directory, fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn set_directory_mode(_directory: &Path, _mode: u32) -> io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn set_file_mode(file: &fs::File, mode: u32) -> io::Result<()> {
    file.set_permissions(fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn set_file_mode(_file: &fs::File, _mode: u32) -> io::Result<()> {
    Ok(())
}

/// Publishes the status cache atomically.
///
/// The cache in the state directory is owner-only. The optional system copy is readable by every
/// user and never holds more than the snapshot, which carries no secrets.
pub struct StatusWriter {
    targets: Vec<Target>,
}

impl StatusWriter {
    /// A writer for `directory`. The directory is created only when `create_directory` is set,
    /// otherwise publishing is skipped while it does not exist.
    pub fn new(directory: PathBuf, create_directory: bool) -> Self {
        Self {
            targets: vec![Target {
                directory,
                create_directory,
                visibility: Visibility::Private,
                failure_logged: false,
            }],
        }
    }

    /// Also publishes a world-readable copy in `directory`, which is created when it is missing.
    ///
    /// A pre-existing directory keeps its owner and mode, so a service manager can provision it.
    pub fn with_system_copy(mut self, directory: PathBuf) -> Self {
        self.targets.push(Target {
            directory,
            create_directory: true,
            visibility: Visibility::Public,
            failure_logged: false,
        });
        self
    }

    /// Replaces the caches. A failure is logged once per directory and never interrupts reporting
    /// or the other directories.
    pub fn publish(&mut self, snapshot: &Snapshot) {
        for target in &mut self.targets {
            target.publish(snapshot);
        }
    }
}

/// The location of the status cache in a state directory.
pub fn status_path(directory: &Path) -> PathBuf {
    directory.join(STATUS_FILE)
}

/// What reading the cache found.
#[derive(Clone, Debug, PartialEq)]
pub enum Cache {
    /// Recent enough to describe the machine now.
    Fresh(Snapshot),
    /// Present and valid, but the agent stopped updating it.
    Stale(Snapshot),
    /// The agent never published a cache here.
    Missing,
    /// The file is unreadable, oversized, malformed or from an unknown version.
    Corrupt(String),
}

/// Reads and classifies the cache in `directory` at time `now`.
pub fn load(directory: &Path, now: OffsetDateTime) -> Cache {
    let path = status_path(directory);
    match fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_file() => {}
        Ok(_) => return Cache::Corrupt("the status cache is not a regular file".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Cache::Missing,
        Err(error) => return Cache::Corrupt(format!("cannot inspect the status cache: {error}")),
    }
    let bytes = match read_bounded(&path) {
        Ok(bytes) => bytes,
        Err(reason) => return Cache::Corrupt(reason),
    };
    match parse(&bytes) {
        Ok(snapshot) => classify(snapshot, now),
        Err(reason) => Cache::Corrupt(reason),
    }
}

fn read_bounded(path: &Path) -> Result<Vec<u8>, String> {
    let file =
        fs::File::open(path).map_err(|error| format!("cannot read the status cache: {error}"))?;
    let mut bytes = Vec::new();
    file.take(MAX_STATUS_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("cannot read the status cache: {error}"))?;
    if bytes.len() as u64 > MAX_STATUS_BYTES {
        return Err("the status cache exceeds its size bound".into());
    }
    Ok(bytes)
}

fn parse(bytes: &[u8]) -> Result<Snapshot, String> {
    let snapshot: Snapshot = serde_json::from_slice(bytes)
        .map_err(|error| format!("malformed status cache: {error}"))?;
    if snapshot.version != STATUS_VERSION {
        return Err(format!(
            "unsupported status cache version {}",
            snapshot.version
        ));
    }
    validate(&snapshot)?;
    Ok(snapshot)
}

fn validate(snapshot: &Snapshot) -> Result<(), String> {
    let ranges = [
        ("cpu", snapshot.cpu, 0., MAX_PERCENT),
        ("ram", snapshot.ram, 0., MAX_PERCENT),
        ("gpu", snapshot.gpu, 0., MAX_PERCENT),
        ("net_down", snapshot.net_down, 0., MAX_RATE),
        ("net_up", snapshot.net_up, 0., MAX_RATE),
        ("power", snapshot.power_watts, 0., MAX_WATTS),
        (
            "temperature",
            snapshot.temperature,
            MIN_TEMPERATURE,
            MAX_TEMPERATURE,
        ),
    ];
    for (name, value, min, max) in ranges {
        if value.is_some_and(|value| !(min..=max).contains(&value)) {
            return Err(format!("the {name} value is out of range"));
        }
    }
    Ok(())
}

fn classify(snapshot: Snapshot, now: OffsetDateTime) -> Cache {
    let limit = stale_after(snapshot.interval_ms);
    let age = now - snapshot.updated_at;
    let from_the_future = age < -time_duration(FUTURE_TOLERANCE);
    if from_the_future || age > time_duration(limit) {
        Cache::Stale(snapshot)
    } else {
        Cache::Fresh(snapshot)
    }
}

fn stale_after(interval_ms: u64) -> Duration {
    Duration::from_millis(interval_ms)
        .saturating_mul(STALE_INTERVALS)
        .max(MIN_STALE_AFTER)
}

fn time_duration(duration: Duration) -> time::Duration {
    time::Duration::try_from(duration).unwrap_or(time::Duration::MAX)
}

/// The Waybar style class of a status.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Class {
    Ok,
    Warning,
    Critical,
    Stale,
    Offline,
}

/// How fresh the data behind an output is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Fresh,
    Stale,
    Missing,
    Corrupt,
}

/// Network throughput in bytes per second.
#[derive(Debug, PartialEq, Serialize)]
pub struct Network {
    pub down: f64,
    pub up: f64,
}

/// The largest single power reading.
#[derive(Debug, PartialEq, Serialize)]
pub struct Power {
    pub watts: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// The JSON printed by `nodestats status --json`.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Output {
    pub text: String,
    pub tooltip: String,
    pub class: Class,
    pub state: State,
    pub stale: bool,
    #[serde(
        skip_serializing_if = "Option::is_none",
        with = "time::serde::rfc3339::option"
    )]
    pub updated_at: Option<OffsetDateTime>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gpu: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ram: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub net: Option<Network>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub power: Option<Power>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<Location>,
}

impl Output {
    fn without_readings(text: &str, tooltip: String, class: Class, state: State) -> Self {
        Self {
            text: text.into(),
            tooltip,
            class,
            state,
            stale: matches!(state, State::Stale),
            updated_at: None,
            cpu: None,
            gpu: None,
            ram: None,
            net: None,
            power: None,
            temperature: None,
            location: None,
        }
    }

    fn with_readings(snapshot: &Snapshot, state: State, now: OffsetDateTime) -> Self {
        let stale = matches!(state, State::Stale);
        let class = if stale {
            Class::Stale
        } else {
            severity(snapshot)
        };
        let headline = headline(snapshot);
        Self {
            text: if stale {
                format!("{headline} (stale)")
            } else {
                headline
            },
            tooltip: tooltip(snapshot, now),
            class,
            state,
            stale,
            updated_at: Some(snapshot.updated_at),
            cpu: snapshot.cpu,
            gpu: snapshot.gpu,
            ram: snapshot.ram,
            net: network(snapshot),
            power: snapshot.power_watts.map(|watts| Power {
                watts,
                label: snapshot
                    .power_label
                    .clone()
                    .filter(|label| !label.is_empty()),
            }),
            temperature: snapshot.temperature,
            location: None,
        }
    }
}

fn network(snapshot: &Snapshot) -> Option<Network> {
    match (snapshot.net_down, snapshot.net_up) {
        (None, None) => None,
        (down, up) => Some(Network {
            down: down.unwrap_or_default(),
            up: up.unwrap_or_default(),
        }),
    }
}

fn severity(snapshot: &Snapshot) -> Class {
    let exceeds = |value: Option<f64>, limit: f64| value.is_some_and(|value| value >= limit);
    if exceeds(snapshot.cpu, CRITICAL_LOAD_PERCENT)
        || exceeds(snapshot.ram, CRITICAL_MEMORY_PERCENT)
        || exceeds(snapshot.temperature, CRITICAL_TEMPERATURE)
    {
        Class::Critical
    } else if exceeds(snapshot.cpu, WARNING_LOAD_PERCENT)
        || exceeds(snapshot.ram, WARNING_MEMORY_PERCENT)
        || exceeds(snapshot.temperature, WARNING_TEMPERATURE)
    {
        Class::Warning
    } else {
        Class::Ok
    }
}

fn headline(snapshot: &Snapshot) -> String {
    let parts: Vec<String> = [("CPU", snapshot.cpu), ("RAM", snapshot.ram)]
        .into_iter()
        .filter_map(|(name, value)| Some(format!("{name} {:.0}%", value?)))
        .collect();
    if parts.is_empty() {
        "NodeStats".into()
    } else {
        parts.join(" ")
    }
}

fn tooltip(snapshot: &Snapshot, now: OffsetDateTime) -> String {
    let mut lines = Vec::new();
    for (name, value) in [
        ("CPU", snapshot.cpu),
        ("RAM", snapshot.ram),
        ("GPU", snapshot.gpu),
    ] {
        if let Some(value) = value {
            lines.push(format!("{name} {value:.1}%"));
        }
    }
    if let Some(network) = network(snapshot) {
        lines.push(format!(
            "Network down {} up {}",
            format_rate(network.down),
            format_rate(network.up)
        ));
    }
    if let Some(watts) = snapshot.power_watts {
        lines.push(with_label(
            format!("Power {watts:.1} W"),
            snapshot.power_label.as_deref(),
        ));
    }
    if let Some(degrees) = snapshot.temperature {
        lines.push(with_label(
            format!("Temperature {degrees:.0} °C"),
            snapshot.temperature_label.as_deref(),
        ));
    }
    let age = (now - snapshot.updated_at).whole_seconds().max(0);
    lines.push(format!("Updated {age} s ago"));
    lines.join("\n")
}

fn with_label(text: String, label: Option<&str>) -> String {
    match label.filter(|label| !label.is_empty()) {
        Some(label) => format!("{text} ({})", escape_markup(label)),
        None => text,
    }
}

fn escape_markup(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            other => escaped.push(other),
        }
    }
    escaped
}

fn format_rate(bytes_per_second: f64) -> String {
    let mut value = bytes_per_second;
    for unit in ["B/s", "kB/s", "MB/s", "GB/s"] {
        if value < KILO {
            return format!("{value:.1} {unit}");
        }
        value /= KILO;
    }
    format!("{value:.1} TB/s")
}

/// Turns what the readers found into the JSON and the process exit code.
pub fn render(found: &Found, now: OffsetDateTime) -> (Output, u8) {
    let (mut output, code) = match &found.cache {
        Cache::Fresh(snapshot) => (
            Output::with_readings(snapshot, State::Fresh, now),
            EXIT_FRESH,
        ),
        Cache::Stale(snapshot) => (
            Output::with_readings(snapshot, State::Stale, now),
            EXIT_STALE,
        ),
        Cache::Missing => {
            let searched = found
                .searched
                .iter()
                .map(|directory| escape_markup(&directory.display().to_string()))
                .collect::<Vec<_>>()
                .join(" or ");
            let tooltip = format!("The NodeStats agent has not published a status in {searched}.");
            (
                Output::without_readings("offline", tooltip, Class::Offline, State::Missing),
                EXIT_MISSING,
            )
        }
        Cache::Corrupt(reason) => (
            Output::without_readings(
                "offline",
                format!(
                    "The status cache cannot be used: {}.",
                    escape_markup(reason)
                ),
                Class::Offline,
                State::Corrupt,
            ),
            EXIT_CORRUPT,
        ),
    };
    output.location = found.location;
    (output, code)
}

/// Prints the status of the agent and returns the exit code to use.
///
/// The cache in `state_directory` is preferred, the system location is the fallback. `exit_zero`
/// reports success whatever the state, for bars that hide a module whose command fails.
pub fn print(state_directory: Option<&Path>, exit_zero: bool) -> anyhow::Result<u8> {
    let now = OffsetDateTime::now_utc();
    let candidates = candidates(state_directory, &system_status_directory());
    let (output, code) = render(&discover(&candidates, now), now);
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &output)?;
    writeln!(stdout)?;
    stdout.flush()?;
    Ok(exit_status(code, exit_zero))
}

/// The exit code to use for a state, honoring `--exit-zero`.
pub fn exit_status(code: u8, exit_zero: bool) -> u8 {
    if exit_zero { EXIT_FRESH } else { code }
}

#[cfg(test)]
mod tests;
