//! Opt-in remote update job.
//!
//! A job stages a signed release in the private update store and hands the restart to the
//! supervisor of the managed service. The installed binary stays untouched and acts as the
//! rollback anchor: the staged binary is started by the bootstrap of the installed one, and a
//! `startup-pending` marker records that it has not finished starting yet.
//!
//! The stages are prepare (feed, signature, version, download, hash), stop and swap (job record
//! and staged files become visible together), restart (the supervisor starts the agent again) and
//! the startup check. The outcome is one of `succeeded`, `rolledBack`, `failed` with a reason, or
//! `unsupported`. It survives restarts in `update-job.json`, because the process that started the
//! job usually is not the one that learns the result.
//!
//! A failure before the swap leaves the running instance and the update store exactly as they were.

use super::{
    BinaryFault, FEED, FeedFault, MAX_FEED, PENDING, Version, check_binary, download,
    downloads_url, private_directory, read_limited, target, update_directory, verify_feed, version,
};
use crate::AccessCredentials;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use std::{
    fmt,
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const JOB_FILE: &str = "update-job.json";
const LOCK_FILE: &str = "update.lock";
const MAX_RECORD: u64 = 4096;
const MAX_MESSAGE: usize = 240;
const MAX_CHANNEL_LENGTH: usize = 32;
const DEFAULT_CHANNEL: &str = "stable";
const STALE_AFTER_SECONDS: u64 = 15 * 60;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const LOCK_ATTEMPTS: u32 = 10;
const LOCK_RETRY_DELAY: Duration = Duration::from_millis(25);

/// Exit code of a service process that leaves so its supervisor starts the staged update.
#[expect(
    dead_code,
    reason = "The control channel executor leaves through exit_for_restart"
)]
pub const RESTART_EXIT_CODE: i32 = 75;

/// Arguments of the `selfUpdate` command. There is deliberately no URL: where releases come from
/// is part of the build and never of the command.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Args {
    /// Release channel. Defaults to `stable`.
    pub channel: Option<String>,
    /// Exact release the feed has to offer, as `major.minor.patch`.
    pub version: Option<String>,
}

/// How the command result is classified when it is reported to the server.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    /// The new version runs and passed its startup check.
    Succeeded,
    /// The job did not complete and the previous version keeps running.
    Failed,
    /// The agent cannot or need not update, which is not an error of the job.
    Unavailable,
}

impl Status {
    /// The status name the shared command result schema uses.
    #[cfg_attr(
        not(test),
        expect(dead_code, reason = "The control channel executor reports this name")
    )]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Unavailable => "unavailable",
        }
    }
}

/// The reason code of an update that did not end in `succeeded`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
    /// The new version did not finish startup and the previous version runs again.
    RolledBack,
    /// Containers, the desktop app and unmanaged processes cannot update themselves.
    Unsupported,
    /// The signed feed could not be fetched.
    FeedUnavailable,
    /// The feed signature or its envelope is invalid.
    SignatureInvalid,
    /// The feed does not offer the requested release.
    VersionUnavailable,
    /// The downloaded binary differs from the signed hash or length.
    HashMismatch,
    /// The binary download broke off or could not be started.
    DownloadInterrupted,
    /// The staged files or the job record could not be written, or the update never started.
    SwapFailed,
    /// The agent already runs the requested release.
    AlreadyCurrent,
    /// Another update is still being prepared or waits for its startup check.
    InProgress,
    /// The command arguments are malformed.
    InvalidArguments,
}

impl Fault {
    const ALL: [Self; 11] = [
        Self::RolledBack,
        Self::Unsupported,
        Self::FeedUnavailable,
        Self::SignatureInvalid,
        Self::VersionUnavailable,
        Self::HashMismatch,
        Self::DownloadInterrupted,
        Self::SwapFailed,
        Self::AlreadyCurrent,
        Self::InProgress,
        Self::InvalidArguments,
    ];

