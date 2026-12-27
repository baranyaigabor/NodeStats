//! The `nodestats benchmark` command line.

use super::{
    compare::{self, Comparison},
    control::Cancel,
    interrupt::cancel_on_interrupt,
    model::{CaseKind, CaseResult, Limits, Report, RunMode, RunStatus, Settings, Workload},
    network::wire::NetworkReport,
    runner::{Runner, host_limits},
    scratch::VolumeSpace,
    stability::StabilityReport,
    storage::wire::{Preset, StorageReport},
    store::Store,
    stress::StressReport,
};
use anyhow::{Context, Result, bail};
use clap::{Args, Subcommand, ValueEnum};
use std::{
    fmt::Write,
    path::{Path, PathBuf},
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
    /// Run the disk test on the volume mounted at this mount point, with random writes that reach the drive.
    /// Standard mode only. The volume is picked here on the command line, never by a server.
    #[arg(long, value_name = "MOUNT_POINT")]
    volume: Option<PathBuf>,
    /// Write much more to the volume, to find the speed once its fast cache is full. Needs `--volume`.
    #[arg(long, requires = "volume")]
    sustained: bool,
    /// The most a sustained test writes, in GiB. 32 when omitted.
    #[arg(long, requires = "sustained", value_parser = clap::value_parser!(u64).range(1..=128))]
    sustained_gib: Option<u64>,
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
    /// Network mode only. The most bytes one phase moves. It may lower the configured limit, never raise it.
    #[arg(long, value_parser = clap::value_parser!(u64).range(MIN_NETWORK_BYTES..=MAX_NETWORK_BYTES))]
    max_bytes: Option<u64>,
    #[arg(long, env = "NODESTATS_STATE_DIR")]
    state_dir: Option<PathBuf>,
}

/// The modes of the command line.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
enum ModeArg {
    Standard,
    Stress,
    Stability,
    Network,
}

impl ModeArg {
    fn mode(self) -> RunMode {
        match self {
            Self::Standard => RunMode::Standard,
            Self::Stress => RunMode::Stress,
            Self::Stability => RunMode::Stability,
            Self::Network => RunMode::Network,
        }
    }
}

const MIN_NETWORK_BYTES: u64 = 1024 * 1024;
const MAX_NETWORK_BYTES: u64 = 16 * 1024 * 1024 * 1024;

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

use super::volume;

fn run_benchmark(args: RunArgs) -> Result<()> {
    if args.mode.mode() == RunMode::Network {
        network_stray(&args)?;
    }
    let store = Store::new(&crate::resolve_state_dir(args.state_dir.clone())?);
    let mut limits = host_limits();
    if let Some(seconds) = args.max_seconds {
        limits.max_duration = Duration::from_secs(seconds);
    }
    allow_long_load_runs(&mut limits, &args);
    let settings = settings_from(&args, base_settings(&args, &limits));
    let run_id = args.run_id.clone().unwrap_or_else(generated_run_id);
    let cancel = Cancel::default();
    cancel_on_interrupt(&cancel);
    if let Some(mount_point) = &args.volume {
        eprintln!("{}", write_notice(&settings, &limits, mount_point));
    }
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
        RunStatus::Failed => match run
            .report
            .network
            .as_ref()
            .and_then(|network| network.error.clone())
        {
            Some(reason) => bail!("The network speed test failed: {reason}"),
            None => bail!("The benchmark failed"),
        },
    }
}

/// Refuses the options that belong to the other modes, so a network run never silently ignores them.
fn network_stray(args: &RunArgs) -> Result<()> {
    let stray = [
        ("--cases", !args.cases.is_empty()),
        ("--threads", args.threads.is_some()),
        ("--memory-mib", args.memory_mib.is_some()),
        ("--disk-mib", args.disk_mib.is_some()),
        ("--volume", args.volume.is_some()),
        ("--sustained", args.sustained),
        ("--duration", args.duration.is_some()),
        ("--workloads", !args.workloads.is_empty()),
        ("--verify", args.verify),
        ("--allow-on-battery", args.allow_on_battery),
    ];
    if let Some((flag, _)) = stray.iter().find(|(_, set)| *set) {
        bail!("{flag} does not apply to the network speed test");
    }
    Ok(())
}

fn allow_long_load_runs(limits: &mut Limits, args: &RunArgs) {
    limits.max_stress_duration = Duration::from_secs(u64::from(MAX_DURATION_ARG));
    if let Some(seconds) = args.min_rest_seconds {
        limits.min_rest = Duration::from_secs(seconds);
    }
}

