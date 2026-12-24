//! The result an executor reports for one command.

use super::{
    payload::CleanupReport,
    wire::{MAX_ERROR_CODE_CHARS, MAX_ERROR_MESSAGE_CHARS, MAX_LOG_CHARS},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The final state of a command in the vocabulary of the protocol.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ResultStatus {
    /// The command did what was asked.
    Succeeded,
    /// The command was attempted and did not succeed.
    Failed,
    /// The target is gone or changed, or its state is too old to act on.
    Unavailable,
    /// The local policy refused the command.
    Denied,
    /// The command expired before the agent could start it.
    Expired,
}

impl ResultStatus {
    /// The status as the protocol spells it.
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Unavailable => "unavailable",
            Self::Denied => "denied",
            Self::Expired => "expired",
        }
    }
}

/// A stable error code with a human readable explanation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Failure {
    code: String,
    message: String,
}

impl Failure {
    /// Builds a failure and bounds both texts to the limits of the protocol.
    pub(crate) fn new(code: &str, message: &str) -> Self {
        Self {
            code: truncate(code, MAX_ERROR_CODE_CHARS),
            message: truncate(message, MAX_ERROR_MESSAGE_CHARS),
        }
    }

    /// The stable error code.
    pub(crate) fn code(&self) -> &str {
        &self.code
    }

    /// The human readable explanation.
    #[cfg(test)]
    pub(crate) fn message(&self) -> &str {
        &self.message
    }
}

/// The payload a command may return besides its status.
///
/// `logs` is text, `benchmark` is the report of a benchmark run as the server's
/// `BenchmarkRunReportSchema` and `cleanup` is the outcome of a cleanup per item.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Output {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) logs: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) benchmark: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) cleanup: Option<CleanupReport>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "processAction"
    )]
    pub(crate) process_action: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "startupItemAction"
    )]
    pub(crate) startup_item_action: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "processDetails"
    )]
    pub(crate) process_details: Option<Value>,
}

/// How far a result is shortened so that its frame fits the size limit of the protocol.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Squeeze {
    /// The most characters of the log excerpt that stay.
    pub(crate) log_chars: usize,
    /// The most characters of every item message of a typed cleanup report that stay.
    pub(crate) message_chars: usize,
    /// Whether the typed payloads stay at all.
    pub(crate) typed: bool,
}

/// What an executor reports for one command.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Outcome {
    pub(crate) status: ResultStatus,
    pub(crate) output: Option<Box<Output>>,
    pub(crate) failure: Option<Failure>,
}

impl Outcome {
    /// The command succeeded and has nothing to return.
    pub(crate) fn succeeded() -> Self {
        Self {
            status: ResultStatus::Succeeded,
            output: None,
            failure: None,
        }
    }

    /// The command succeeded and returns a log excerpt, bounded to the protocol limit.
    pub(crate) fn succeeded_with_logs(logs: String) -> Self {
        Self {
            output: Some(Box::new(Output {
                logs: Some(tail(&logs, MAX_LOG_CHARS)),
                ..Output::default()
            })),
            ..Self::succeeded()
        }
    }

    /// The same outcome carrying the report of a benchmark run.
    pub(crate) fn with_benchmark(mut self, report: Value) -> Self {
        self.output.get_or_insert_with(Box::default).benchmark = Some(report);
        self
    }

    /// The same outcome carrying the per item outcome of a cleanup.
    pub(crate) fn with_cleanup(mut self, report: CleanupReport) -> Self {
        self.output.get_or_insert_with(Box::default).cleanup = Some(report);
        self
    }

    /// The same outcome carrying the typed result of a `processAction` command.
    pub(crate) fn with_process_action(mut self, report: Value) -> Self {
        self.output.get_or_insert_with(Box::default).process_action = Some(report);
        self
    }

    /// The same outcome carrying the typed result of a `startupItemAction` command.
    pub(crate) fn with_startup_item_action(mut self, report: Value) -> Self {
        self.output
            .get_or_insert_with(Box::default)
            .startup_item_action = Some(report);
        self
    }

    /// The same outcome carrying the typed result of a `processDetails` command.
    pub(crate) fn with_process_details(mut self, report: Value) -> Self {
        self.output.get_or_insert_with(Box::default).process_details = Some(report);
        self
    }