    /// The error code the shared schema lists for this reason.
    pub fn code(self) -> &'static str {
        match self {
            Self::RolledBack => "updateRolledBack",
            Self::Unsupported => "updateUnsupported",
            Self::FeedUnavailable => "updateFeedUnavailable",
            Self::SignatureInvalid => "updateSignatureInvalid",
            Self::VersionUnavailable => "updateVersionUnavailable",
            Self::HashMismatch => "updateHashMismatch",
            Self::DownloadInterrupted => "updateDownloadInterrupted",
            Self::SwapFailed => "updateSwapFailed",
            Self::AlreadyCurrent => "updateAlreadyCurrent",
            Self::InProgress => "updateInProgress",
            Self::InvalidArguments => "updateInvalidArguments",
        }
    }

    /// The command status that goes with this reason.
    pub fn status(self) -> Status {
        match self {
            Self::Unsupported | Self::AlreadyCurrent | Self::InProgress => Status::Unavailable,
            Self::RolledBack
            | Self::FeedUnavailable
            | Self::SignatureInvalid
            | Self::VersionUnavailable
            | Self::HashMismatch
            | Self::DownloadInterrupted
            | Self::SwapFailed
            | Self::InvalidArguments => Status::Failed,
        }
    }

    fn from_code(code: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|fault| fault.code() == code)
    }
}

/// The final outcome of an update job, ready to be reported as a command result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JobResult {
    /// The command status.
    pub status: Status,
    /// The reason code, absent when the update succeeded.
    pub fault: Option<Fault>,
    /// A short human readable explanation without secrets.
    pub message: String,
}

impl JobResult {
    fn failure(fault: Fault, message: impl Into<String>) -> Self {
        Self {
            status: fault.status(),
            fault: Some(fault),
            message: shorten(message.into()),
        }
    }

    fn success(message: impl Into<String>) -> Self {
        Self {
            status: Status::Succeeded,
            fault: None,
            message: shorten(message.into()),
        }
    }
}

/// What a job asks its caller to do next.
#[derive(Debug, PartialEq, Eq)]
pub enum Execution {
    /// The job ended without a restart. Report the result now.
    Finished(JobResult),
    /// The update is staged. Leave the process so the supervisor restarts it, then report the
    /// result from [`unreported`] once the next start settled the job.
    RestartRequired,
}

/// A settled job whose result still has to reach the server.
#[cfg_attr(
    not(test),
    expect(dead_code, reason = "The control channel executor reports it")
)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Report {
    /// The identifier of the command that started the job.
    pub command_id: String,
    /// The outcome of the job.
    pub result: JobResult,
}

/// Everything a job needs to know about the installation and the release origin.
pub struct Environment<'a> {
    /// The private update store.
    pub directory: PathBuf,
    /// The key release feeds are verified with. Builds without one cannot update.
    pub key: Option<[u8; 32]>,
    /// The HTTPS origin releases are downloaded from.
    pub origin: &'a str,
    /// The version of the running binary.
    pub current: &'a str,
    /// The operating system and architecture names the feed uses.
    pub target: Option<(&'a str, &'a str)>,
    /// Why this process can never update itself, if it cannot.
    pub unsupported: Option<&'static str>,
    /// The current time in seconds since the Unix epoch.
    pub now: u64,
}