fn base_settings(args: &RunArgs, limits: &Limits) -> Settings {
    if let Some(mount_point) = &args.volume {
        let mut settings = Settings::volume(limits, &volume::key_of(mount_point));
        settings.mode = args.mode.mode();
        if args.sustained {
            settings.preset = Some(Preset::Sustained);
            settings.sustained_bytes = args.sustained_gib.map(|gib| gib.saturating_mul(1 << 30));
        }
        return settings;
    }
    match args.mode.mode() {
        RunMode::Standard => Settings::standard(limits),
        RunMode::Stress => Settings::stress(limits),
        RunMode::Stability => Settings::stability(limits),
        RunMode::Network => Settings::network(limits, args.max_bytes),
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

/// What a volume test is about to write, said before it starts.
fn write_notice(settings: &Settings, limits: &Limits, mount_point: &Path) -> String {
    let bytes = match settings.preset {
        Some(Preset::Sustained) => settings
            .sustained_bytes
            .unwrap_or(limits.default_sustained_bytes),
        _ => settings.disk_bytes,
    };
    format!(
        "This test writes up to {:.1} GiB to {} and removes its file afterwards.",
        bytes as f64 / (1_u64 << 30) as f64,
        mount_point.display()
    )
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
    if let Some(network) = &report.network {
        return render_network(report, network, replayed);
    }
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
    if let Some(storage) = &report.storage {
        render_storage(&mut text, storage);
    }
    text
}

/// The human readable form of a network speed test: the server, the figures and the phases that finished.
fn render_network(report: &Report, network: &NetworkReport, replayed: bool) -> String {
    let mut text = format!(
        "Speed test {} (test version {}): {:?}{}\n",
        report.run_id,
        report.test_version,
        report.status,
        if replayed { " (stored result)" } else { "" },
    );
    if let Some(provider) = network.provider {
        let _ = writeln!(text, "  Provider: {}", provider.name());
    }
    if let Some(server) = &network.server_name {
        let _ = writeln!(text, "  Server: {server}");
    }
    let _ = writeln!(text, "  Host: {}", network.host);
    for skipped in &network.skipped {
        let _ = writeln!(text, "  Left out {}: {}", skipped.server, skipped.reason);
    }
    if let Some(ping) = &network.ping {
        let _ = writeln!(
            text,
            "  Ping: {:.1} ms, jitter {:.1} ms",
            ping.unloaded_ms, ping.jitter_ms
        );
    }
    for (name, transfer) in [("Download", &network.download), ("Upload", &network.upload)] {
        if let Some(transfer) = transfer {
            let note = if transfer.low_confidence == Some(true) {
                " (low confidence)"
            } else {
                ""
            };
            let _ = writeln!(
                text,
                "  {name}: {:.1} Mbps over {} ms, {} stream(s), ended by {:?}{note}",
                transfer.mbps, transfer.duration_ms, transfer.streams, transfer.ended_by
            );
        }
    }
    if network.background_load_warning {
        let _ = writeln!(
            text,
            "  Warning: the processor was busy before the test, the figures may be low"
        );
    }
    if let Some(error) = &network.error {
        let _ = writeln!(text, "  Error: {error}");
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

/// The speeds and the drive facts of a storage test.
fn render_storage(text: &mut String, storage: &StorageReport) {
    let speed = |value: Option<f64>| {
        value.map_or_else(|| "unknown".to_owned(), |value| format!("{value:.0} MiB/s"))
    };
    for (name, phase) in [("write", &storage.write), ("read", &storage.read)] {
        let Some(phase) = phase else { continue };
        let _ = writeln!(
            text,
            "    {name}: peak {}, sustained {}, lowest {}",
            speed(phase.peak_mib_per_second),
            speed(phase.sustained_mib_per_second),
            speed(phase.lowest_mib_per_second)
        );
        if let Some(bytes) = phase.cache_drop_bytes {
            let _ = writeln!(
                text,
                "    the write speed fell after {:.1} GiB",
                bytes as f64 / (1_u64 << 30) as f64
            );
        }
    }
    let drive = &storage.drive;
    if let Some(model) = &drive.model {
        let _ = writeln!(text, "  Drive: {model}");
    }
    if let Some(health) = drive.health_percent {
        let _ = writeln!(text, "    health: {health:.0}%");
    }
    for (name, bytes) in [
        ("lifetime written", drive.lifetime_written_bytes),
        ("lifetime read", drive.lifetime_read_bytes),
    ] {
        if let Some(bytes) = bytes {
            let _ = writeln!(text, "    {name}: {:.2} TB", bytes as f64 / 1e12);
        }
    }
    let _ = writeln!(
        text,
        "  Wrote {:.1} GiB and read {:.1} GiB",
        storage.written_bytes as f64 / (1_u64 << 30) as f64,
        storage.read_bytes as f64 / (1_u64 << 30) as f64
    );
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
