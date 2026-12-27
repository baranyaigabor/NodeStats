//! The phases of a network speed test, from the preflight to the report.
//!
//! The order is preflight, then for Apple's network and after it for the nearest servers of the LibreSpeed list: ping, download with a loaded
//! ping, then upload with a loaded ping. A server whose attempt fails is left: its figures are thrown away as a whole,
//! and the next nearest server starts again from the ping, at most [`MAX_SERVERS`] listed servers per run. A stop by the user,
//! the time budget or a lost control channel never falls back; the phases that finished stay in the report.

use super::{
    apple,
    http::{self, Payload},
    librespeed,
    live::LiveFile,
    server::{Plan, refused},
    settings::NetworkConfig,
    stats,
    transfer::{self, Interrupted, PhaseResult, Progress, Shared, sleep_while_running},
    wire::{NetworkLive, NetworkReport, Phase, Ping, Provider, Sample, Skipped, TransferPhase},
};
use crate::benchmark::{Cancel, ChannelLink, control::Control, model::RunStatus, runner::now};
use std::{
    thread,
    time::{Duration, Instant},
};
use sysinfo::{CpuRefreshKind, Pid, ProcessesToUpdate, System};

/// The processor load above which the run goes on with a warning that the figures may be too low.
const BACKGROUND_LOAD_PERCENT: f32 = 85.0;
/// The most characters of an error message that the report keeps.
const MAX_ERROR_CHARS: usize = 400;
/// The most characters of one reason, or of one server name, that a skipped entry keeps.
const MAX_REASON_CHARS: usize = 120;
/// The most bytes a ping answer may carry. A ping answers with a few bytes.
const MAX_PING_BODY_BYTES: usize = 64 * 1024;
/// The most samples of both transfer phases that a report keeps.
const MAX_SAMPLES: usize = 260;
/// The most listed servers one run attempts, nearest first.
pub(crate) const MAX_SERVERS: usize = 3;
/// The seed of the block that every upload stream sends. The same block is used for every run.
const UPLOAD_BLOCK_SEED: u64 = 0x4E53_5045_4544;
const UPLOAD_BLOCK_BYTES: usize = 256 * 1024;

/// The durations and counts of a run. [`Timing::STANDARD`] holds the values of the specification. Tests shorten them
/// through their own value and never change the standard one.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Timing {
    /// The longest a transfer phase lasts.
    pub phase: Duration,
    /// The longest the whole run lasts, over all the servers it attempts.
    pub budget: Duration,
    /// The samples before this moment are warm-up.
    pub warmup: Duration,
    /// The stability check starts at this moment and runs every `stable_every`.
    pub stable_from: Duration,
    pub stable_every: Duration,
    /// The moment at which the streams are scaled up when the speed is high.
    pub scale_at: Duration,
    pub sample_every: Duration,
    pub live_every: Duration,
    pub loaded_ping_every: Duration,
    /// The gap between two pings, and the pings thrown away and measured.
    pub ping_gap: Duration,
    pub ping_discard: usize,
    pub ping_count: usize,
    /// The time the processor load is sampled before the run.
    pub preflight: Duration,
    /// The time the servers of the list have to answer their probe.
    pub probe: Duration,
}

impl Timing {
    /// The values of the specification. The budget is the one the model states for the network run.
    pub(crate) const STANDARD: Self = Self {
        phase: Duration::from_secs(10),
        budget: crate::benchmark::model::NETWORK_BUDGET,
        warmup: Duration::from_secs(2),
        stable_from: Duration::from_secs(7),
        stable_every: Duration::from_millis(500),
        scale_at: Duration::from_millis(1500),
        sample_every: Duration::from_millis(100),
        live_every: Duration::from_millis(200),
        loaded_ping_every: Duration::from_millis(250),
        ping_gap: Duration::from_millis(50),
        ping_discard: 2,
        ping_count: 12,
        preflight: Duration::from_millis(500),
        probe: Duration::from_millis(1500),
    };
}

/// What a run needs from its caller.
pub(crate) struct Inputs<'a> {
    pub run_id: &'a str,
    pub started_at: String,
    /// The phase limit the run asked for. The lower of this and the machine limit applies.
    pub requested_bytes: Option<u64>,
    pub config: &'a NetworkConfig,
    pub timing: Timing,
    pub cancel: &'a Cancel,
    /// The control channel of a run that the server started. Its loss stops the run.
    pub channel: Option<&'a ChannelLink>,
    pub live: &'a LiveFile,
}

