//! A deterministic processor, memory and disk benchmark.
//!
//! Every test does a fixed amount of work from fixed seeds, so two runs of the same
//! [`TEST_VERSION`] with the same settings are comparable. A run is bounded in time, threads,
//! memory and disk space, can be cancelled, writes only into a directory the agent owns, and
//! removes that directory when it ends. Leftovers of a killed run are removed before the next
//! run and when the agent starts. A run id is dispatched at most once: running it again returns
//! the stored result.
//!
//! The command line is `nodestats benchmark run --json`. The `benchmark` section delivers the
//! last result, and [`job`] is the authorized entry for a run started over the control channel.

mod compare;
mod control;
mod cpu;
mod direct_io;
mod disk;
mod interrupt;
mod memory;
mod outcome;
mod scratch;
mod store;

pub(crate) mod cli;
pub(crate) mod job;
pub(crate) mod model;
pub(crate) mod runner;
pub(crate) mod section;

pub(crate) use self::{
    control::Cancel,
    scratch::VolumeSpace,
    store::{Store, validate_run_id},
};

#[cfg(test)]
mod tests;
