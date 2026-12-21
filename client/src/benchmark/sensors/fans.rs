//! The hook that supplies fan speeds to a load run.
//!
//! The run records the fastest fan once per second next to the temperatures, so the report can
//! say how the cooling responded. Reading fans is the job of the hardware health work package:
//! it supplies a [`FanSource`] that reads the SMC keys, `hwmon` files or WMI, and installs it with
//! [`super::SystemSensorSource::with_fans`]. Until then [`NoFans`] reports no fan and every fan
//! field of the report stays empty.

/// Reads the current speed of every fan of the machine.
pub(crate) trait FanSource: Send {
    /// The speed of each readable fan in revolutions per minute. Empty when there is none.
    fn read(&mut self) -> Vec<u32>;
}

/// A machine whose fans cannot be read.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct NoFans;

impl FanSource for NoFans {
    fn read(&mut self) -> Vec<u32> {
        Vec::new()
    }
}

/// Opens a [`FanSource`] for one run.
pub(crate) type FanFactory = fn() -> Box<dyn FanSource>;

/// The default factory: no readable fans.
pub(crate) fn no_fans() -> Box<dyn FanSource> {
    Box::new(NoFans)
}
