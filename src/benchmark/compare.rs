//! Compares two results of the same test version.

use super::model::{CaseKind, CaseResult, CaseStatus, Metric, Report};
use serde::Serialize;
use std::fmt;

/// Why two results cannot be compared.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Incomparable {
    TestVersion { base: String, candidate: String },
    Volume,
    Settings,
    NoCommonMetrics,
}

impl fmt::Display for Incomparable {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TestVersion { base, candidate } => write!(
                formatter,
                "the results come from different test versions ({base} and {candidate})"
            ),
            Self::Volume => formatter.write_str("the results were measured on different volumes"),
            Self::Settings => {
                formatter.write_str("the results were measured with different settings")
            }
            Self::NoCommonMetrics => formatter.write_str("the results have no metric in common"),
        }
    }
}

/// How one metric changed. Every metric is a throughput, so a ratio above one is faster.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Change {
    pub case: CaseKind,
    pub metric: String,
    pub unit: String,
    pub base: f64,
    pub candidate: f64,
    pub ratio: f64,
}

/// A test that could not be compared, with the reason.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Excluded {
    pub case: CaseKind,
    pub reason: String,
}

/// The comparison of a candidate result with a base result.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Comparison {
    pub test_version: String,
    pub base_run_id: String,
    pub candidate_run_id: String,
    pub changes: Vec<Change>,
    pub excluded: Vec<Excluded>,
}

/// Compares `candidate` with `base`. Only results of the same test version measured with the same
/// settings are comparable. A disk test whose I/O mode differs is excluded, because a buffered
/// run and a direct run do not measure the same thing.
pub(crate) fn compare(base: &Report, candidate: &Report) -> Result<Comparison, Incomparable> {
    if base.test_version != candidate.test_version {
        return Err(Incomparable::TestVersion {
            base: base.test_version.clone(),
            candidate: candidate.test_version.clone(),
        });
    }
    if base.volume.as_ref().map(|volume| &volume.key)
        != candidate.volume.as_ref().map(|volume| &volume.key)
    {
        return Err(Incomparable::Volume);
    }
    if base.settings != candidate.settings {
        return Err(Incomparable::Settings);
    }
    let mut changes = Vec::new();
    let mut excluded = Vec::new();
    for base_case in &base.cases {
        match candidate
            .cases
            .iter()
            .find(|case| case.case == base_case.case)
        {
            Some(candidate_case) => match comparable(base_case, candidate_case) {
                Ok(()) => changes.extend(case_changes(base_case, candidate_case)),
                Err(reason) => excluded.push(Excluded {
                    case: base_case.case,
                    reason,
                }),
            },
            None => excluded.push(Excluded {
                case: base_case.case,
                reason: "the candidate has no result for the test".to_owned(),
            }),
        }
    }
    if changes.is_empty() {
        return Err(Incomparable::NoCommonMetrics);
    }
    Ok(Comparison {
        test_version: base.test_version.clone(),
        base_run_id: base.run_id.clone(),
        candidate_run_id: candidate.run_id.clone(),
        changes,
        excluded,
    })
}

fn comparable(base: &CaseResult, candidate: &CaseResult) -> Result<(), String> {
    if base.status != CaseStatus::Ok || candidate.status != CaseStatus::Ok {
        return Err("the test was not measured in both runs".to_owned());
    }
    let direct = |case: &CaseResult| case.io_mode.as_ref().map(|mode| mode.direct_io);
    if direct(base) != direct(candidate) {
        return Err("the I/O mode differs between the runs".to_owned());
    }
    Ok(())
}

fn case_changes(base: &CaseResult, candidate: &CaseResult) -> Vec<Change> {
    base.metrics
        .iter()
        .filter_map(|metric| {
            let other = candidate
                .metrics
                .iter()
                .find(|other| other.name == metric.name && other.unit == metric.unit)?;
            change(base.case, metric, other)
        })
        .collect()
}

fn change(case: CaseKind, base: &Metric, candidate: &Metric) -> Option<Change> {
    (base.value > 0.0).then(|| Change {
        case,
        metric: base.name.clone(),
        unit: base.unit.clone(),
        base: base.value,
        candidate: candidate.value,
        ratio: candidate.value / base.value,
    })
}
