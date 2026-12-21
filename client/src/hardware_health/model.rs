//! The wire model of the `hardwareHealth` section.
//!
//! Optional fields are left out when the check has no value for them. A check that could not run
//! carries the verdict `unavailable` and a reason, and never counts as a pass. A check the platform
//! offers no source for at all carries `unsupported`: it is not a gap that could close, so it is
//! counted on its own and is neither a pass nor a missing check.

use serde::Serialize;

/// The longest reason text of a check or item, in characters.
const MAX_REASON_CHARS: usize = 160;
/// The most items one check lists.
pub(crate) const MAX_ITEMS: usize = 32;
/// The longest item name, in characters.
const MAX_NAME_CHARS: usize = 64;

/// The outcome of one check.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Verdict {
    Ok,
    Warning,
    Critical,
    Unavailable,
    Unsupported,
}

impl Verdict {
    fn severity(self) -> u8 {
        match self {
            Self::Ok | Self::Unsupported => 0,
            Self::Unavailable => 1,
            Self::Warning => 2,
            Self::Critical => 3,
        }
    }

    /// The more severe of two verdicts. `Unavailable` ranks above `Ok`, so a check that could not
    /// run never hides behind a pass.
    pub(crate) fn worst(self, other: Self) -> Self {
        if other.severity() > self.severity() {
            other
        } else {
            self
        }
    }
}

/// The checks of the report.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CheckId {
    Smart,
    SsdWear,
    Battery,
    MemoryEcc,
    MachineChecks,
    DiskIoErrors,
    ThermalState,
    Fans,
    StabilityFailure,
}

/// One drive, battery or fan inside a check.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct Item {
    name: String,
    verdict: Verdict,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unit: Option<&'static str>,
}

impl Item {
    /// An item with a verdict and a name cut to a bounded length.
    pub(crate) fn new(name: impl AsRef<str>, verdict: Verdict) -> Self {
        Self {
            name: name.as_ref().chars().take(MAX_NAME_CHARS).collect(),
            verdict,
            reason: None,
            value: None,
            unit: None,
        }
    }

    /// Adds the reason, cut to a bounded length.
    pub(crate) fn because(mut self, reason: impl AsRef<str>) -> Self {
        self.reason = Some(bounded(reason.as_ref()));
        self
    }

    /// Adds the measured value that decided the verdict.
    pub(crate) fn measured(mut self, value: f64, unit: &'static str) -> Self {
        self.value = value.is_finite().then_some(value);
        self.unit = self.value.map(|_| unit);
        self
    }

    /// The verdict of the item.
    pub(crate) fn verdict(&self) -> Verdict {
        self.verdict
    }

    /// The measured value of the item.
    pub(crate) fn value(&self) -> Option<f64> {
        self.value
    }
}

/// One check of the report.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct Check {
    id: CheckId,
    verdict: Verdict,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unit: Option<&'static str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    items: Vec<Item>,
}

impl Check {
    /// A check with a verdict and a reason.
    pub(crate) fn new(id: CheckId, verdict: Verdict, reason: impl AsRef<str>) -> Self {
        Self {
            id,
            verdict,
            reason: Some(bounded(reason.as_ref())),
            value: None,
            unit: None,
            items: Vec::new(),
        }
    }

    /// A check that could not run, with the reason it could not.
    pub(crate) fn unavailable(id: CheckId, reason: impl AsRef<str>) -> Self {
        Self::new(id, Verdict::Unavailable, reason)
    }

    /// A check this platform offers no source for, with the reason.
    #[cfg_attr(target_os = "linux", allow(dead_code))]
    pub(crate) fn unsupported(id: CheckId, reason: impl AsRef<str>) -> Self {
        Self::new(id, Verdict::Unsupported, reason)
    }

    /// Adds the measured value that decided the verdict.
    pub(crate) fn measured(mut self, value: f64, unit: &'static str) -> Self {
        self.value = value.is_finite().then_some(value);
        self.unit = self.value.map(|_| unit);
        self
    }

    /// Lists the parts the check covered, at most [`MAX_ITEMS`].
    pub(crate) fn with_items(mut self, mut items: Vec<Item>) -> Self {
        items.truncate(MAX_ITEMS);
        self.items = items;
        self
    }

    /// The verdict of the check.
    pub(crate) fn verdict(&self) -> Verdict {
        self.verdict
    }

    /// The identifier of the check.
    #[cfg(test)]
    pub(crate) fn id(&self) -> CheckId {
        self.id
    }

    /// The parts the check covered.
    #[cfg(test)]
    pub(crate) fn items(&self) -> &[Item] {
        &self.items
    }

    /// The reason text.
    #[cfg(test)]
    pub(crate) fn reason(&self) -> Option<&str> {
        self.reason.as_deref()
    }
}

/// How many checks ended in each verdict.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub(crate) struct Summary {
    ok: u8,
    warning: u8,
    critical: u8,
    unavailable: u8,
    unsupported: u8,
}

/// The payload of the `hardwareHealth` section.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    overall: Verdict,
    summary: Summary,
    checks: Vec<Check>,
    observed_at: String,
}

