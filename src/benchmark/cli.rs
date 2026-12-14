//! The `nodestats benchmark` command line.

use super::{
    compare::{self, Comparison},
    control::Cancel,
    interrupt::cancel_on_interrupt,
    model::{CaseKind, CaseResult, Report, RunStatus, Settings},
    runner::{Runner, host_limits},
    scratch::VolumeSpace,
    store::Store,
};
use anyhow::{Context, Result, bail};
use clap::{Args, Subcommand};
use std::{
    fmt::Write,
    path::PathBuf,
    process,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const MIB: u64 = 1 << 20;
const MAX_SECONDS: u64 = 3600;

/// Arguments of `nodestats benchmark`.
#[derive(Args)]
pub(crate) struct BenchmarkArgs {
    #[command(subcommand)]
    action: Action,
}

#[derive(Subcommand)]
enum Action {
    /// Run the fixed processor, memory and disk tests once on this machine.
    Run(RunArgs),
    /// Compare two stored results of the same test version.
    Compare(CompareArgs),
}

#[derive(Args)]
struct RunArgs {
    /// Print the result as JSON.
    #[arg(long)]
    json: bool,
    /// The id of the run. Running an id again prints its stored result without measuring.
    #[arg(long)]
    run_id: Option<String>,
    /// The tests to run: cpu, memory and disk. All three run when omitted.
    #[arg(long, value_delimiter = ',', value_parser = parse_case)]
    cases: Vec<CaseKind>,
    /// The worker threads of the multi thread processor test.
    #[arg(long)]
    threads: Option<u32>,
    /// The size of the memory test buffer, in MiB.
    #[arg(long)]
    memory_mib: Option<u64>,
    /// The size of the disk test file, in MiB.
    #[arg(long)]
    disk_mib: Option<u64>,
    /// Stop the whole run after this many seconds.
    #[arg(long, value_parser = clap::value_parser!(u64).range(1..=MAX_SECONDS))]
    max_seconds: Option<u64>,
    #[arg(long, env = "NODESTATS_STATE_DIR")]
    state_dir: Option<PathBuf>,
}

#[derive(Args)]
struct CompareArgs {
    /// The run id of the earlier result.
    base: String,
    /// The run id of the later result.
    candidate: String,
    /// Print the comparison as JSON.
    #[arg(long)]
    json: bool,
    #[arg(long, env = "NODESTATS_STATE_DIR")]
    state_dir: Option<PathBuf>,
}

fn parse_case(name: &str) -> Result<CaseKind, String> {
    CaseKind::ALL
        .into_iter()
        .find(|case| case.name() == name)
        .ok_or_else(|| format!("unknown test `{name}`, use cpu, memory or disk"))
}

/// Runs the subcommand.
pub(crate) fn execute(args: BenchmarkArgs) -> Result<()> {
    match args.action {
        Action::Run(run) => run_benchmark(run),
        Action::Compare(compare) => compare_results(compare),
    }
}

fn run_benchmark(args: RunArgs) -> Result<()> {
    let store = Store::new(&crate::resolve_state_dir(args.state_dir.clone())?);
    let mut limits = host_limits();
    if let Some(seconds) = args.max_seconds {
        limits.max_duration = Duration::from_secs(seconds);
    }
    let settings = settings_from(&args, Settings::standard(&limits));
    let run_id = args.run_id.clone().unwrap_or_else(generated_run_id);
    let cancel = Cancel::default();
    cancel_on_interrupt(&cancel);
    let run = Runner::new(&store, &VolumeSpace, limits)
        .run(&run_id, settings, &cancel)
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&run.report)?);
    } else {
        print!("{}", render_report(&run.report, run.replayed));
    }
    match run.report.status {
        RunStatus::Completed => Ok(()),
        RunStatus::Cancelled => bail!("The benchmark was cancelled"),
        RunStatus::Failed => bail!("The benchmark failed"),
    }
}

fn settings_from(args: &RunArgs, mut settings: Settings) -> Settings {
    if !args.cases.is_empty() {
        settings.cases = args.cases.clone();
    }
    if let Some(threads) = args.threads {
        settings.threads = threads;
    }
    if let Some(mib) = args.memory_mib {
        settings.memory_bytes = mib.saturating_mul(MIB);
    }
    if let Some(mib) = args.disk_mib {
        settings.disk_bytes = mib.saturating_mul(MIB);
    }
    settings
}

fn generated_run_id() -> String {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs());
    format!("local-{seconds}-{}", process::id())
}

fn compare_results(args: CompareArgs) -> Result<()> {
    let store = Store::new(&crate::resolve_state_dir(args.state_dir)?);
    let load = |run_id: &str| {
        store
            .load(run_id)
            .with_context(|| format!("There is no stored result for run `{run_id}`"))
    };
    let comparison = compare::compare(&load(&args.base)?, &load(&args.candidate)?)
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&comparison)?);
    } else {
        print!("{}", render_comparison(&comparison));
    }
    Ok(())
}

/// The human readable form of a result.
pub(super) fn render_report(report: &Report, replayed: bool) -> String {
    let mut text = format!(
        "Benchmark {} (test version {}): {:?}{}\n",
        report.run_id,
        report.test_version,
        report.status,
        if replayed { ", stored result" } else { "" }
    );
    for case in &report.cases {
        render_case(&mut text, case);
    }
    text
}

fn render_case(text: &mut String, case: &CaseResult) {
    let _ = write!(text, "  {} {:?}", case.case.name(), case.status);
    if let Some(reason) = &case.reason {
        let _ = write!(text, " ({reason})");
    }
    let _ = writeln!(text, " in {} ms", case.duration_ms);
    for metric in &case.metrics {
        let _ = writeln!(
            text,
            "    {}: {:.1} {}",
            metric.name, metric.value, metric.unit
        );
    }
    if let Some(mode) = &case.io_mode {
        let _ = write!(text, "    I/O mode: {}", mode.method);
        if let Some(reason) = &mode.fallback_reason {
            let _ = write!(text, " ({reason})");
        }
        let _ = writeln!(text);
    }
}

fn render_comparison(comparison: &Comparison) -> String {
    let mut text = format!(
        "{} compared with {} (test version {})\n",
        comparison.candidate_run_id, comparison.base_run_id, comparison.test_version
    );
    for change in &comparison.changes {
        let _ = writeln!(
            text,
            "  {} {}: {:.1} -> {:.1} {} (x{:.2})",
            change.case.name(),
            change.metric,
            change.base,
            change.candidate,
            change.unit,
            change.ratio
        );
    }
    for excluded in &comparison.excluded {
        let _ = writeln!(
            text,
            "  {} excluded: {}",
            excluded.case.name(),
            excluded.reason
        );
    }
    text
}

#[cfg(test)]
mod tests;
