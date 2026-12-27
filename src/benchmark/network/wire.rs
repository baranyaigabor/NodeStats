//! The JSON shapes of the network speed test. They match `NetworkTestReportSchema` and `NetworkTestLiveSchema` of
//! `shared/src/sections/benchmark-network.ts`: camelCase names, the same enum values and no extra fields.
//!
//! Results stored before the public list existed carry a `target` and a `networkTarget`, and the version `net-internet-1`.
//! Those fields are no longer part of the shapes and serde ignores them, so such results stay readable.

use serde::{Deserialize, Serialize};

/// The public networks a run may measure, in the order it tries them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Provider {
    Apple,
    Librespeed,
}

impl Provider {
    /// The name people read.
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Apple => "Apple",
            Self::Librespeed => "LibreSpeed",
        }
    }
}

/// A server that was tried before the one that was measured, and why it could not be used.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Skipped {
    /// Public name of the server, or its host name when the list names none.
    pub server: String,
    pub reason: String,
}

/// The phases of a run in their order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Phase {
    Ping,
    Download,
    Upload,
}

/// The transfer phases, which are the only ones with samples.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TransferPhase {
    Download,
    Upload,
}

/// What ended a transfer phase.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum EndedBy {
    Stable,
    Time,
    Bytes,
}

/// Speed over a tenth of a second, or the cumulative speed at that moment. Warm-up samples are drawn, never counted.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Sample {
    pub phase: TransferPhase,
    pub at_ms: u64,
    pub mbps: f64,
    pub warmup: bool,
}

/// The result of one transfer phase.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Transfer {
    pub mbps: f64,
    pub bytes: u64,
    pub duration_ms: u64,
    pub streams: u32,
    pub ended_by: EndedBy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub low_confidence: Option<bool>,
}

/// The ping figures of a run.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Ping {
    pub unloaded_ms: f64,
    pub jitter_ms: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download_loaded_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upload_loaded_ms: Option<f64>,
}

/// The `network` part of a benchmark report. A run that was stopped keeps the phases it finished.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NetworkReport {
    /// The network that was measured. Absent when nothing answered and on results of older agents.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<Provider>,
    /// Public name of the measured server: its city and operator, when the list names them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
    /// What was tried before this server, in order, and why each could not be used.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<Skipped>,
    /// Host name of the measured endpoint, never an address or a path. Empty when no server answered.
    pub host: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ping: Option<Ping>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download: Option<Transfer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upload: Option<Transfer>,
    pub samples: Vec<Sample>,
    pub background_load_warning: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak_rss_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The state of a network speed test that is running right now. Written to `network-live.json`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NetworkLive {
    pub run_id: String,
    pub phase: Phase,
    /// The network being measured. Absent until the first one is chosen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<Provider>,
    pub started_at: String,
    pub updated_at: String,
    pub elapsed_ms: u64,
    pub current_mbps: Option<f64>,
    pub ping_ms: Option<f64>,
    pub loaded_ping_ms: Option<f64>,
    pub active_streams: u32,
    pub bytes_transferred: u64,
    pub is_warmup: bool,
    pub samples: Vec<Sample>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn report() -> NetworkReport {
        NetworkReport {
            provider: Some(Provider::Librespeed),
            server_name: Some(String::from("Example City (Example Sponsor)")),
            skipped: vec![Skipped {
                server: String::from("Nearer City"),
                reason: String::from("The endpoint answered with HTTP 429, too many requests"),
            }],
            host: "speed.example.test".into(),
            ping: Some(Ping {
                unloaded_ms: 12.5,
                jitter_ms: 1.25,
                download_loaded_ms: None,
                upload_loaded_ms: Some(30.0),
            }),
            download: Some(Transfer {
                mbps: 940.0,
                bytes: 10,
                duration_ms: 4000,
                streams: 4,
                ended_by: EndedBy::Stable,
                low_confidence: None,
            }),
            upload: None,
            samples: vec![Sample {
                phase: TransferPhase::Download,
                at_ms: 100,
                mbps: 1.5,
                warmup: true,
            }],
            background_load_warning: false,
            peak_rss_bytes: Some(4096),
            error: None,
        }
    }

    #[test]
    fn the_wire_names_match_the_shared_schema() {
        let value = serde_json::to_value(report()).unwrap();
        assert_eq!(value["serverName"], "Example City (Example Sponsor)");
        assert_eq!(value["skipped"][0]["server"], "Nearer City");
        assert_eq!(value["provider"], "librespeed");
        assert!(value.get("target").is_none(), "the target is gone");
        assert_eq!(value["backgroundLoadWarning"], false);
        assert_eq!(value["peakRssBytes"], 4096);
        assert_eq!(value["ping"]["unloadedMs"], 12.5);
        assert_eq!(value["ping"]["uploadLoadedMs"], 30.0);
        assert!(value["ping"].get("downloadLoadedMs").is_none());
        assert_eq!(value["download"]["endedBy"], "stable");
        assert!(value["download"].get("lowConfidence").is_none());
        assert_eq!(value["samples"][0]["atMs"], 100);
        assert!(value.get("upload").is_none());
        assert!(value.get("error").is_none());
    }

    #[test]
    fn a_report_without_skips_or_a_name_has_no_such_keys() {
        let mut report = report();
        report.server_name = None;
        report.skipped.clear();
        let value = serde_json::to_value(&report).unwrap();
        assert!(value.get("serverName").is_none());
        assert!(value.get("skipped").is_none());
    }

    #[test]
    fn a_result_of_the_older_agent_still_reads() {
        let old = json!({
            "target": "internet",
            "host": "speed.example.test",
            "samples": [],
            "backgroundLoadWarning": false
        });
        let parsed: NetworkReport = serde_json::from_value(old).unwrap();
        assert_eq!(parsed.provider, None);
        assert_eq!(parsed.server_name, None);
        assert!(parsed.skipped.is_empty());
        assert_eq!(parsed.host, "speed.example.test");
    }

    #[test]
    fn the_live_record_uses_the_phase_names_of_the_schema() {
        let live = NetworkLive {
            run_id: "run-1".into(),
            phase: Phase::Upload,
            provider: Some(Provider::Apple),
            started_at: "2026-12-25T10:00:00Z".into(),
            updated_at: "2026-12-25T10:00:01Z".into(),
            elapsed_ms: 1500,
            current_mbps: None,
            ping_ms: Some(10.0),
            loaded_ping_ms: None,
            active_streams: 2,
            bytes_transferred: 0,
            is_warmup: true,
            samples: Vec::new(),
        };
        let value = serde_json::to_value(&live).unwrap();
        assert_eq!(value["phase"], "upload");
        assert_eq!(value["elapsedMs"], 1500);
        assert_eq!(value["currentMbps"], json!(null));
        assert_eq!(value["activeStreams"], 2);
    }
}