/// The status and the report of a finished run.
pub(crate) struct Outcome {
    pub status: RunStatus,
    pub report: NetworkReport,
}

/// The live record and the figures it carries: publishes at most once per `live_every`.
struct Live<'a> {
    file: &'a LiveFile,
    run_id: &'a str,
    started_at: String,
    run_started: Instant,
    every: Duration,
    last: Option<Instant>,
    system: System,
    pid: Pid,
    peak_rss: u64,
    ping_ms: Option<f64>,
    provider: Option<Provider>,
}

/// The figures of the moment, as the live record needs them.
struct View<'a> {
    phase: Phase,
    current_mbps: Option<f64>,
    loaded_ping_ms: Option<f64>,
    streams: u32,
    bytes: u64,
    warmup: bool,
    samples: &'a [Sample],
}

impl<'a> Live<'a> {
    fn new(inputs: &Inputs<'a>) -> Self {
        let pid = Pid::from_u32(std::process::id());
        Self {
            file: inputs.live,
            run_id: inputs.run_id,
            started_at: inputs.started_at.clone(),
            run_started: Instant::now(),
            every: inputs.timing.live_every,
            last: None,
            system: System::new(),
            pid,
            peak_rss: 0,
            ping_ms: None,
            provider: None,
        }
    }

    /// The resident memory of this process, which the report keeps as its largest figure.
    fn sample_rss(&mut self) {
        self.system
            .refresh_processes(ProcessesToUpdate::Some(&[self.pid]), true);
        if let Some(process) = self.system.process(self.pid) {
            self.peak_rss = self.peak_rss.max(process.memory());
        }
    }

    /// Publishes the record when the last one is older than `every`. A phase change always publishes.
    fn update(&mut self, view: View<'_>, force: bool) {
        if !force && self.last.is_some_and(|last| last.elapsed() < self.every) {
            return;
        }
        self.last = Some(Instant::now());
        self.sample_rss();
        let elapsed = self.run_started.elapsed();
        let live = NetworkLive {
            run_id: self.run_id.to_owned(),
            phase: view.phase,
            provider: self.provider,
            started_at: self.started_at.clone(),
            updated_at: now(),
            elapsed_ms: elapsed.as_millis() as u64,
            current_mbps: view.current_mbps.filter(|value| value.is_finite()),
            ping_ms: self.ping_ms,
            loaded_ping_ms: view.loaded_ping_ms,
            active_streams: view.streams,
            bytes_transferred: view.bytes,
            is_warmup: view.warmup,
            samples: view.samples.to_vec(),
        };
        self.file.publish(&live);
    }

    /// Starts an attempt over: the live record shows the ping again, with no figure from the attempt before.
    fn reset(&mut self, provider: Provider) {
        self.provider = Some(provider);
        self.ping_ms = None;
        self.update(
            View {
                phase: Phase::Ping,
                current_mbps: None,
                loaded_ping_ms: None,
                streams: 0,
                bytes: 0,
                warmup: false,
                samples: &[],
            },
            true,
        );
    }
}

/// The figures of one attempt at one server. They reach the report only when the attempt succeeds or the run is
/// stopped; a failed attempt is dropped as a whole.
#[derive(Default)]
struct Partial {
    provider: Option<Provider>,
    host: String,
    server_name: Option<String>,
    ping: Option<Ping>,
    download: Option<PhaseResult>,
    upload: Option<PhaseResult>,
}

impl Partial {
    fn apply(self, report: &mut NetworkReport) {
        report.provider = self.provider;
        report.host = self.host;
        report.server_name = self.server_name;
        report.ping = self.ping;
        report.download = self.download.as_ref().map(|phase| phase.transfer);
        report.upload = self.upload.as_ref().map(|phase| phase.transfer);
        let mut samples: Vec<Sample> = Vec::new();
        for phase in [self.download, self.upload].into_iter().flatten() {
            samples.extend(phase.samples);
        }
        samples.truncate(MAX_SAMPLES);
        report.samples = samples;
    }
}

