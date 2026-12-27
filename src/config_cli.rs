//! `nodestats config show|apply`: the one place the desktop app reads and writes agent settings.
//!
//! The settings schema stays in Rust. `show` reports every key with its layers, effective value,
//! source and limits. `apply` takes a JSON merge patch on standard input, validates the result and
//! only then replaces `desktop-settings.toml` atomically. Both print one JSON document.

mod apply;
mod catalog;
mod show;
#[cfg(test)]
mod tests;

use crate::policy::{EntryPoint, Flags};
use anyhow::{Context, Result};
use clap::{Args, Subcommand, ValueEnum};
use serde_json::Value;
use std::{
    io::{self, Read, Write},
    path::PathBuf,
};

/// The version of the JSON documents, raised when a field changes meaning.
const SCHEMA_VERSION: u32 = 1;

#[derive(Args)]
pub(crate) struct ConfigArgs {
    #[command(subcommand)]
    command: ConfigCommand,
}

#[derive(Subcommand)]
enum ConfigCommand {
    /// Print every setting with its layers, effective value and source as JSON.
    Show(ShowArgs),
    /// Apply a JSON merge patch from standard input to the settings file of the desktop app.
    Apply(ApplyArgs),
}

#[derive(Args)]
struct ApplyArgs {
    #[command(flatten)]
    target: Target,
    /// Also accept `allow_task_management` and `allow_workload_management`, which the desktop app keeps in its
    /// own switches. The commands the dashboard offers for a background agent need it.
    #[arg(long)]
    master_switches: bool,
}

#[derive(Args)]
struct ShowArgs {
    #[command(flatten)]
    target: Target,
    /// Print the compact machine form instead of the indented one.
    #[arg(long)]
    json: bool,
}

/// Which agent the settings belong to.
#[derive(Args)]
struct Target {
    /// The state directory that holds `config.toml` and `desktop-settings.toml`. Without it the
    /// default directory of this user is used, the one the desktop app's own collector uses.
    #[arg(long, env = "NODESTATS_STATE_DIR")]
    state_dir: Option<PathBuf>,
    /// The entry point whose defaults apply. The desktop app's own collector is `desktop-local`.
    #[arg(long, value_enum, default_value = "host")]
    entry: Entry,
    /// The switch the agent was started with.
    #[arg(long)]
    allow_task_management: bool,
    /// The switch the agent was started with.
    #[arg(long)]
    allow_workload_management: bool,
    /// The switch the agent was started with.
    #[arg(long)]
    read_only: bool,
}

#[derive(Clone, Copy, ValueEnum)]
enum Entry {
    Host,
    DesktopLocal,
}

/// Reads one environment variable.
pub(super) type Lookup = Box<dyn Fn(&str) -> Option<String>>;

/// Everything `show` and `apply` need to resolve one agent's settings.
pub(super) struct Inputs {
    pub state_dir: PathBuf,
    pub entry: EntryPoint,
    pub flags: Flags,
    pub lookup: Lookup,
}

impl TryFrom<Target> for Inputs {
    type Error = anyhow::Error;

    fn try_from(target: Target) -> Result<Self> {
        Ok(Self {
            state_dir: crate::resolve_state_dir(target.state_dir)?,
            entry: match target.entry {
                Entry::Host => EntryPoint::Host,
                Entry::DesktopLocal => EntryPoint::DesktopLocal,
            },
            flags: Flags {
                read_only: target.read_only,
                allow_task_management: target.allow_task_management,
                allow_workload_management: target.allow_workload_management,
            },
            lookup: Box::new(|name| std::env::var(name).ok()),
        })
    }
}

/// Runs a `config` subcommand. Returns whether it succeeded, so a rejected patch exits non-zero
/// after its reasons were printed.
pub(crate) fn run(args: ConfigArgs) -> Result<bool> {
    match args.command {
        ConfigCommand::Show(args) => {
            let compact = args.json;
            let document = show::document(&args.target.try_into()?);
            print(&document, compact)?;
            Ok(true)
        }
        ConfigCommand::Apply(args) => {
            let mut patch = String::new();
            io::stdin()
                .lock()
                .take(crate::config::MAX_CONFIG_BYTES + 1)
                .read_to_string(&mut patch)
                .context("Reading the patch from standard input")?;
            let outcome = apply::run(&args.target.try_into()?, &patch, args.master_switches);
            print(&outcome.body, true)?;
            for warning in &outcome.warnings {
                eprintln!("{warning}");
            }
            Ok(outcome.ok)
        }
    }
}

fn print(document: &Value, compact: bool) -> Result<()> {
    let text = if compact {
        serde_json::to_string(document)?
    } else {
        serde_json::to_string_pretty(document)?
    };
    let mut out = io::stdout().lock();
    writeln!(out, "{text}")?;
    out.flush().context("Writing the result")
}
