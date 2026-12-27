//! Runs the selected tests of one benchmark under the limits, the lock and the cancel request.

use super::{
    NetworkConfig,
    control::{Cancel, ChannelLink, Control},
    cpu, disk,
    disk::Environment,
    health,
    live::LiveFile,
    memory,
    model::{
        CaseKind, CaseResult, CaseStatus, Host, Limits, REPORT_VERSION, Report, RunMode, RunStatus,
        Settings, SettingsError, VolumeReport,
    },
    network,
    run_live::{self, Header, Meter, PhaseState},
    safety::StopReason,
    scratch::{Scratch, SpaceProbe},
    sensors::{SensorSource, Sensors, SystemSensorSource},
    stability, storage,
    storage::system::{DriveSource, SystemDrives},
    store::{InvalidRunId, Store, validate_run_id},
    stress,
    volume::{self, Refusal as VolumeRefusal},
};
use std::{fmt, io, thread};
use sysinfo::System;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

static SYSTEM_SENSORS: SystemSensorSource = SystemSensorSource::new();
static SYSTEM_DRIVES: SystemDrives = SystemDrives;
const NOT_STARTED: &str = "not started because the run was stopped";

/// Why a run did not happen. A run that started always yields a report, even a failed one.
#[derive(Debug)]
pub(crate) enum RunError {
    InvalidRunId(InvalidRunId),
    Settings(SettingsError),
    /// Another run holds the lock. Only one run exists at a time.
    Busy,
    /// The network speed test is not configured as the machine needs, for example an invalid setting in config.toml.
    Network(String),
    /// The previous load run ended too recently. A load run needs the machine to cool down.
    Resting {
        remaining_seconds: u64,
    },
    /// The machine is in a state a load run must not start in.
    Refused(StopReason),
    /// The chosen volume may not be tested. Nothing is measured or stored.
    Volume(VolumeRefusal),
    Storage(io::Error),
}

impl fmt::Display for RunError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidRunId(error) => error.fmt(formatter),
            Self::Settings(error) => error.fmt(formatter),
            Self::Volume(refusal) => write!(formatter, "the volume cannot be tested: {refusal}"),
            Self::Busy => formatter.write_str("another benchmark run is in progress"),
            Self::Network(reason) => {
                write!(formatter, "the network speed test cannot run: {reason}")
            }
            Self::Resting { remaining_seconds } => write!(
                formatter,
                "the previous load run ended too recently, wait {remaining_seconds} more seconds"
            ),
            Self::Refused(reason) => {
                write!(formatter, "a load run cannot start: {}", reason.message())
            }
            Self::Storage(error) => write!(formatter, "the benchmark storage failed: {error}"),
        }
    }
}

impl From<io::Error> for RunError {
    fn from(error: io::Error) -> Self {
        Self::Storage(error)
    }
}

/// The result of a dispatch.
#[derive(Debug)]
pub(crate) struct Run {
    pub report: Report,
    /// True when the run id had a stored result, so nothing ran again.
    pub replayed: bool,
}

/// The limits of this machine: its cores and a share of its free memory.
pub(crate) fn host_limits() -> Limits {
    let mut system = System::new();
    system.refresh_memory();
    let headroom = memory_headroom(system.available_memory(), system.free_memory());
    Limits::for_host(logical_cores(), headroom)
}

/// The memory a run may plan with. Some platforms report no available memory, and then the
/// smaller free memory is the conservative figure.
pub(super) fn memory_headroom(available: u64, free: u64) -> u64 {
    if available == 0 { free } else { available }
}

fn logical_cores() -> u32 {
    thread::available_parallelism()
        .map_or(1, |cores| u32::try_from(cores.get()).unwrap_or(u32::MAX))
}

/// Runs benchmarks one at a time, each under a resource budget.
pub(crate) struct Runner<'a> {
    store: &'a Store,
    space: &'a dyn SpaceProbe,
    limits: Limits,
    sensors: &'a dyn SensorSource,
    drives: &'a dyn DriveSource,
    channel: Option<ChannelLink>,
    /// The settings of the network speed test. Read from config.toml and the environment when `None`.
    network: Option<NetworkConfig>,
}