/// Runs the speed test once and returns its status and report.
pub(crate) fn run(inputs: Inputs<'_>) -> Outcome {
    let control = Control::new(inputs.cancel, inputs.timing.budget);
    let channel = inputs.channel;
    let abort = move || control.check().is_err() || channel.is_some_and(|link| !link.is_up());
    let mut report = NetworkReport {
        provider: None,
        server_name: None,
        skipped: Vec::new(),
        host: String::new(),
        ping: None,
        download: None,
        upload: None,
        samples: Vec::new(),
        background_load_warning: false,
        peak_rss_bytes: None,
        error: None,
    };
    let mut live = Live::new(&inputs);
    live.update(
        View {
            phase: Phase::Ping,
            current_mbps: None,
            loaded_ping_ms: None,
            streams: 0,
            bytes: 0,
            warmup: false,
            samples: &[],
        },
        true,
    );
    report.background_load_warning = background_load(&inputs.timing);
    let result = execute(&inputs, &abort, &mut live, &mut report);
    live.sample_rss();
    report.peak_rss_bytes = (live.peak_rss > 0).then_some(live.peak_rss);
    let status = match result {
        Ok(()) => RunStatus::Completed,
        Err(_) if inputs.cancel.is_cancelled() => RunStatus::Cancelled,
        Err(Interrupted::Stopped) => {
            let reason = if channel.is_some_and(|link| !link.is_up()) {
                "The control channel was lost, so the speed test was stopped"
            } else {
                "The time budget of the speed test ended before it finished"
            };
            report.error = Some(String::from(reason));
            RunStatus::Failed
        }
        Err(Interrupted::Failed(reason)) => {
            report.error = Some(reason.chars().take(MAX_ERROR_CHARS).collect());
            RunStatus::Failed
        }
    };
    Outcome { status, report }
}

/// Attempts Apple's network, then the nearest servers of the list, in order, until one completes. The list is read
/// only when Apple's network failed.
fn execute(
    inputs: &Inputs<'_>,
    abort: &(dyn Fn() -> bool + Sync),
    live: &mut Live<'_>,
    report: &mut NetworkReport,
) -> Result<(), Interrupted> {
    if let Some(url) = &inputs.config.apple_url {
        match apple::plan(url, &inputs.config.roots) {
            Ok(plan) => {
                if attempt(&plan, Provider::Apple, inputs, abort, live, report)? {
                    return Ok(());
                }
            }
            Err(reason) => skip(report, Provider::Apple.name(), &reason),
        }
    }
    let ranked = match nearest(inputs, abort) {
        Ok(ranked) => ranked,
        Err(_) if abort() => return Err(Interrupted::Stopped),
        Err(reason) if report.skipped.is_empty() => return Err(Interrupted::Failed(reason)),
        Err(reason) => {
            skip(report, Provider::Librespeed.name(), &reason);
            return Err(all_failed(report));
        }
    };
    for candidate in ranked.iter().take(MAX_SERVERS) {
        let plan = &candidate.plan;
        if attempt(plan, Provider::Librespeed, inputs, abort, live, report)? {
            return Ok(());
        }
    }
    Err(all_failed(report))
}

/// The servers of the list that answered their probe, nearest first.
fn nearest(
    inputs: &Inputs<'_>,
    abort: &(dyn Fn() -> bool + Sync),
) -> Result<Vec<librespeed::Ranked>, String> {
    let config = inputs.config;
    let listed = librespeed::fetch(&config.list_url, &config.roots, abort)?;
    if listed.is_empty() {
        return Err(String::from(
            "The server list names no server that may be measured to",
        ));
    }
    let ranked = librespeed::rank(&listed, &config.roots, abort, inputs.timing.probe);
    if ranked.is_empty() {
        return Err(String::from("No listed server answered in time"));
    }
    Ok(ranked)
}

/// Measures one server. `true` when it completed, `false` when it failed and the next one may be tried. A stop ends
/// the run and keeps the phases that finished.
fn attempt(
    plan: &Plan,
    provider: Provider,
    inputs: &Inputs<'_>,
    abort: &(dyn Fn() -> bool + Sync),
    live: &mut Live<'_>,
    report: &mut NetworkReport,
) -> Result<bool, Interrupted> {
    live.reset(provider);
    let mut partial = Partial {
        provider: Some(provider),
        ..Partial::default()
    };
    match measure(plan, inputs, abort, live, &mut partial) {
        Ok(()) => {
            partial.apply(report);
            Ok(true)
        }
        Err(Interrupted::Failed(reason)) if !abort() => {
            let label = match provider {
                Provider::Apple => provider.name().to_owned(),
                Provider::Librespeed => plan.label(),
            };
            skip(report, &label, &reason);
            Ok(false)
        }
        Err(_) => {
            partial.apply(report);
            Err(Interrupted::Stopped)
        }
    }
}