    /// The command was attempted and failed with `code`.
    pub(crate) fn failed(code: &str, message: &str) -> Self {
        Self::refused(ResultStatus::Failed, code, message)
    }

    /// The target is gone, changed or too stale to act on.
    pub(crate) fn unavailable(code: &str, message: &str) -> Self {
        Self::refused(ResultStatus::Unavailable, code, message)
    }

    /// The local policy refused the command with the refusal reason `code`.
    pub(crate) fn denied(code: &str, message: &str) -> Self {
        Self::refused(ResultStatus::Denied, code, message)
    }

    /// The command expired before it could start.
    pub(crate) fn expired() -> Self {
        Self::refused(
            ResultStatus::Expired,
            "commandExpired",
            "The command expired before the agent could start it",
        )
    }

    fn refused(status: ResultStatus, code: &str, message: &str) -> Self {
        Self {
            status,
            output: None,
            failure: Some(Failure::new(code, message)),
        }
    }

    /// The same outcome with every text cut to the limits of the protocol.
    ///
    /// An outcome read back from the disk is never trusted to be within them.
    pub(crate) fn bounded(mut self) -> Self {
        self.failure = self
            .failure
            .map(|failure| Failure::new(&failure.code, &failure.message));
        if let Some(logs) = self.output.as_mut().and_then(|output| output.logs.as_mut()) {
            *logs = tail(logs, MAX_LOG_CHARS);
        }
        if let Some(output) = self.output.as_mut() {
            output.cleanup = output.cleanup.take().map(CleanupReport::bounded);
        }
        self
    }

    /// The same outcome without the payload, which is only worth keeping until the server stored it.
    pub(crate) fn without_output(mut self) -> Self {
        self.output = None;
        self
    }

    /// The same outcome with the log excerpt cut to its last `max_chars` characters.
    pub(crate) fn with_log_limit(mut self, max_chars: usize) -> Self {
        if let Some(logs) = self.output.as_mut().and_then(|output| output.logs.as_mut()) {
            *logs = tail(logs, max_chars);
        }
        self
    }

    /// The same outcome shortened as far as `squeeze` says.
    pub(crate) fn squeezed(mut self, squeeze: Squeeze) -> Self {
        self = self.with_log_limit(squeeze.log_chars);
        if let Some(output) = self.output.as_mut() {
            if squeeze.typed {
                output.cleanup = output
                    .cleanup
                    .take()
                    .map(|report| report.with_message_limit(squeeze.message_chars));
            } else {
                output.benchmark = None;
                output.cleanup = None;
                output.process_action = None;
                output.startup_item_action = None;
                output.process_details = None;
            }
        }
        self
    }

    /// A short line for logs: the status and the error code, never the output.
    pub(crate) fn summary(&self) -> String {
        match &self.failure {
            Some(failure) => format!("{} ({})", self.status.name(), failure.code()),
            None => self.status.name().to_owned(),
        }
    }

    /// The length of the log excerpt in characters, if there is one.
    #[cfg(test)]
    pub(crate) fn log_chars(&self) -> Option<usize> {
        self.output
            .as_ref()
            .and_then(|output| output.logs.as_deref())
            .map(|logs| logs.chars().count())
    }
}

fn truncate(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

/// The last `max_chars` characters of `text`.
pub(crate) fn tail(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    text.chars().skip(count.saturating_sub(max_chars)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failures_are_bounded_to_the_protocol_limits() {
        let failure = Failure::new(&"c".repeat(200), &"m".repeat(2000));
        assert_eq!(failure.code.chars().count(), MAX_ERROR_CODE_CHARS);
        assert_eq!(failure.message.chars().count(), MAX_ERROR_MESSAGE_CHARS);
    }

    #[test]
    fn log_excerpts_keep_their_newest_characters() {
        let outcome = Outcome::succeeded_with_logs("old\nnew".into()).with_log_limit(3);
        assert_eq!(outcome.output.unwrap().logs.as_deref(), Some("new"));
        let huge = Outcome::succeeded_with_logs("x".repeat(MAX_LOG_CHARS + 10));
        assert_eq!(huge.log_chars(), Some(MAX_LOG_CHARS));
    }

    #[test]
    fn tail_respects_multibyte_characters() {
        assert_eq!(tail("árvíztűrő", 4), "tűrő");
        assert_eq!(tail("ab", 10), "ab");
    }
}
