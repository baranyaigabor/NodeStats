//! The `nodestats benchmark` command line.

use super::{
    compare::{self, Comparison},
    control::Cancel,
    interrupt::cancel_on_interrupt,
    model::{CaseKind, CaseResult, Limits, Report, RunMode, RunStatus, Settings, Workload},
    runner::{Runner, host_limits},
    scratch::VolumeSpace,
    stability::StabilityReport,
    store::Store,
    stress::StressReport,
};
use anyhow::{Context, Result, bail};
use clap::{Args, Subcommand, ValueEnum};
use std::{
    fmt::Write,
    path::PathBuf,
    process,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const MIB: u64 = 1 << 20;
const MAX_SECONDS: u64 = 3600;
const MAX_DURATION_ARG: u32 = 6 * 3600;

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
    /// What to measure: `standard`, the sustained load test `stress` or the correctness check
    /// `stability`.
    #[arg(long, value_enum, default_value_t = ModeArg::Standard)]
    mode: ModeArg,
    /// The seconds of the load phase of a stress or stability run.
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..=i64::from(MAX_DURATION_ARG)))]
    duration: Option<u32>,
    /// The workloads of a stress or stability run: cpu, memory, disk and combined.
    #[arg(long, value_delimiter = ',', value_parser = parse_workload)]
    workloads: Vec<Workload>,
    /// Verify the results of a stress run. A stability run always does.
    #[arg(long)]
    verify: bool,
    /// Start a load run although the machine runs on battery power.
    #[arg(long)]
    allow_on_battery: bool,
    /// The seconds that must pass between two load runs.
    #[arg(long)]
    min_rest_seconds: Option<u64>,
    /// Stop the whole run after this many seconds.
    #[arg(long, value_parser = clap::value_parser!(u64).range(1..=MAX_SECONDS))]
    max_seconds: Option<u64>,
    #[arg(long, env = "NODESTATS_STATE_DIR")]
    state_dir: Option<PathBuf>,
}

/// The modes of the command line.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
enum ModeArg {
    Standard,
    Stress,
    Stability,
}

impl ModeArg {
    fn mode(self) -> RunMode {
        match self {
            Self::Standard => RunMode::Standard,
            Self::Stress => RunMode::Stress,
            Self::Stability => RunMode::Stability,
        }
    }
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

fn parse_workload(name: &str) -> Result<Workload, String> {
    [
        Workload::Cpu,
        Workload::Memory,
        Workload::Disk,
        Workload::Combined,
    ]
    .into_iter()
    .find(|workload| workload.name() == name)
    .ok_or_else(|| format!("unknown workload `{name}`, use cpu, memory, disk or combined"))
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
    allow_long_load_runs(&mut limits, &args);
    let settings = settings_from(&args, base_settings(args.mode.mode(), &limits));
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

fn allow_long_load_runs(limits: &mut Limits, args: &RunArgs) {
    limits.max_stress_duration = Duration::from_secs(u64::from(MAX_DURATION_ARG));
    if let Some(seconds) = args.min_rest_seconds {
        limits.min_rest = Duration::from_secs(seconds);
    }
}

fn base_settings(mode: RunMode, limits: &Limits) -> Settings {
    match mode {
        RunMode::Standard => Settings::standard(limits),
        RunMode::Stress => Settings::stress(limits),
        RunMode::Stability => Settings::stability(limits),
    }
}

fn settings_from(args: &RunArgs, mut settings: Settings) -> Settings {
    if !args.cases.is_empty() && settings.mode.is_standard() {
        settings.cases = args.cases.clone();
    }
    if let Some(seconds) = args.duration {
        settings.duration_seconds = seconds;
    }
    if !args.workloads.is_empty() {
        settings.workloads = args.workloads.clone();
    }
    settings.verify_results |= args.verify;
    settings.allow_on_battery = args.allow_on_battery;
    if let Some(threads) = args.threads {
        settings.threads = threads;
    }
    if let Some(mib) = args.memory_mib {
        settings.memory_bytes = mib.saturating_mul(MIB);
    }
    if let Some(mib) = args.disk_mib {
        settings.disk_bytes = mib.saturating_mul(MIB);
    }
    settings.normalized()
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
        "Benchmark {} ({} mode, test version {}): {:?}{}\n",
        report.run_id,
        report.settings.mode.name(),
        report.test_version,
        report.status,
        if replayed { ", stored result" } else { "" }
    );
    for case in &report.cases {
        render_case(&mut text, case);
    }
    if let Some(stress) = &report.stress {
        render_stress(&mut text, stress);
    }
    if let Some(stability) = &report.stability {
        render_stability(&mut text, stability);
    }
    text
}

fn render_stress(text: &mut String, stress: &StressReport) {
    let _ = writeln!(text, "  {}", stress.verdict);
    for workload in &stress.figures.workloads {
        let _ = writeln!(
            text,
            "    {}: burst {:.1}, sustained {:.1} {} ({:.0}%)",
            workload.case.name(),
            workload.burst,
            workload.sustained,
            workload.unit,
            workload.sustained_ratio_percent
        );
    }
    for temperature in &stress.figures.temperatures {
        let _ = writeln!(
            text,
            "    {:?} temperature: peak {:.0} \u{b0}C, steady {:.0} \u{b0}C",
            temperature.group, temperature.peak_celsius, temperature.steady_celsius
        );
    }
}

fn render_stability(text: &mut String, stability: &StabilityReport) {
    let _ = writeln!(text, "  {}", stability.verdict);
    for mismatch in &stability.verification.recorded {
        let _ = writeln!(
            text,
            "    {} mismatch at {}: expected {}, found {}",
            mismatch.case.name(),
            mismatch.offset.map_or_else(
                || mismatch
                    .worker
                    .map_or_else(String::new, |worker| format!("worker {worker}")),
                |offset| format!("byte {offset}")
            ),
            mismatch.expected,
            mismatch.actual
        );
    }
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
