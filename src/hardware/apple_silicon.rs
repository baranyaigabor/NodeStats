//! The `appleSilicon` section: chip identity, chip power per domain and memory pressure.
//!
//! Chip power comes from the IOReport energy counters, which are loaded at run time and need no
//! administrator rights. Recent macOS releases withhold the CPU and DRAM counters from every
//! process, so the CPU and Neural Engine power and the thermal pressure come from the NodeStats
//! system helper where it is installed (`system_helper.rs`), a withheld CPU says `denied` and
//! points at the helper, and DRAM says `unsupported`; none of them reports 0 W. Memory pressure comes from separate kernel values
//! and is available on every Mac. The wire shape is documented in
//! `docs/spec/sections/hardware.md`.

mod activity;
mod chip;
mod clocks;
mod energy;
mod pressure;
pub(crate) mod system_helper;

#[cfg(target_os = "macos")]
mod ioreport;
#[cfg(target_os = "macos")]
mod native;
#[cfg(target_os = "macos")]
mod states;
#[cfg(target_os = "macos")]
mod sysctl;

use crate::metrics::Metric;
use crate::{
    hardware::SourceState,
    scheduler::{Context, Tier},
    sections::{Delivery, SectionProvider},
};
use activity::{GpuActivity, NeuralEngine, StateChannel, Subset};
use chip::Chip;
use energy::{ChipEnergy, Window};
use pressure::{MemoryPressure, RawPressure};
use serde::Serialize;
use serde_json::Value;
#[cfg(target_os = "macos")]
use std::time::Duration;
use std::{collections::BTreeMap, sync::Mutex, time::Instant};
use system_helper::{Helper, ThermalPressure};

/// The name of the section in a sample.
pub(crate) const SECTION: &str = "appleSilicon";

const ENERGY_SOURCE: &str = "ioreport";
const ACTIVITY_SOURCE: &str = "ioreportStates";
const HELPER_SOURCE: &str = "powermetrics";
const PRESSURE_SOURCE: &str = "memoryPressure";
const NOT_APPLE_SILICON: &str = "this Mac does not have an Apple Silicon chip";
const NO_ACTIVITY: &str = "no residency in the GPU, Neural Engine or throttle state channels";

/// Facts of the chip that do not change while the agent runs, read once.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct HardwareFacts {
    /// Graphics core count of the accelerator.
    pub(crate) gpu_cores: Option<u32>,
    /// Neural Engine core count of its driver.
    pub(crate) ane_cores: Option<u32>,
    /// Every plausible voltage table of the power manager, in MHz.
    pub(crate) registry_tables: Vec<Vec<u32>>,
}

/// Where the section gets its raw values.
pub(crate) trait Sources: Send + 'static {
    /// The energy used since the previous call, or why none could be read.
    fn energy(&mut self) -> Result<Window, SourceState>;

    /// The memory pressure values of the kernel.
    fn pressure(&mut self) -> RawPressure;

    /// The current output of the NodeStats system helper.
    fn system_helper(&mut self) -> Helper;

    /// The state channels of one subset, with the residency of each state since the previous call.
    fn states(&mut self, subset: Subset) -> Result<Vec<StateChannel>, SourceState>;

    /// The facts of the chip that do not change while the agent runs.
    fn hardware(&mut self) -> HardwareFacts;
}

/// The payload of the `appleSilicon` section.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApplePayload {
    chip: Chip,
    #[serde(skip_serializing_if = "Option::is_none")]
    energy: Option<ChipEnergy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gpu: Option<GpuActivity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    neural_engine: Option<NeuralEngine>,
    memory_pressure: MemoryPressure,
    #[serde(skip_serializing_if = "Option::is_none")]
    thermal_pressure: Option<ThermalPressure>,
    sources: BTreeMap<&'static str, SourceState>,
}

/// The provider of the `appleSilicon` section.
pub(crate) struct AppleSiliconSection<S: Sources> {
    chip: Chip,
    sources: S,
    /// Collections taken so far, which decide when the Neural Engine channels are read.
    collections: u64,
    /// The last Neural Engine channels read, and whether that read succeeded.
    neural: Option<Result<Vec<StateChannel>, SourceState>>,
}

/// The Neural Engine channels are read on every this many collections. Their window is the interval
/// between two reads, and the last reading holds in between.
const NEURAL_EVERY: u64 = 5;

#[cfg(target_os = "macos")]
impl AppleSiliconSection<native::NativeSources> {
    /// A provider that reads this Mac.
    pub(crate) fn new() -> Self {
        Self::with_sources(native::identify_chip(), native::NativeSources::default())
    }
}

impl<S: Sources> AppleSiliconSection<S> {
    fn with_sources(chip: Chip, sources: S) -> Self {
        Self {
            chip,
            sources,
            collections: 0,
            neural: None,
        }
    }

    fn payload(&mut self) -> ApplePayload {
        let (energy, energy_state, helper) = self.energy();
        let (gpu, neural_engine, activity_state) = self.activity(helper.as_ref());
        let (memory_pressure, pressure_state) = pressure::interpret(&self.sources.pressure());
        let (helper_state, thermal_pressure) = match &helper {
            Some(helper) => (helper.state(), helper.thermal_pressure()),
            None => (SourceState::unsupported(NOT_APPLE_SILICON), None),
        };
        ApplePayload {
            chip: self.chip.clone(),
            energy,
            gpu,
            neural_engine,
            memory_pressure,
            thermal_pressure,
            sources: BTreeMap::from([
                (ENERGY_SOURCE, energy_state),
                (ACTIVITY_SOURCE, activity_state),
                (HELPER_SOURCE, helper_state),
                (PRESSURE_SOURCE, pressure_state),
            ]),
        }
    }

