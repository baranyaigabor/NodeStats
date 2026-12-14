//! The sources of the `appleSilicon` section on a real Mac.

use super::{
    Sources, chip::Chip, energy::Window, ioreport::IoReport, pressure::RawPressure, sysctl,
};
use crate::hardware::SourceState;

const ARM64_FLAG: i32 = 1;

/// Identifies the chip of this Mac.
pub(crate) fn identify_chip() -> Chip {
    let arm64 = sysctl::integer(c"hw.optional.arm64").is_ok_and(|flag| flag == ARM64_FLAG);
    let brand = sysctl::text(c"machdep.cpu.brand_string").ok();
    Chip::identify(brand.as_deref(), arm64)
}

/// IOReport and `sysctl` of this Mac. IOReport is opened on first use and a failure to open it is
/// remembered, so a machine without it is not probed again every second.
#[derive(Default)]
pub(crate) struct NativeSources {
    report: Option<Result<IoReport, SourceState>>,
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

    fn pressure(&mut self) -> RawPressure {
        RawPressure {
            level: sysctl::integer(c"kern.memorystatus_vm_pressure_level"),
            free_percent: sysctl::integer(c"kern.memorystatus_level"),
            swap: sysctl::swap_usage(),
        }
    }
}
