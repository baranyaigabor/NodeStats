//! Cancellation and the time budget of a run.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

/// A request to stop a run, shared between the caller and the run.
#[derive(Clone, Debug, Default)]
pub(crate) struct Cancel(Arc<AtomicBool>);

impl Cancel {
    /// Asks the run to stop at its next check.
    pub(crate) fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    /// Whether a stop was requested.
    pub(crate) fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// Whether the control channel to the server is connected.
///
/// The channel manager sets it, a run that was started over the channel watches it and stops when
/// the channel is lost. A clone shares the state.
#[derive(Clone, Debug, Default)]
pub(crate) struct ChannelLink(Arc<AtomicBool>);

impl ChannelLink {
    /// Records that the channel is connected or lost.
    pub(crate) fn set_up(&self, up: bool) {
        self.0.store(up, Ordering::SeqCst);
    }

    /// Whether the channel is connected.
    pub(crate) fn is_up(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// Why a run stopped before it finished.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Stop {
    Cancelled,
    TimeBudget,
}

impl Stop {
    /// The reason recorded in the report.
    pub(crate) const fn reason(self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled by request",
            Self::TimeBudget => "time budget exhausted",
        }
    }
}

/// The checks every long loop of a test makes between its units of work.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Control<'a> {
    cancel: &'a Cancel,
    deadline: Instant,
}

impl<'a> Control<'a> {
    /// Controls a run that may last `budget` from now.
    pub(crate) fn new(cancel: &'a Cancel, budget: Duration) -> Self {
        Self {
            cancel,
            deadline: Instant::now() + budget,
        }
    }

    /// Returns the reason to stop, or `Ok` while the run may continue.
    pub(crate) fn check(&self) -> Result<(), Stop> {
        if self.cancel.is_cancelled() {
            Err(Stop::Cancelled)
        } else if Instant::now() >= self.deadline {
            Err(Stop::TimeBudget)
        } else {
            Ok(())
        }
    }
}