impl Environment<'static> {
    /// The environment of this build: its signing key, release origin, version and update store.
    pub fn for_build(state: &Path, unsupported: Option<&'static str>) -> Option<Self> {
        Some(Self {
            directory: update_directory(state)?,
            key: option_env!("NODESTATS_UPDATE_PUBLIC_KEY").and_then(super::hex::<32>),
            origin: option_env!("NODESTATS_UPDATE_ORIGIN").unwrap_or("https://nodestats.hu"),
            current: env!("CARGO_PKG_VERSION"),
            target: target(),
            unsupported,
            now: unix_seconds(),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum State {
    Restarting,
    Succeeded,
    RolledBack,
    Failed,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    schema: u32,
    command_id: String,
    state: State,
    from: String,
    to: String,
    channel: String,
    file: String,
    started_at: u64,
    finished_at: Option<u64>,
    code: Option<String>,
    message: Option<String>,
    reported: bool,
}

struct Failure {
    fault: Fault,
    message: String,
}

impl Failure {
    fn new(fault: Fault, message: impl Into<String>) -> Self {
        Self {
            fault,
            message: message.into(),
        }
    }

    fn swap(error: impl fmt::Display) -> Self {
        Self::new(
            Fault::SwapFailed,
            format!("The update could not be staged ({error})"),
        )
    }
}

fn shorten(mut message: String) -> String {
    if message.len() > MAX_MESSAGE {
        let mut end = MAX_MESSAGE;
        while !message.is_char_boundary(end) {
            end -= 1;
        }
        message.truncate(end);
    }
    message
}

pub(super) fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

fn show(version: Version) -> String {
    format!("{}.{}.{}", version[0], version[1], version[2])
}

/// Names the reason this process can never update itself, or `None` when it can.
///
/// Containers are updated by replacing the image, the desktop app has its own updater, and a
/// process that is not a managed service has no supervisor that restarts it.
pub fn unsupported_reason(managed: bool, desktop: bool) -> Option<&'static str> {
    if matches!(crate::platform_name(), "docker" | "kubernetes") {
        Some("Containers are updated by replacing the image")
    } else if desktop {
        Some("The desktop app updates itself through its own updater")
    } else if !managed {
        Some("Only the managed background service can restart itself after an update")
    } else if cfg!(unix) && elevated() {
        Some("Updates are disabled for elevated processes")
    } else {
        None
    }
}

#[cfg(unix)]
fn elevated() -> bool {
    unsafe { libc::geteuid() == 0 || libc::geteuid() != libc::getuid() }
}

#[cfg(not(unix))]
fn elevated() -> bool {
    false
}

fn channel_of(args: &Args) -> Result<&str, Failure> {
    let channel = args.channel.as_deref().unwrap_or(DEFAULT_CHANNEL);
    let mut characters = channel.bytes();
    let valid = channel.len() <= MAX_CHANNEL_LENGTH
        && characters
            .next()
            .is_some_and(|first| first.is_ascii_lowercase())
        && characters
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    if valid {
        Ok(channel)
    } else {
        Err(Failure::new(
            Fault::InvalidArguments,
            "The channel must be lowercase letters, digits and dashes",
        ))
    }
}

fn pinned_of(args: &Args) -> Result<Option<Version>, Failure> {
    args.version
        .as_deref()
        .map(|requested| {
            version(requested).ok_or_else(|| {
                Failure::new(
                    Fault::InvalidArguments,
                    "The version must look like major.minor.patch",
                )
            })
        })
        .transpose()
}

fn feed_name(channel: &str) -> String {
    if channel == DEFAULT_CHANNEL {
        FEED.to_owned()
    } else {
        format!("nodestats-updates-v1-{channel}.json")
    }
}

fn read_record(directory: &Path) -> Option<Record> {
    let bytes = read_limited(File::open(directory.join(JOB_FILE)).ok()?, MAX_RECORD).ok()?;
    serde_json::from_slice(&bytes)
        .ok()
        .filter(|record: &Record| record.schema == 1)
}

fn write_record(directory: &Path, record: &Record) -> anyhow::Result<()> {
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(&mut file, record)?;
    file.as_file().sync_all()?;
    file.persist(directory.join(JOB_FILE))?;
    Ok(())
}

fn marker_names(directory: &Path, file: &str) -> bool {
    File::open(directory.join(PENDING))
        .ok()
        .and_then(|marker| read_limited(marker, 512).ok())
        .is_some_and(|content| content == file.as_bytes())
}

fn settle(
    directory: &Path,
    mut record: Record,
    state: State,
    code: Option<Fault>,
    message: String,
    now: u64,
) {
    record.state = state;
    record.finished_at = Some(now);
    record.code = code.map(|fault| fault.code().to_owned());
    record.message = Some(shorten(message));
    let _ = write_record(directory, &record);
}

/// Settles a job whose staged binary passed its startup check. Called by the new version.
pub(super) fn confirm(directory: &Path, running: &str, now: u64) {
    let Some(record) = read_record(directory).filter(|record| record.state == State::Restarting)
    else {
        return;
    };
    if let (Some(running_version), Some(target_version)) = (version(running), version(&record.to))
        && running_version >= target_version
    {
        let message = format!("Updated from {} to {running}", record.from);
        settle(directory, record, State::Succeeded, None, message, now);
    }
}

/// Settles a job whose staged binary did not start. Called when the installed version continues
/// after the bootstrap could not or may not hand over to the staged one.
pub(super) fn fall_back(directory: &Path, running: &str, now: u64) {
    let Some(record) = read_record(directory).filter(|record| record.state == State::Restarting)
    else {
        return;
    };
    let (Some(running_version), Some(target_version)) = (version(running), version(&record.to))
    else {
        return;
    };
    if running_version >= target_version {
        return;
    }
    if marker_names(directory, &record.file) {
        let message = format!(
            "Version {} did not finish startup, so {running} is running again",
            record.to
        );
        settle(
            directory,
            record,
            State::RolledBack,
            Some(Fault::RolledBack),
            message,
            now,
        );
    } else if now.saturating_sub(record.started_at) > STALE_AFTER_SECONDS {
        let message = format!("Version {} was never started", record.to);
        settle(
            directory,
            record,
            State::Failed,
            Some(Fault::SwapFailed),
            message,
            now,
        );
    }
}

fn result_of(record: &Record) -> Option<JobResult> {
    let message = record.message.clone().unwrap_or_default();
    match record.state {
        State::Restarting => None,
        State::Succeeded => Some(JobResult::success(message)),
        State::RolledBack => Some(JobResult::failure(Fault::RolledBack, message)),
        State::Failed => Some(JobResult::failure(
            record
                .code
                .as_deref()
                .and_then(Fault::from_code)
                .unwrap_or(Fault::SwapFailed),
            message,
        )),
    }
}

/// The settled job whose result has not been reported yet, if any.
#[cfg_attr(
    not(test),
    expect(dead_code, reason = "The control channel executor reports it")
)]
pub fn unreported(directory: &Path) -> Option<Report> {
    let record = read_record(directory).filter(|record| !record.reported)?;
    Some(Report {
        command_id: record.command_id.clone(),
        result: result_of(&record)?,
    })
}

