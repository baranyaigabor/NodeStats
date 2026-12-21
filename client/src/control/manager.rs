//! The connection manager: keeps one control session alive for as long as the agent runs.
//!
//! The manager connects, runs a session, and reconnects with exponential backoff and jitter. The
//! server's reconnect guidance and its close codes steer the pause: a revoked credential or an
//! unsupported protocol waits long, a replaced connection waits the maximum, and a connection that
//! stayed up for a while starts over at the short delay. While the channel is down the HTTP ingest
//! path keeps delivering commands, so a lost connection never makes the agent unreachable.

use super::{
    backoff::{Backoff, Guidance, Jitter},
    session::{self, EndReason, Ended, Environment},
    transport::{ConnectError, Socket, Target, Transport},
    wire::close_code,
};
use std::time::{Duration, Instant};

const RATE_LIMITED: u16 = 429;
const NOT_FOUND: u16 = 404;
const UPGRADE_REQUIRED: u16 = 426;
const UNAUTHORIZED: u16 = 401;
const FORBIDDEN: u16 = 403;

/// Whether the manager last told the operator that the channel is up or down.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Reported {
    Nothing,
    Up,
    Down,
    Off,
}

/// Keeps the control channel connected.
pub(crate) struct Manager {
    target: Target,
    transport: Transport,
    environment: Environment,
    backoff: Backoff,
    guidance: Guidance,
    jitter: Box<dyn Jitter>,
    reported: Reported,
}

impl Manager {
    /// A manager for `target` that runs sessions in `environment`.
    pub(crate) fn new(target: Target, environment: Environment, jitter: Box<dyn Jitter>) -> Self {
        let guidance = Guidance::default();
        Self {
            transport: Transport::new(environment.tuning),
            target,
            environment,
            backoff: Backoff::new(guidance),
            guidance,
            jitter,
            reported: Reported::Nothing,
        }
    }

    /// Runs until the stop signal is set.
    pub(crate) fn run(mut self) {
        let stop = self.environment.stop.clone();
        while !stop.is_set() {
            let pause = if (self.environment.enabled)() {
                self.attempt()
            } else {
                self.report(
                    Reported::Off,
                    "Control channel switched off. Commands arrive over HTTP.",
                );
                self.environment.tuning.disabled_check
            };
            if stop.wait(pause) {
                break;
            }
        }
    }

    fn attempt(&mut self) -> Duration {
        match self.transport.connect(&self.target) {
            Ok(socket) => self.serve(socket),
            Err(error) => self.refused(&error),
        }
    }

    fn serve(&mut self, socket: Socket) -> Duration {
        let message = format!(
            "Control channel connected to {}.",
            self.target.display_url()
        );
        let reported = &mut self.reported;
        let link = self.environment.link.clone();
        let ended = session::run(socket, &self.environment, &mut || {
            link.set_up(true);
            announce(reported, Reported::Up, &message);
        });
        self.environment.link.set_up(false);
        self.settle(ended)
    }

    fn settle(&mut self, ended: Ended) -> Duration {
        let now = Instant::now();
        if ended.welcomed {
            self.backoff
                .connected(now.checked_sub(ended.lasted).unwrap_or(now));
        }
        self.backoff
            .disconnected(now, self.environment.tuning.stable_after);
        if let Some(guidance) = ended.guidance {
            self.guidance = guidance;
            self.backoff.set_guidance(guidance);
        }
        let tuning = self.environment.tuning;
        let (pause, notice) = match &ended.reason {
            EndReason::Stopped | EndReason::Disabled => return Duration::ZERO,
            EndReason::ClosedByServer(Some(close_code::CREDENTIAL_REVOKED)) => (
                tuning.unauthorized_retry,
                "The server rejected the node credential for the control channel",
            ),
            EndReason::ClosedByServer(Some(close_code::UNSUPPORTED_VERSION)) => (
                tuning.unsupported_retry,
                "The server does not speak this control protocol version",
            ),
            EndReason::ClosedByServer(Some(close_code::REPLACED)) => (
                self.guidance.max_delay,
                "Another connection of this node replaced the control channel",
            ),
            EndReason::Unsupported(_) => (
                tuning.unsupported_retry,
                "The server does not speak this control protocol version",
            ),
            EndReason::Violation(_) | EndReason::ClosedByServer(_) | EndReason::Lost(_) => {
                (self.next_delay(), "The control channel was interrupted")
            }
        };
        self.report(
            Reported::Down,
            &format!(
                "{notice} ({}). Commands arrive over HTTP, retrying in {:.1} s.",
                ended.reason,
                pause.as_secs_f64()
            ),
        );
        pause
    }

    fn refused(&mut self, error: &ConnectError) -> Duration {
        let tuning = self.environment.tuning;
        let (pause, notice) = match error {
            ConnectError::Rejected { status, .. }
                if matches!(*status, UNAUTHORIZED | FORBIDDEN) =>
            {
                (
                    tuning.unauthorized_retry,
                    "The server rejected the node credential for the control channel",
                )
            }
            ConnectError::Rejected { status, .. }
                if matches!(*status, NOT_FOUND | UPGRADE_REQUIRED) =>
            {
                (
                    tuning.unsupported_retry,
                    "The server has no control channel",
                )
            }
            ConnectError::Rejected {
                status: RATE_LIMITED,
                retry_after,
            } => (
                retry_after.unwrap_or_default().max(self.next_delay()),
                "The server rate limited the control channel",
            ),
            ConnectError::Rejected { retry_after, .. } => (
                retry_after.unwrap_or_default().max(self.next_delay()),
                "The server refused the control channel",
            ),
            ConnectError::Network(_) => (self.next_delay(), "The control channel is unreachable"),
        };
        self.report(
            Reported::Down,
            &format!(
                "{notice} ({error}). Commands arrive over HTTP, retrying in {:.1} s.",
                pause.as_secs_f64()
            ),
        );
        pause
    }

    fn next_delay(&mut self) -> Duration {
        self.backoff.next_delay(self.jitter.as_mut())
    }

    fn report(&mut self, state: Reported, message: &str) {
        announce(&mut self.reported, state, message);
    }
}

fn announce(reported: &mut Reported, state: Reported, message: &str) {
    if *reported != state {
        eprintln!("{message}");
        *reported = state;
    }
}