impl<'a> Runner<'a> {
    pub(crate) fn new(store: &'a Store, space: &'a dyn SpaceProbe, limits: Limits) -> Self {
        Self {
            store,
            space,
            limits,
            sensors: &SYSTEM_SENSORS,
            drives: &SYSTEM_DRIVES,
            channel: None,
            network: None,
        }
    }

    /// The same runner reading the machine through `sensors`.
    #[cfg(test)]
    pub(crate) fn with_sensors(mut self, sensors: &'a dyn SensorSource) -> Self {
        self.sensors = sensors;
        self
    }

    /// The same runner stopping a load run when the control channel behind `channel` is lost.
    pub(crate) fn with_channel(mut self, channel: ChannelLink) -> Self {
        self.channel = Some(channel);
        self
    }

    /// Runs the benchmark `run_id`, or returns its stored result when the id was run before.
    ///
    /// Dispatching an id twice never measures twice, whatever settings the second dispatch carries.
    /// The disk test file is removed when the run ends, however it ends. Leftovers of a run that
    /// was killed are removed before the next run starts.
    pub(crate) fn run(
        &self,
        run_id: &str,
        settings: Settings,
        cancel: &Cancel,
    ) -> Result<Run, RunError> {
        validate_run_id(run_id).map_err(RunError::InvalidRunId)?;
        settings
            .validate(&self.limits)
            .map_err(RunError::Settings)?;
        if let Some(report) = self.store.load(run_id) {
            return Ok(replay(report));
        }
        let lock = self.store.lock()?.ok_or(RunError::Busy)?;
        if let Some(report) = self.store.load(run_id) {
            return Ok(replay(report));
        }
        self.check_rest(&settings)?;
        self.store.sweep(&lock);
        if settings.mode == RunMode::Network {
            let report = self.execute_network(run_id, settings, cancel)?;
            self.store.save(&report)?;
            return Ok(Run {
                report,
                replayed: false,
            });
        }
        let target = self.volume_target(&settings)?;
        let live = self.store.live_file();
        let report = self.execute(run_id, settings, cancel, &live, target.as_ref())?;
        self.store.save(&report)?;
        Ok(Run {
            report,
            replayed: false,
        })
    }

    /// The volume a run writes to, resolved now against the volumes the machine has. `None` for every other run.
    fn volume_target(&self, settings: &Settings) -> Result<Option<volume::Target>, RunError> {
        let Some(key) = &settings.volume else {
            return Ok(None);
        };
        // A sustained test plans its size from the free space itself and needs only one block beside the reserve.
        let file = match settings.preset {
            Some(storage::wire::Preset::Sustained) => settings.block_bytes,
            _ => settings.disk_bytes,
        };
        let needed = file.saturating_add(self.limits.reserved_free_bytes);
        let target = volume::resolve(key, &volume::mounted(), needed).map_err(RunError::Volume)?;
        // The run lock is held, so whatever an earlier run left on this volume belongs to no live run.
        volume::sweep_volume(&target.mount_point);
        Ok(Some(target))
    }

    /// Creates the scratch directory of a volume run on its volume. Remembers the volume first, so a run that dies
    /// before it cleans up is swept by the next run.
    fn volume_scratch(&self, target: &volume::Target, run_id: &str) -> Result<Scratch, RunError> {
        self.store.volume_pending().remember(&target.mount_point)?;
        Scratch::on_volume(&target.mount_point, run_id).map_err(
            |error| match volume::write_refusal(target, &error) {
                Some(refusal) => RunError::Volume(refusal),
                None => RunError::Storage(error),
            },
        )
    }