impl Report {
    /// Assembles the report of `checks` observed at `observed_at` (RFC 3339).
    ///
    /// The overall verdict is the worst verdict among the checks that ran. Checks that could not
    /// run or that the platform does not support are counted in the summary and do not turn a
    /// healthy machine yellow. A report in which no check ran is `unavailable`.
    pub(crate) fn assemble(checks: Vec<Check>, observed_at: String) -> Self {
        let mut summary = Summary::default();
        for check in &checks {
            let counter = match check.verdict {
                Verdict::Ok => &mut summary.ok,
                Verdict::Warning => &mut summary.warning,
                Verdict::Critical => &mut summary.critical,
                Verdict::Unavailable => &mut summary.unavailable,
                Verdict::Unsupported => &mut summary.unsupported,
            };
            *counter = counter.saturating_add(1);
        }
        let ran = checks
            .iter()
            .map(Check::verdict)
            .filter(|verdict| !matches!(verdict, Verdict::Unavailable | Verdict::Unsupported))
            .reduce(Verdict::worst);
        Self {
            overall: ran.unwrap_or(Verdict::Unavailable),
            summary,
            checks,
            observed_at,
        }
    }

    /// The overall verdict.
    #[cfg(test)]
    pub(crate) fn overall(&self) -> Verdict {
        self.overall
    }

    /// The checks in report order.
    #[cfg(test)]
    pub(crate) fn checks(&self) -> &[Check] {
        &self.checks
    }
}

fn bounded(reason: &str) -> String {
    reason.chars().take(MAX_REASON_CHARS).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unavailable_ranks_above_ok_and_below_a_warning() {
        assert_eq!(
            Verdict::Ok.worst(Verdict::Unavailable),
            Verdict::Unavailable
        );
        assert_eq!(
            Verdict::Unavailable.worst(Verdict::Warning),
            Verdict::Warning
        );
        assert_eq!(Verdict::Critical.worst(Verdict::Warning), Verdict::Critical);
        assert_eq!(Verdict::Warning.worst(Verdict::Ok), Verdict::Warning);
    }

    #[test]
    fn an_unavailable_check_does_not_turn_a_healthy_report_yellow() {
        let report = Report::assemble(
            vec![
                Check::new(CheckId::Smart, Verdict::Ok, "passed"),
                Check::unavailable(CheckId::MemoryEcc, "no ECC memory"),
            ],
            "2026-12-21T10:00:00Z".into(),
        );
        assert_eq!(report.overall(), Verdict::Ok);
        let json = serde_json::to_value(&report).unwrap();
        assert_eq!(json["summary"]["ok"], 1);
        assert_eq!(json["summary"]["unavailable"], 1);
    }

    #[test]
    fn an_unsupported_check_is_counted_on_its_own_and_never_decides_the_overall_verdict() {
        let report = Report::assemble(
            vec![
                Check::new(CheckId::Smart, Verdict::Ok, "passed"),
                Check::unsupported(CheckId::MemoryEcc, "no counters on this platform"),
            ],
            "2026-12-21T10:00:00Z".into(),
        );
        assert_eq!(report.overall(), Verdict::Ok);
        let json = serde_json::to_value(&report).unwrap();
        assert_eq!(json["checks"][1]["verdict"], "unsupported");
        assert_eq!(json["summary"]["unsupported"], 1);
        assert_eq!(json["summary"]["unavailable"], 0);
        let only = Report::assemble(
            vec![Check::unsupported(CheckId::MemoryEcc, "none")],
            "2026-12-21T10:00:00Z".into(),
        );
        assert_eq!(only.overall(), Verdict::Unavailable);
    }

    #[test]
    fn a_report_without_a_check_that_ran_is_unavailable() {
        let report = Report::assemble(
            vec![Check::unavailable(CheckId::Smart, "not collected")],
            "2026-12-21T10:00:00Z".into(),
        );
        assert_eq!(report.overall(), Verdict::Unavailable);
        assert_eq!(
            Report::assemble(Vec::new(), "2026-12-21T10:00:00Z".into()).overall(),
            Verdict::Unavailable
        );
    }

    #[test]
    fn the_worst_check_decides_the_overall_verdict() {
        let report = Report::assemble(
            vec![
                Check::new(CheckId::Smart, Verdict::Ok, "passed"),
                Check::new(CheckId::Battery, Verdict::Warning, "79%"),
                Check::new(CheckId::MemoryEcc, Verdict::Critical, "uncorrected"),
            ],
            "2026-12-21T10:00:00Z".into(),
        );
        assert_eq!(report.overall(), Verdict::Critical);
    }

    #[test]
    fn reasons_and_names_are_bounded_and_ids_are_camel_case() {
        let long = "x".repeat(500);
        let check = Check::new(CheckId::DiskIoErrors, Verdict::Warning, &long)
            .with_items(vec![Item::new(&long, Verdict::Ok).because(&long)]);
        let json = serde_json::to_value(&check).unwrap();
        assert_eq!(json["id"], "diskIoErrors");
        assert_eq!(
            json["reason"].as_str().unwrap().chars().count(),
            MAX_REASON_CHARS
        );
        assert_eq!(
            json["items"][0]["name"].as_str().unwrap().chars().count(),
            MAX_NAME_CHARS
        );
    }

    #[test]
    fn a_value_that_is_not_finite_is_left_out() {
        let check = Check::new(CheckId::Battery, Verdict::Ok, "fine").measured(f64::NAN, "%");
        let json = serde_json::to_value(&check).unwrap();
        assert!(json.get("value").is_none());
        assert!(json.get("unit").is_none());
    }
}
