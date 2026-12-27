//! The sources of the `appleSilicon` section on a real Mac.

use super::{
    HardwareFacts, Sources,
    activity::{StateChannel, Subset},
    chip::Chip,
    clocks,
    energy::Window,
    ioreport::IoReport,
    pressure::RawPressure,
    states::StateReport,
    sysctl,
    system_helper::{self, Helper},
};
use crate::{hardware::SourceState, iokit};
use plist::Value;

const ARM64_FLAG: i32 = 1;
const ACCELERATOR_CLASS: &std::ffi::CStr = c"IOAccelerator";
const GPU_CORES_KEY: &str = "gpu-core-count";
const NEURAL_ENGINE_CLASS: &std::ffi::CStr = c"H11ANEIn";
const NEURAL_ENGINE_PROPERTIES: &std::ffi::CStr = c"DeviceProperties";
const NEURAL_ENGINE_CORES_KEY: &str = "ANEDevicePropertyNumANECores";

/// Identifies the chip of this Mac.
pub(crate) fn identify_chip() -> Chip {
    let arm64 = sysctl::integer(c"hw.optional.arm64").is_ok_and(|flag| flag == ARM64_FLAG);
    let brand = sysctl::text(c"machdep.cpu.brand_string").ok();
    Chip::identify(brand.as_deref(), arm64)
}

/// IOReport and `sysctl` of this Mac. IOReport is opened on first use and a failure to open it is
/// remembered, so a machine without it is not probed again every second. The state channels and the
/// chip facts have their own openings, so a failure in one never affects another.
#[derive(Default)]
pub(crate) struct NativeSources {
    report: Option<Result<IoReport, SourceState>>,
    graphics: Option<Result<StateReport, SourceState>>,
    neural: Option<Result<StateReport, SourceState>>,
    facts: Option<HardwareFacts>,
}

impl Sources for NativeSources {
    fn energy(&mut self) -> Result<Window, SourceState> {
        let opened = self
            .report
            .get_or_insert_with(|| IoReport::open().map_err(|error| error.into_state()));
        match opened {
            Ok(report) => report.window().map_err(|error| error.into_state()),
            Err(state) => Err(state.clone()),
        }
    }

    fn states(&mut self, subset: Subset) -> Result<Vec<StateChannel>, SourceState> {
        let slot = match subset {
            Subset::Graphics => &mut self.graphics,
            Subset::Neural => &mut self.neural,
        };
        let opened = slot
            .get_or_insert_with(|| StateReport::open(subset).map_err(|error| error.into_state()));
        match opened {
            Ok(report) => report.window().map_err(|error| error.into_state()),
            Err(state) => Err(state.clone()),
        }
    }

    fn hardware(&mut self) -> HardwareFacts {
        self.facts
            .get_or_insert_with(|| {
                let gpu = gpu_cores();
                let ane = neural_engine_cores();
                let tables = clocks::registry_tables();
                HardwareFacts {
                    gpu_cores: gpu,
                    ane_cores: ane,
                    registry_tables: tables,
                }
            })
            .clone()
    }

    fn pressure(&mut self) -> RawPressure {
        RawPressure {
            level: sysctl::integer(c"kern.memorystatus_vm_pressure_level"),
            free_percent: sysctl::integer(c"kern.memorystatus_level"),
            swap: sysctl::swap_usage(),
        }
    }

    fn system_helper(&mut self) -> Helper {
        system_helper::read_current()
    }
}

/// The graphics core count of the accelerator, from its registry entry.
fn gpu_cores() -> Option<u32> {
    let accelerators =
        crate::macos::native_registry(ACCELERATOR_CLASS, &[(GPU_CORES_KEY, c"gpu-core-count")])?;
    accelerators.first()?.get(GPU_CORES_KEY).and_then(count)
}

/// The Neural Engine core count from the properties of its driver.
fn neural_engine_cores() -> Option<u32> {
    let driver = iokit::services(NEURAL_ENGINE_CLASS).into_iter().next()?;
    let properties = driver.property(NEURAL_ENGINE_PROPERTIES)?;
    properties
        .as_dictionary()?
        .get(NEURAL_ENGINE_CORES_KEY)
        .and_then(count)
}

/// A positive count that fits a `u32`.
fn count(value: &Value) -> Option<u32> {
    value
        .as_unsigned_integer()
        .or_else(|| {
            value
                .as_signed_integer()
                .and_then(|value| u64::try_from(value).ok())
        })
        .and_then(|value| u32::try_from(value).ok())
        .filter(|value| *value > 0)
}