/// Records that the result of a job reached the server, so it is not reported again.
#[cfg_attr(
    not(test),
    expect(dead_code, reason = "The control channel executor acknowledges it")
)]
pub fn mark_reported(directory: &Path, command_id: &str) {
    if let Some(mut record) = read_record(directory)
        && record.command_id == command_id
        && record.state != State::Restarting
    {
        record.reported = true;
        let _ = write_record(directory, &record);
    }
}

/// The settled outcome of the latest job, whether or not it was reported.
pub fn latest(directory: &Path) -> Option<JobResult> {
    result_of(&read_record(directory)?)
}

/// Leaves the process so the supervisor of the managed service starts the staged update.
#[expect(
    dead_code,
    reason = "The control channel executor calls it after a staged job"
)]
pub fn exit_for_restart() -> ! {
    std::process::exit(RESTART_EXIT_CODE)
}

/// Takes the exclusive update lock.
///
/// A refusal is confirmed by a short retry, because a lock that was just released can stay held
/// for a moment by a child process another thread of this process is starting between `fork` and
/// `exec`. A genuinely running update check holds the lock far longer than the retries last.
fn lock(directory: &Path) -> Result<File, Failure> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join(LOCK_FILE))
        .map_err(Failure::swap)?;
    for attempt in 0..LOCK_ATTEMPTS {
        if file.try_lock_exclusive().is_ok() {
            return Ok(file);
        }
        if attempt + 1 < LOCK_ATTEMPTS {
            thread::sleep(LOCK_RETRY_DELAY);
        }
    }
    Err(Failure::new(
        Fault::InProgress,
        "Another update check is running right now",
    ))
}

fn refuse_second_job(directory: &Path, now: u64) -> Result<(), Failure> {
    match read_record(directory) {
        Some(record)
            if record.state == State::Restarting
                && now.saturating_sub(record.started_at) <= STALE_AFTER_SECONDS =>
        {
            Err(Failure::new(
                Fault::InProgress,
                format!(
                    "Version {} is staged and waits for its startup check",
                    record.to
                ),
            ))
        }
        _ => Ok(()),
    }
}

