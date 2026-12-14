//! The typed payloads a command result may carry, shaped like the schemas of the server.
//!
//! [`CleanupReport`] is `CleanupOutcomeSchema` of `shared/src/monitor-cleanup.ts`: the outcome of
//! a cleanup per selected item. The server reads it before the text of `output.logs`, so a report
//! that does not match the schema is simply ignored there and the text decides.

use serde::{Deserialize, Serialize};

/// The most items one typed cleanup report may name, the limit of the schema.
pub(crate) const MAX_CLEANUP_RESULTS: usize = 64;
/// The longest message one item may carry, the limit of the schema.
pub(crate) const MAX_ITEM_MESSAGE_CHARS: usize = 300;

/// What happened to one selected object, spelled like the status of the schema.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ItemStatus {
    /// The object was removed.
    Removed,
    /// A dry run found that the object could be removed.
    WouldRemove,
    /// The object is used and was left alone.
    SkippedInUse,
    /// The object is gone or was replaced and was left alone.
    SkippedMissing,
    /// The agent cannot remove this kind of object.
    Unsupported,
    /// The removal was attempted and failed.
    Failed,
    /// The job stopped before the object had its turn.
    Cancelled,
}

/// The result of one selected object.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ItemReport {
    /// The identifier the job named the object by.
    pub(crate) id: String,
    /// What happened to it.
    pub(crate) status: ItemStatus,
    /// How many attempts the object has had.
    pub(crate) attempts: u32,
    /// Whether a later attempt may pass.
    pub(crate) retryable: bool,
    /// What the inventory expected the removal to free, an estimate.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) estimated_bytes: Option<u64>,
    /// What the removal measurably freed. Absent when it could not be measured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) reclaimed_bytes: Option<u64>,
    /// The reason for a skipped, unsupported or failed object.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) message: Option<String>,
}

/// The outcome of a cleanup per item.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CleanupReport {
    /// Whether the job only simulated the removal.
    pub(crate) dry_run: bool,
    /// One result per item of the job.
    pub(crate) results: Vec<ItemReport>,
}

impl CleanupReport {
    /// The report of a job, or `None` when it names more items than the schema allows.
    pub(crate) fn new(dry_run: bool, results: Vec<ItemReport>) -> Option<Self> {
        (results.len() <= MAX_CLEANUP_RESULTS).then_some(Self { dry_run, results })
    }

    /// The same report within the limits of the schema. A report read back from the disk is never
    /// trusted to be within them.
    pub(crate) fn bounded(mut self) -> Self {
        self.results.truncate(MAX_CLEANUP_RESULTS);
        self.with_message_limit(MAX_ITEM_MESSAGE_CHARS)
    }

    /// The same report with every message cut to `max_chars` characters, and without messages for
    /// a limit of zero.
    pub(crate) fn with_message_limit(mut self, max_chars: usize) -> Self {
        for result in &mut self.results {
            result.message = result
                .message
                .take()
                .map(|message| message.chars().take(max_chars).collect::<String>())
                .filter(|message| !message.is_empty());
        }
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn item(id: &str, message: Option<&str>) -> ItemReport {
        ItemReport {
            id: id.to_owned(),
            status: ItemStatus::Failed,
            attempts: 1,
            retryable: true,
            estimated_bytes: Some(10),
            reclaimed_bytes: None,
            message: message.map(str::to_owned),
        }
    }

    #[test]
    fn the_report_serializes_like_the_schema_of_the_server() {
        let report = CleanupReport::new(
            false,
            vec![
                ItemReport {
                    reclaimed_bytes: Some(4096),
                    status: ItemStatus::SkippedInUse,
                    ..item("docker/local/_/volume/data", None)
                },
                item("docker/local/_/image/web:1", Some("in use")),
            ],
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(&report).unwrap(),
            json!({
                "dryRun": false,
                "results": [
                    {
                        "id": "docker/local/_/volume/data",
                        "status": "skippedInUse",
                        "attempts": 1,
                        "retryable": true,
                        "estimatedBytes": 10,
                        "reclaimedBytes": 4096,
                    },
                    {
                        "id": "docker/local/_/image/web:1",
                        "status": "failed",
                        "attempts": 1,
                        "retryable": true,
                        "estimatedBytes": 10,
                        "message": "in use",
                    },
                ],
            })
        );
    }

    #[test]
    fn every_status_has_the_spelling_of_the_schema() {
        let spelled = [
            (ItemStatus::Removed, "removed"),
            (ItemStatus::WouldRemove, "wouldRemove"),
            (ItemStatus::SkippedInUse, "skippedInUse"),
            (ItemStatus::SkippedMissing, "skippedMissing"),
            (ItemStatus::Unsupported, "unsupported"),
            (ItemStatus::Failed, "failed"),
            (ItemStatus::Cancelled, "cancelled"),
        ];
        for (status, name) in spelled {
            assert_eq!(serde_json::to_value(status).unwrap(), json!(name));
        }
    }

    #[test]
    fn a_report_beyond_the_schema_maximum_is_not_built() {
        let many = (0..=MAX_CLEANUP_RESULTS)
            .map(|number| item(&format!("i{number}"), None))
            .collect();
        assert_eq!(CleanupReport::new(false, many), None);
    }

    #[test]
    fn messages_are_cut_and_dropped_on_demand() {
        let report = CleanupReport::new(true, vec![item("a", Some("abcdef")), item("b", None)])
            .unwrap()
            .with_message_limit(3);
        assert_eq!(report.results[0].message.as_deref(), Some("abc"));
        let bare = report.with_message_limit(0);
        assert!(bare.results.iter().all(|result| result.message.is_none()));
    }

    #[test]
    fn a_report_read_back_is_cut_to_the_limits_of_the_schema() {
        let results = (0..MAX_CLEANUP_RESULTS + 5)
            .map(|number| item(&format!("i{number}"), Some(&"m".repeat(500))))
            .collect();
        let report = CleanupReport {
            dry_run: false,
            results,
        }
        .bounded();
        assert_eq!(report.results.len(), MAX_CLEANUP_RESULTS);
        assert!(report.results.iter().all(|result| {
            result.message.as_deref().map(str::len) == Some(MAX_ITEM_MESSAGE_CHARS)
        }));
    }
}