/// Notes a server that could not be used, and why.
fn skip(report: &mut NetworkReport, server: &str, reason: &str) {
    report.skipped.push(Skipped {
        server: short(server, MAX_REASON_CHARS),
        reason: short(reason, MAX_REASON_CHARS),
    });
}

/// The failure of a run that no server completed. It names every server and its reason.
fn all_failed(report: &NetworkReport) -> Interrupted {
    let reasons: Vec<String> = report
        .skipped
        .iter()
        .map(|skipped| format!("{}: {}", skipped.server, skipped.reason))
        .collect();
    Interrupted::Failed(format!("No server answered. {}", reasons.join("; ")))
}

/// One attempt at one server: its ping, its download and its upload, each with a loaded ping. The figures of every
/// finished phase are written into `partial` as they finish.
fn measure(
    plan: &Plan,
    inputs: &Inputs<'_>,
    abort: &(dyn Fn() -> bool + Sync),
    live: &mut Live<'_>,
    partial: &mut Partial,
) -> Result<(), Interrupted> {
    partial.host = plan.host.clone();
    partial.server_name = plan.server_name.clone();
    let limit = phase_limit(inputs.requested_bytes, inputs.config.max_phase_bytes);

    let mut connection = plan.connect(abort).map_err(map_http)?;
    let ping = measure_ping(plan, &mut connection, &inputs.timing, abort)?;
    live.ping_ms = Some(ping.unloaded_ms);
    partial.ping = Some(ping);
    live.update(
        View {
            phase: Phase::Ping,
            current_mbps: None,
            loaded_ping_ms: None,
            streams: 0,
            bytes: 0,
            warmup: false,
            samples: &[],
        },
        true,
    );

    let block = stats::random_block(UPLOAD_BLOCK_SEED, UPLOAD_BLOCK_BYTES);
    let download = transfer_phase(
        plan,
        TransferPhase::Download,
        limit,
        inputs,
        &block,
        abort,
        live,
    )?;
    if let Some(ping) = partial.ping.as_mut() {
        ping.download_loaded_ms = download.loaded_ping_ms;
    }
    partial.download = Some(download);

    let upload = transfer_phase(
        plan,
        TransferPhase::Upload,
        limit,
        inputs,
        &block,
        abort,
        live,
    )?;
    if let Some(ping) = partial.ping.as_mut() {
        ping.upload_loaded_ms = upload.loaded_ping_ms;
    }
    partial.upload = Some(upload);
    Ok(())
}

/// The most bytes one phase moves: the lower of what the run asks for and the machine allows.
fn phase_limit(requested: Option<u64>, machine: u64) -> u64 {
    requested.map_or(machine, |bytes| bytes.min(machine))
}

/// The ping: a few requests that are thrown away, then the timed ones, all on one keep-alive connection. The ping is
/// the lowest of the timed round trips.
fn measure_ping(
    plan: &Plan,
    connection: &mut http::Connection,
    timing: &Timing,
    abort: &(dyn Fn() -> bool + Sync),
) -> Result<Ping, Interrupted> {
    let path = plan.ping_path();
    let mut round_trips = Vec::with_capacity(timing.ping_count);
    for index in 0..timing.ping_discard + timing.ping_count {
        if index > 0 {
            sleep_while_running(timing.ping_gap, abort);
        }
        if abort() {
            return Err(Interrupted::Stopped);
        }
        let started = Instant::now();
        let head = connection
            .request("GET", path, &[], Payload::Empty, abort)
            .map_err(map_http)?;
        if !(200..300).contains(&head.status) {
            return Err(Interrupted::Failed(refused(&head)));
        }
        connection
            .drain(MAX_PING_BODY_BYTES, abort)
            .map_err(map_http)?;
        if index >= timing.ping_discard {
            round_trips.push(started.elapsed().as_secs_f64() * 1000.0);
        }
    }
    let unloaded_ms = stats::minimum(&round_trips)
        .ok_or_else(|| Interrupted::Failed(String::from("The ping produced no figure")))?;
    let jitter_ms = stats::jitter(&round_trips)
        .ok_or_else(|| Interrupted::Failed(String::from("The ping produced no jitter")))?;
    Ok(Ping {
        unloaded_ms,
        jitter_ms,
        download_loaded_ms: None,
        upload_loaded_ms: None,
    })
}

