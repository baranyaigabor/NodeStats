//! The `appleSilicon` section: chip identity, chip power per domain and memory pressure.
//!
//! Chip power comes from the IOReport energy counters, which are loaded at run time and need no
//! administrator rights where the system publishes them to a normal account. Where it does not,
//! the affected domains say `denied` instead of reporting 0 W, and the explicit opt-in
//! `powermetrics` sampler of `macos.rs` stays the fallback for chip power. Memory pressure comes
//! from separate kernel values and is available on every Mac. The wire shape is documented in
//! `docs/spec/sections/hardware.md`.

mod chip;
mod energy;
mod pressure;

#[cfg(target_os = "macos")]
mod ioreport;
#[cfg(target_os = "macos")]
mod native;
#[cfg(target_os = "macos")]
mod sysctl;

use crate::{
    hardware::SourceState,
    scheduler::{Context, Tier},
    sections::{Delivery, SectionProvider},
};
use chip::Chip;
use energy::{ChipEnergy, Window};
use pressure::{MemoryPressure, RawPressure};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

/// The name of the section in a sample.
pub(crate) const SECTION: &str = "appleSilicon";

const ENERGY_SOURCE: &str = "ioreport";
const PRESSURE_SOURCE: &str = "memoryPressure";
const NOT_APPLE_SILICON: &str = "this Mac does not have an Apple Silicon chip";

/// Where the section gets its raw values.
pub(crate) trait Sources: Send + 'static {
    /// The energy used since the previous call, or why none could be read.
    fn energy(&mut self) -> Result<Window, SourceState>;

    /// The memory pressure values of the kernel.
    fn pressure(&mut self) -> RawPressure;
}

/// The payload of the `appleSilicon` section.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApplePayload {
    chip: Chip,
    #[serde(skip_serializing_if = "Option::is_none")]
    energy: Option<ChipEnergy>,
    memory_pressure: MemoryPressure,
    sources: BTreeMap<&'static str, SourceState>,
}

/// The provider of the `appleSilicon` section.
pub(crate) struct AppleSiliconSection<S: Sources> {
    chip: Chip,
    sources: S,
}

#[cfg(target_os = "macos")]
impl AppleSiliconSection<native::NativeSources> {
    /// A provider that reads this Mac.
    pub(crate) fn new() -> Self {
        Self::with_sources(native::identify_chip(), native::NativeSources::default())
    }
}

impl<S: Sources> AppleSiliconSection<S> {
    fn with_sources(chip: Chip, sources: S) -> Self {
        Self { chip, sources }
    }

    fn payload(&mut self) -> ApplePayload {
        let (energy, energy_state) = self.energy();
        let (memory_pressure, pressure_state) = pressure::interpret(&self.sources.pressure());
        ApplePayload {
            chip: self.chip.clone(),
            energy,
            memory_pressure,
            sources: BTreeMap::from([
                (ENERGY_SOURCE, energy_state),
                (PRESSURE_SOURCE, pressure_state),
            ]),
        }
    }

    fn energy(&mut self) -> (Option<ChipEnergy>, SourceState) {
        if !self.chip.apple_silicon {
            return (None, SourceState::unsupported(NOT_APPLE_SILICON));
        }
        match self.sources.energy() {
            Ok(window) => {
                let energy = energy::summarize(&window);
                let state = energy.state();
                (Some(energy), state)
            }
            Err(state) => (None, state),
        }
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
        serde_json::to_value(self.payload()).ok()
    }
}

#[cfg(test)]
mod tests;