    /// Refuses a load run that starts within the rest time after the previous load run. The standard and the
    /// network runs need no rest, and a network run does not count as a load run for the one after it.
    fn check_rest(&self, settings: &Settings) -> Result<(), RunError> {
        if !settings.mode.is_load() {
            return Ok(());
        }
        let rest = self.limits.min_rest.as_secs();
        let now = OffsetDateTime::now_utc();
        let remaining = self
            .store
            .reports()
            .iter()
            .filter(|report| report.settings.mode.is_load())
            .filter_map(|report| OffsetDateTime::parse(&report.finished_at, &Rfc3339).ok())
            .map(|finished| {
                let elapsed = (now - finished).whole_seconds().max(0);
                rest.saturating_sub(u64::try_from(elapsed).unwrap_or(0))
            })
            .max()
            .unwrap_or(0);
        if remaining > 0 {
            return Err(RunError::Resting {
                remaining_seconds: remaining,
            });
        }
        Ok(())
    }

    /// Measures the network speed test. It keeps no scratch files, only the live record of the run.
    fn execute_network(
        &self,
        run_id: &str,
        settings: Settings,
        cancel: &Cancel,
    ) -> Result<Report, RunError> {
        let started_at = now();
        let loaded;
        let config = match &self.network {
            Some(config) => config,
            None => {
                loaded = NetworkConfig::load(self.store.state_dir()).map_err(RunError::Network)?;
                &loaded
            }
        };
        let live = self.store.network_live_file();
        let outcome = network::engine::run(network::Inputs {
            run_id,
            started_at: started_at.clone(),
            requested_bytes: settings.max_phase_bytes,
            config,
            timing: network::Timing::STANDARD,
            cancel,
            channel: self.channel.as_ref(),
            live: &live,
        });
        drop(live);
        let report = Report {
            version: REPORT_VERSION,
            run_id: run_id.to_owned(),
            test_version: settings.test_version().to_owned(),
            status: outcome.status,
            started_at,
            finished_at: now(),
            host: host(),
            settings,
            volume: None,
            cases: Vec::new(),
            stress: None,
            stability: None,
            network: Some(outcome.report),
            storage: None,
        };
        health::publish(&report);
        Ok(report)
    }

    fn execute(
        &self,
        run_id: &str,
        settings: Settings,
        cancel: &Cancel,
        live: &LiveFile,
        target: Option<&volume::Target>,
    ) -> Result<Report, RunError> {
        let started_at = now();
        let scratch = match target {
            Some(target) => self.volume_scratch(target, run_id)?,
            None => Scratch::create(&self.store.scratch_root(), run_id)?,
        };
        let environment = Environment {
            scratch: &scratch,
            space: self.space,
            limits: &self.limits,
            volume: target.map(|target| target.mount_point.as_path()),
        };
        let expected = run_live::expected_ms(&settings, &self.store.reports());
        let meter = Meter::new(run_live::plan_of(&settings), expected);
        let control = Control::new(cancel, self.limits.budget_for(&settings)).with_meter(&meter);
        let mut sensors = self.sensors.open();
        let publisher = stress::live::Publisher::new(live, run_id, &started_at, &settings);
        let header = Header {
            run_id: run_id.to_owned(),
            mode: settings.mode,
            test_version: settings.test_version().to_owned(),
            started_at: started_at.clone(),
        };
        let record = self.store.run_live_file();
        let outcome = run_live::publishing(&meter, &record, &header, || {
            self.measure(
                &settings,
                &environment,
                &control,
                sensors.as_mut(),
                &publisher,
            )
        });
        drop(record);
        drop(scratch);
        if let Some(target) = target {
            self.store
                .volume_pending()
                .forget(&target.mount_point, run_id);
        }
        let outcome = outcome?;
        let report = Report {
            version: REPORT_VERSION,
            run_id: run_id.to_owned(),
            test_version: settings.test_version().to_owned(),
            status: outcome.status,
            started_at,
            finished_at: now(),
            host: host(),
            settings,
            volume: target.map(|target| VolumeReport {
                key: target.key.clone(),
                label: target.label.clone(),
            }),
            cases: outcome.cases,
            stress: outcome.stress,
            stability: outcome.stability,
            network: None,
            storage: outcome.storage,
        };
        health::publish(&report);
        Ok(report)
    }

