//! The capability report of the control channel.
//!
//! The report is the same `capabilities` object that rides along with the samples. The channel
//! sends it inside `hello`, whenever the policy or the engine reachability changed, when the server
//! asks for a resync and at least once per [`REPORT_INTERVAL`], so a policy change reaches the
//! server within seconds even while the sample upload is slow or paused.

use crate::{
    capabilities::{Capabilities, REPORT_INTERVAL},
    engines::{self, Engines},
    policy::PolicyHandle,
    scheduler::Handle,
};
use serde_json::Value;
use std::{sync::Arc, time::Instant};
use time::OffsetDateTime;

const VOLATILE_FIELD: &str = "reportedAt";

/// Where the channel reads the current capabilities from.
pub(crate) trait CapabilitySource: Send + Sync + 'static {
    /// The `capabilities` object as of now.
    fn report(&self) -> Value;

    /// The revision of the policy behind the report, sent with every heartbeat.
    fn policy_revision(&self) -> String;
}

/// The capabilities of the running agent: its live policy against the probed engines.
pub(crate) struct LiveCapabilities {
    policy: Arc<PolicyHandle>,
    engines: Handle<Engines>,
}

impl LiveCapabilities {
    /// Reports `policy` against the reachability read from `engines`.
    pub(crate) fn new(policy: Arc<PolicyHandle>, engines: Handle<Engines>) -> Self {
        Self { policy, engines }
    }
}

impl CapabilitySource for LiveCapabilities {
    fn report(&self) -> Value {
        let engines = engines::current(&self.engines.read());
        let report = Capabilities::new(&self.policy.current(), &engines, OffsetDateTime::now_utc());
        serde_json::to_value(report).unwrap_or(Value::Null)
    }

    fn policy_revision(&self) -> String {
        self.policy.current().revision()
    }
}

/// Decides when the next capability report is due.
#[derive(Default)]
pub(crate) struct ReportSchedule {
    sent: Option<Sent>,
}

struct Sent {
    stable: Value,
    at: Instant,
}

impl ReportSchedule {
    /// A schedule that has not sent anything yet, so the first report is due immediately.
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Whether `report` has to be sent now: it is the first, it differs from the last one apart
    /// from its timestamp, or the last one is [`REPORT_INTERVAL`] old.
    pub(crate) fn is_due(&self, report: &Value, now: Instant) -> bool {
        match &self.sent {
            None => true,
            Some(sent) => {
                now.saturating_duration_since(sent.at) >= REPORT_INTERVAL
                    || sent.stable != stable_part(report)
            }
        }
    }

    /// Records that `report` was handed to the server.
    pub(crate) fn mark_sent(&mut self, report: &Value, now: Instant) {
        self.sent = Some(Sent {
            stable: stable_part(report),
            at: now,
        });
    }

    /// Forgets the last report so the next check sends the current one, for a server resync.
    pub(crate) fn resync(&mut self) {
        self.sent = None;
    }
}

fn stable_part(report: &Value) -> Value {
    let mut stable = report.clone();
    if let Some(object) = stable.as_object_mut() {
        object.remove(VOLATILE_FIELD);
    }
    stable
}

#[cfg(test)]
pub(crate) mod fakes {
    use super::*;
    use std::sync::Mutex;

    /// A capability source for tests whose report the test changes at will.
    pub(crate) struct Scripted {
        report: Mutex<Value>,
        revision: Mutex<String>,
    }

    impl Scripted {
        pub(crate) fn new(report: Value) -> Arc<Self> {
            Arc::new(Self {
                report: Mutex::new(report),
                revision: Mutex::new(String::from("revision-1")),
            })
        }

        pub(crate) fn set(&self, report: Value, revision: &str) {
            *self.report.lock().unwrap() = report;
            *self.revision.lock().unwrap() = revision.to_owned();
        }
    }

    impl CapabilitySource for Scripted {
        fn report(&self) -> Value {
            self.report.lock().unwrap().clone()
        }

        fn policy_revision(&self) -> String {
            self.revision.lock().unwrap().clone()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    fn report(kill: bool, at: &str) -> Value {
        json!({"effective": {"processKill": kill}, "reportedAt": at})
    }

    #[test]
    fn the_first_report_is_due_immediately() {
        assert!(ReportSchedule::new().is_due(&report(true, "a"), Instant::now()));
    }

    #[test]
    fn a_new_timestamp_alone_is_not_a_change() {
        let now = Instant::now();
        let mut schedule = ReportSchedule::new();
        schedule.mark_sent(&report(true, "a"), now);
        assert!(!schedule.is_due(&report(true, "b"), now + Duration::from_secs(5)));
    }

    #[test]
    fn a_changed_capability_is_due_at_once() {
        let now = Instant::now();
        let mut schedule = ReportSchedule::new();
        schedule.mark_sent(&report(true, "a"), now);
        assert!(schedule.is_due(&report(false, "a"), now + Duration::from_secs(1)));
    }

    #[test]
    fn an_unchanged_report_repeats_after_the_refresh_interval() {
        let now = Instant::now();
        let mut schedule = ReportSchedule::new();
        schedule.mark_sent(&report(true, "a"), now);
        assert!(!schedule.is_due(
            &report(true, "a"),
            now + REPORT_INTERVAL - Duration::from_secs(1)
        ));
        assert!(schedule.is_due(&report(true, "a"), now + REPORT_INTERVAL));
    }

    #[test]
    fn a_resync_request_makes_the_current_report_due() {
        let now = Instant::now();
        let mut schedule = ReportSchedule::new();
        schedule.mark_sent(&report(true, "a"), now);
        schedule.resync();
        assert!(schedule.is_due(&report(true, "a"), now));
    }
}