fn stage(
    environment: &Environment,
    access: Option<&AccessCredentials>,
    command_id: &str,
    args: &Args,
) -> Result<(), Failure> {
    if let Some(reason) = environment.unsupported {
        return Err(Failure::new(Fault::Unsupported, reason));
    }
    let key = environment
        .key
        .ok_or_else(|| Failure::new(Fault::Unsupported, "This build has no update signing key"))?;
    let (os, arch) = environment.target.ok_or_else(|| {
        Failure::new(
            Fault::Unsupported,
            "No updates are published for this platform",
        )
    })?;
    let channel = channel_of(args)?;
    let pinned = pinned_of(args)?;
    let current = version(environment.current).ok_or_else(|| {
        Failure::new(Fault::Unsupported, "The installed version is not a release")
    })?;
    let downloads = downloads_url(environment.origin).map_err(|error| {
        Failure::new(
            Fault::Unsupported,
            format!("The update origin is not usable ({error})"),
        )
    })?;
    let directory = environment.directory.as_path();
    private_directory(directory).map_err(Failure::swap)?;
    let _lock = lock(directory)?;
    refuse_second_job(directory, environment.now)?;

    let http = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(REQUEST_TIMEOUT)
        .build();
    let feed_url = downloads.join(&feed_name(channel)).map_err(Failure::swap)?;
    let envelope = download(&http, feed_url, access)
        .and_then(|reader| read_limited(reader, MAX_FEED))
        .map_err(|error| {
            Failure::new(
                Fault::FeedUnavailable,
                format!("The update feed is unavailable ({error})"),
            )
        })?;
    let release = verify_feed(&envelope, &key, os, arch).map_err(|fault| match fault {
        FeedFault::Signature(message) => Failure::new(Fault::SignatureInvalid, message),
        FeedFault::Content(message) => Failure::new(Fault::FeedUnavailable, message),
    })?;
    if let Some(requested) = pinned
        && requested != release.version
    {
        return Err(Failure::new(
            Fault::VersionUnavailable,
            format!(
                "The feed offers {}, not {}",
                show(release.version),
                show(requested)
            ),
        ));
    }
    if release.version <= current {
        return Err(Failure::new(
            Fault::AlreadyCurrent,
            format!("Already running {}", environment.current),
        ));
    }

    let mut binary = tempfile::NamedTempFile::new_in(directory).map_err(Failure::swap)?;
    let reader = download(
        &http,
        downloads
            .join(&release.artifact.file)
            .map_err(Failure::swap)?,
        access,
    )
    .map_err(|error| {
        Failure::new(
            Fault::DownloadInterrupted,
            format!("The update download could not start ({error})"),
        )
    })?;
    check_binary(reader, binary.as_file_mut(), &release.artifact).map_err(|fault| match fault {
        BinaryFault::Interrupted => Failure::new(
            Fault::DownloadInterrupted,
            "The update download broke off before it was complete",
        ),
        BinaryFault::Mismatch(message) => Failure::new(Fault::HashMismatch, message),
        BinaryFault::Storage => Failure::swap("the staged binary could not be written"),
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        binary
            .as_file()
            .set_permissions(fs::Permissions::from_mode(0o700))
            .map_err(Failure::swap)?;
    }
    binary.as_file().sync_all().map_err(Failure::swap)?;
    let mut receipt = tempfile::NamedTempFile::new_in(directory).map_err(Failure::swap)?;
    receipt.write_all(&envelope).map_err(Failure::swap)?;
    receipt.as_file().sync_all().map_err(Failure::swap)?;

    let previous = cached_file(directory, &key, os, arch);
    if marker_names(directory, &release.artifact.file) {
        fs::remove_file(directory.join(PENDING)).map_err(Failure::swap)?;
    }
    let record = Record {
        schema: 1,
        command_id: command_id.to_owned(),
        state: State::Restarting,
        from: environment.current.to_owned(),
        to: show(release.version),
        channel: channel.to_owned(),
        file: release.artifact.file.clone(),
        started_at: environment.now,
        finished_at: None,
        code: None,
        message: None,
        reported: false,
    };
    write_record(directory, &record).map_err(Failure::swap)?;
    let path = directory.join(&release.artifact.file);
    let swapped = binary
        .persist(&path)
        .map_err(|error| error.error)
        .and_then(|_| {
            receipt
                .persist(directory.join(FEED))
                .map(|_| ())
                .map_err(|error| error.error)
        });
    if let Err(error) = swapped {
        let _ = fs::remove_file(directory.join(JOB_FILE));
        let _ = fs::remove_file(&path);
        return Err(Failure::swap(error));
    }
    if let Some(old) = previous.filter(|old| old != &release.artifact.file) {
        let _ = fs::remove_file(directory.join(old));
    }
    Ok(())
}

fn cached_file(directory: &Path, key: &[u8; 32], os: &str, arch: &str) -> Option<String> {
    let receipt = read_limited(File::open(directory.join(FEED)).ok()?, MAX_FEED).ok()?;
    verify_feed(&receipt, key, os, arch)
        .ok()
        .map(|entry| entry.artifact.file)
}

/// Runs the prepare, stop and swap stages of an update job.
///
/// On [`Execution::RestartRequired`] the staged files and the job record are in place and the
/// caller has to leave the process with [`exit_for_restart`]. Every other outcome leaves the
/// running instance and the update store as they were.
pub fn execute(
    environment: &Environment,
    access: Option<&AccessCredentials>,
    command_id: &str,
    args: &Args,
) -> Execution {
    match stage(environment, access, command_id, args) {
        Ok(()) => Execution::RestartRequired,
        Err(failure) => Execution::Finished(JobResult::failure(failure.fault, failure.message)),
    }
}

#[cfg(test)]
mod tests;