/// One transfer phase with its loaded ping, published to the live record as it goes.
fn transfer_phase(
    plan: &Plan,
    direction: TransferPhase,
    limit: u64,
    inputs: &Inputs<'_>,
    block: &[u8],
    abort: &(dyn Fn() -> bool + Sync),
    live: &mut Live<'_>,
) -> Result<PhaseResult, Interrupted> {
    let phase = match direction {
        TransferPhase::Download => Phase::Download,
        TransferPhase::Upload => Phase::Upload,
    };
    live.update(
        View {
            phase,
            current_mbps: None,
            loaded_ping_ms: None,
            streams: 0,
            bytes: 0,
            warmup: true,
            samples: &[],
        },
        true,
    );
    let shared = Shared::new(plan, direction, limit, inputs.timing, block, abort);
    let result = transfer::measure(&shared, &mut |progress: &Progress<'_>| {
        live.update(
            View {
                phase,
                current_mbps: progress.mbps,
                loaded_ping_ms: progress.loaded_ping_ms,
                streams: progress.streams,
                bytes: progress.bytes,
                warmup: progress.warmup,
                samples: progress.samples,
            },
            false,
        );
    });
    result.map_err(|interrupted| match interrupted {
        Interrupted::Failed(reason) if !abort() => Interrupted::Failed(reason),
        _ => Interrupted::Stopped,
    })
}

/// The processor load over the preflight time, from `sysinfo`. A load above the limit is a warning, not a refusal.
fn background_load(timing: &Timing) -> bool {
    let mut system = System::new();
    system.refresh_cpu_specifics(CpuRefreshKind::nothing().with_cpu_usage());
    thread::sleep(timing.preflight);
    system.refresh_cpu_specifics(CpuRefreshKind::nothing().with_cpu_usage());
    system.global_cpu_usage() > BACKGROUND_LOAD_PERCENT
}

/// A failure of a connection. A stop asked by the caller is not a failure.
fn map_http(error: http::Error) -> Interrupted {
    match error {
        http::Error::Aborted => Interrupted::Stopped,
        http::Error::Lost(reason) => {
            Interrupted::Failed(format!("The connection was lost: {reason}"))
        }
        http::Error::Protocol(reason) => Interrupted::Failed(reason),
    }
}

/// The first `limit` characters of `text`.
fn short(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

#[cfg(test)]
mod tests {
    use super::super::wire::{EndedBy, Transfer};
    use super::*;

    #[test]
    fn the_phase_limit_is_the_lower_of_the_request_and_the_machine() {
        assert_eq!(phase_limit(None, 250), 250);
        assert_eq!(phase_limit(Some(100), 250), 100, "a request may lower it");
        assert_eq!(
            phase_limit(Some(900), 250),
            250,
            "a request never raises it"
        );
    }

    #[test]
    fn the_standard_timing_is_the_specification() {
        let timing = Timing::STANDARD;
        assert_eq!(timing.phase, Duration::from_secs(10));
        assert_eq!(timing.budget, Duration::from_secs(60));
        assert_eq!(timing.warmup, Duration::from_secs(2));
        assert_eq!(timing.stable_from, Duration::from_secs(7));
        assert_eq!(timing.ping_discard + timing.ping_count, 14);
        assert_eq!(timing.probe, Duration::from_millis(1500));
        assert_eq!(MAX_SERVERS, 3);
    }

    #[test]
    fn a_report_keeps_at_most_260_samples_of_both_phases() {
        let phase = |count: usize| PhaseResult {
            transfer: Transfer {
                mbps: 1.0,
                bytes: 1,
                duration_ms: 1,
                streams: 4,
                ended_by: EndedBy::Time,
                low_confidence: None,
            },
            samples: (0..count)
                .map(|at| Sample {
                    phase: TransferPhase::Download,
                    at_ms: at as u64,
                    mbps: 1.0,
                    warmup: false,
                })
                .collect(),
            loaded_ping_ms: None,
        };
        let partial = Partial {
            provider: Some(Provider::Apple),
            host: String::from("speed.example.test"),
            server_name: None,
            ping: None,
            download: Some(phase(200)),
            upload: Some(phase(200)),
        };
        let mut report = NetworkReport {
            provider: None,
            server_name: None,
            skipped: Vec::new(),
            host: String::new(),
            ping: None,
            download: None,
            upload: None,
            samples: Vec::new(),
            background_load_warning: false,
            peak_rss_bytes: None,
            error: None,
        };
        partial.apply(&mut report);
        assert_eq!(report.samples.len(), MAX_SAMPLES);
        assert_eq!(report.host, "speed.example.test");
        assert!(report.download.is_some() && report.upload.is_some());
    }
}
