//! The result an executor reports for one command.

use super::wire::{MAX_ERROR_CODE_CHARS, MAX_ERROR_MESSAGE_CHARS, MAX_LOG_CHARS};
use serde::{Deserialize, Serialize};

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
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Output {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) logs: Option<String>,
}

/// What an executor reports for one command.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Outcome {
    pub(crate) status: ResultStatus,
    pub(crate) output: Option<Output>,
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
            output: Some(Output {
                logs: Some(tail(&logs, MAX_LOG_CHARS)),
            }),
            ..Self::succeeded()
        }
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