    fn measure(
        &self,
        settings: &Settings,
        environment: &Environment<'_>,
        control: &Control<'_>,
        sensors: &mut dyn Sensors,
        publisher: &stress::live::Publisher<'_>,
    ) -> Result<Measured, RunError> {
        let channel = self.channel.as_ref();
        match settings.mode {
            RunMode::Standard if settings.volume.is_some() => {
                let preset = settings.preset.unwrap_or_default();
                let mut probe = self.drives.open();
                let outcome = storage::run(
                    settings,
                    environment,
                    control,
                    probe.as_mut(),
                    storage::Timing::of(preset),
                );
                let cases = vec![outcome.case];
                Ok(Measured {
                    status: run_status(&cases),
                    cases,
                    stress: None,
                    stability: None,
                    storage: Some(outcome.report),
                })
            }
            RunMode::Standard => {
                let cases = run_cases(settings, environment, control);
                Ok(Measured {
                    status: run_status(&cases),
                    cases,
                    stress: None,
                    stability: None,
                    storage: None,
                })
            }
            RunMode::Stress => {
                let mut setup = stress::Setup {
                    settings,
                    environment,
                    control,
                    sensors,
                    channel,
                    live: Some(publisher),
                };
                if let Some(reason) = stress::refusal(&mut setup) {
                    return Err(RunError::Refused(reason));
                }
                let outcome = stress::run(setup);
                Ok(Measured {
                    status: outcome.status,
                    cases: outcome.cases,
                    stress: Some(outcome.report),
                    stability: None,
                    storage: None,
                })
            }
            RunMode::Stability => {
                let mut setup = stability::Setup {
                    settings,
                    environment,
                    control,
                    sensors,
                    channel,
                };
                if let Some(reason) = stability::refusal(&mut setup) {
                    return Err(RunError::Refused(reason));
                }
                let outcome = stability::run(setup);
                Ok(Measured {
                    status: outcome.status,
                    cases: outcome.cases,
                    stress: None,
                    stability: Some(outcome.report),
                    storage: None,
                })
            }
            // A network run never reaches this point: `run` measures it on its own path.
            RunMode::Network => Err(RunError::Settings(SettingsError::NetworkMode)),
        }
    }
}

struct Measured {
    status: RunStatus,
    cases: Vec<CaseResult>,
    stress: Option<stress::StressReport>,
    stability: Option<stability::StabilityReport>,
    storage: Option<storage::wire::StorageReport>,
}

fn replay(report: Report) -> Run {
    Run {
        report,
        replayed: true,
    }
}

fn run_cases(settings: &Settings, environment: &Environment, control: &Control) -> Vec<CaseResult> {
    let mut results = Vec::with_capacity(settings.cases.len());
    let mut stopped = false;
    for &case in &settings.cases {
        if stopped {
            results.push(CaseResult::without_metrics(
                case,
                CaseStatus::Skipped,
                NOT_STARTED,
            ));
            continue;
        }
        let result = match case {
            CaseKind::Cpu => cpu::run(settings, control),
            CaseKind::Memory => memory::run(settings, control),
            CaseKind::Disk => disk::run(settings, environment, control),
        };
        stopped = result.status == CaseStatus::Cancelled;
        // A test that ended early leaves phases open.
        control.close(
            case,
            if result.status == CaseStatus::Failed {
                PhaseState::Failed
            } else {
                PhaseState::Skipped
            },
        );
        results.push(result);
    }
    results
}

pub(super) fn run_status(cases: &[CaseResult]) -> RunStatus {
    let has = |status| cases.iter().any(|case| case.status == status);
    if has(CaseStatus::Cancelled) {
        RunStatus::Cancelled
    } else if has(CaseStatus::Failed) {
        RunStatus::Failed
    } else {
        RunStatus::Completed
    }
}

fn host() -> Host {
    Host {
        os: std::env::consts::OS.to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        logical_cores: logical_cores(),
    }
}

/// The current time in UTC, to the second, so timestamps order as text.
pub(super) fn now() -> String {
    let time = OffsetDateTime::now_utc();
    time.replace_nanosecond(0)
        .unwrap_or(time)
        .format(&Rfc3339)
        .unwrap_or_default()
}