    /// The graphics clock states and the Neural Engine. The clocks come from the system helper while
    /// it reports, otherwise from the power manager's table when that table fits the state count.
    /// Each reading is absent unless its channel had residency, and a failure here never touches the
    /// energy reading.
    fn activity(
        &mut self,
        helper: Option<&Helper>,
    ) -> (Option<GpuActivity>, Option<NeuralEngine>, SourceState) {
        if !self.chip.apple_silicon {
            return (None, None, SourceState::unsupported(NOT_APPLE_SILICON));
        }
        let facts = self.sources.hardware();
        let graphics = match self.sources.states(Subset::Graphics) {
            Ok(states) => states,
            Err(state) => return (None, None, state),
        };
        if self.collections.is_multiple_of(NEURAL_EVERY) {
            self.neural = Some(self.sources.states(Subset::Neural));
        }
        self.collections = self.collections.wrapping_add(1);
        let neural_channels: &[StateChannel] = match &self.neural {
            Some(Ok(states)) => states,
            _ => &[],
        };
        let clocks = match helper {
            Some(Helper::Fresh(sample)) if !sample.gpu_clocks.is_empty() => {
                sample.gpu_clocks.clone()
            }
            _ => activity::performance_state_count(&graphics)
                .map(|count| clocks::registry_clocks(&facts.registry_tables, count))
                .unwrap_or_default(),
        };
        let gpu = activity::gpu_activity(&graphics, &clocks, facts.gpu_cores);
        let neural = activity::neural_engine(neural_channels, facts.ane_cores);
        let state = if gpu.is_some() || neural.is_some() {
            SourceState::ok()
        } else {
            SourceState::unknown(NO_ACTIVITY)
        };
        (gpu, neural, state)
    }

    /// The chip power, the state of the energy reading as a whole and the helper output, which is
    /// not read on a Mac without Apple Silicon.
    fn energy(&mut self) -> (Option<ChipEnergy>, SourceState, Option<Helper>) {
        if !self.chip.apple_silicon {
            return (None, SourceState::unsupported(NOT_APPLE_SILICON), None);
        }
        let helper = self.sources.system_helper();
        let (ioreport, failure) = match self.sources.energy() {
            Ok(window) => (Some(energy::summarize(&window)), None),
            Err(state) => (None, Some(state)),
        };
        let energy = system_helper::merge(ioreport, &helper);
        let state = match (&energy, failure) {
            (_, Some(failure)) => failure,
            (Some(energy), None) => energy.state(),
            (None, None) => SourceState::unknown("no energy reading"),
        };
        (energy, state, Some(helper))
    }
}

impl<S: Sources> SectionProvider for AppleSiliconSection<S> {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Fast
    }

    fn delivery(&self) -> Delivery {
        Delivery::Always
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        let payload = self.payload();
        publish_graphics(payload.gpu.as_ref(), payload.neural_engine.as_ref());
        serde_json::to_value(payload).ok()
    }
}

/// The metric rows of the latest reading of this section and when it was taken. The rows come from
/// the same reading as the section, so no second sampling is made for them.
static GRAPHICS_ROWS: Mutex<Option<(Instant, Vec<Metric>)>> = Mutex::new(None);
/// How old the rows may be and still reach the metric history. The section reads every second or two.
#[cfg(target_os = "macos")]
const GRAPHICS_FRESH_FOR: Duration = Duration::from_secs(5);
/// The adapter index of the graphics metrics. The section reads the one accelerator of the Mac, which is
/// the first in the registry, the same index as the adapter `macos:0` of `gpuDetails`.
const GRAPHICS_ADAPTER: u32 = 0;

fn publish_graphics(gpu: Option<&GpuActivity>, neural: Option<&NeuralEngine>) {
    if let Ok(mut latest) = GRAPHICS_ROWS.lock() {
        *latest = Some((Instant::now(), graphics_rows(gpu, neural)));
    }
}

/// The graphics and Neural Engine metrics of the latest reading, while that reading is fresh. A value
/// that the reading lacks is not a row, so nothing reads as zero.
#[cfg(target_os = "macos")]
pub(crate) fn graphics_metrics() -> Vec<Metric> {
    GRAPHICS_ROWS
        .lock()
        .ok()
        .and_then(|latest| {
            latest
                .as_ref()
                .filter(|(at, _)| at.elapsed() <= GRAPHICS_FRESH_FOR)
                .map(|(_, rows)| rows.clone())
        })
        .unwrap_or_default()
}

/// The rows of one reading: the GPU throttling, its average clock while busy, and the Neural Engine data
/// activity. Each row is present only when its value is.
fn graphics_rows(gpu: Option<&GpuActivity>, neural: Option<&NeuralEngine>) -> Vec<Metric> {
    let mut rows = Vec::new();
    if let Some(value) = gpu.and_then(|gpu| gpu.throttled_percent) {
        rows.push(Metric::new(
            format!("gpu.{GRAPHICS_ADAPTER}.throttled"),
            "GPU held back",
            "gpu",
            "%",
            value,
            "host GPU",
        ));
    }
    if let Some(value) = gpu.and_then(|gpu| gpu.average_mhz) {
        rows.push(Metric::new(
            format!("gpu.{GRAPHICS_ADAPTER}.clock"),
            "GPU clock",
            "gpu",
            "MHz",
            f64::from(value),
            "host GPU",
        ));
    }
    if let Some(value) = neural.and_then(|neural| neural.data_active_percent) {
        rows.push(Metric::new(
            "ane.data_active",
            "Neural Engine data activity",
            "gpu",
            "%",
            value,
            "host Neural Engine",
        ));
    }
    rows
}

#[cfg(test)]
mod tests;
