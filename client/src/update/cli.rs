//! `nodestats update`: runs the same update job the dashboard can request, from a terminal.

use super::job::{self, Args, Environment, Execution, Fault, JobResult, Status};
use crate::{AccessCredentials, resolve_state_dir, service};
use anyhow::{Result, bail};
use clap::Args as ClapArgs;
use std::{
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

const COMMAND_ID: &str = "local";
const POLL_INTERVAL: Duration = Duration::from_secs(2);

/// Command line options of `nodestats update`.
#[derive(ClapArgs)]
pub struct Options {
    /// Release channel to follow. Defaults to stable.
    #[arg(long)]
    channel: Option<String>,
    /// Exact release the feed has to offer, as major.minor.patch.
    #[arg(long)]
    version: Option<String>,
    #[arg(long, env = "NODESTATS_STATE_DIR")]
    state_dir: Option<PathBuf>,
    /// Stage the update but leave the restart to the next start of the service.
    #[arg(long)]
    no_restart: bool,
    /// Seconds to wait for the restarted service to finish its startup check.
    #[arg(long, default_value_t = 180)]
    wait_seconds: u64,
    /// Print the outcome of the latest update job instead of starting one.
    #[arg(long, conflicts_with_all = ["channel", "version", "no_restart"])]
    status: bool,
}

fn describe(result: &JobResult) -> String {
    let outcome = match (result.status, result.fault) {
        (Status::Succeeded, _) => "Update succeeded",
        (_, Some(Fault::RolledBack)) => "Update rolled back",
        (Status::Unavailable, Some(Fault::AlreadyCurrent)) => "Nothing to update",
        (Status::Unavailable, _) => "Update unavailable",
        (Status::Failed, _) => "Update failed",
    };
    match result.fault {
        Some(fault) => format!("{outcome} [{}]: {}", fault.code(), result.message),
        None => format!("{outcome}: {}", result.message),
    }
}

fn finish(result: &JobResult) -> Result<()> {
    println!("{}", describe(result));
    let harmless =
        result.status == Status::Succeeded || result.fault == Some(Fault::AlreadyCurrent);
    if harmless {
        Ok(())
    } else {
        std::process::exit(1)
    }
}

fn wait_for_outcome(directory: &Path, limit: Duration) -> Option<JobResult> {
    let deadline = Instant::now() + limit;
    loop {
        if let Some(result) = job::latest(directory) {
            return Some(result);
        }
        if Instant::now() >= deadline {
            return None;
        }
        thread::sleep(POLL_INTERVAL);
    }
}

/// Runs the update job and waits for the restarted service to report how it ended.
pub fn run(options: Options) -> Result<()> {
    let state = resolve_state_dir(options.state_dir)?;
    let Some(environment) = Environment::for_build(&state, job::unsupported_reason(true, false))
    else {
        bail!("This platform has no update store.");
    };
    if options.status {
        return match job::latest(&environment.directory) {
            Some(result) => finish(&result),
            None => {
                println!("No update has run on this node yet.");
                Ok(())
            }
        };
    }
    let access = AccessCredentials::load(&state).ok().flatten();
    let args = Args {
        channel: options.channel,
        version: options.version,
    };
    match job::execute(&environment, access.as_ref(), COMMAND_ID, &args) {
        Execution::Finished(result) => finish(&result),
        Execution::RestartRequired if options.no_restart => {
            println!("The update is staged and starts the next time the service starts.");
            Ok(())
        }
        Execution::RestartRequired => {
            println!("The update is staged. Restarting the NodeStats service.");
            service::Manager::detect()?.control(service::Action::Restart)?;
            match wait_for_outcome(
                &environment.directory,
                Duration::from_secs(options.wait_seconds),
            ) {
                Some(result) => finish(&result),
                None => {
                    println!(
                        "The service has not finished its startup check yet. Run nodestats update --status later."
                    );
                    std::process::exit(2)
                }
            }
        }
    }
}
