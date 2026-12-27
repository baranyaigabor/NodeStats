//! The `benchmark` section: the result of the last finished run and, while a run measures,
//! its live records.
//!
//! The section is collected on the medium tier, so a running test reaches the desktop app and the
//! server within seconds. Reading the stored results is the expensive part, so the last result is
//! cached and read again when a run ends and every few minutes. A section that did not change is
//! not sent again, so an idle machine still sends it once in a long while.

use super::{
    live::LiveReport, model::Report, network::wire::NetworkLive, run_live::RunLive, store::Store,
};
use crate::{
    scheduler::{Context, Tier},
    sections::{Delivery, SectionProvider},
};
use serde::Serialize;
use serde_json::Value;
use std::{
    path::Path,
    time::{Duration, Instant},
};

/// The section name used in the sample.
pub(crate) const SECTION: &str = "benchmark";
/// Version of the section payload.
pub(crate) const PAYLOAD_VERSION: u8 = 1;
const REFRESH: Duration = Duration::from_secs(6 * 60 * 60);
const RESCAN: Duration = Duration::from_secs(5 * 60);

/// The payload of the section. `lastResult` is null until a run finished, `live` is only there while a
/// stress run measures and `runLive` while any run but the network speed test does.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Payload {
    version: u8,
    last_result: Option<Report>,
    #[serde(skip_serializing_if = "Option::is_none")]
    live: Option<LiveReport>,
    /// The live record of a network speed test, while it measures.
    #[serde(skip_serializing_if = "Option::is_none")]
    network_live: Option<NetworkLive>,
    /// The live record of every other run, while it measures.
    #[serde(skip_serializing_if = "Option::is_none")]
    run_live: Option<RunLive>,
}

/// The last result as it was read, and when.
struct Cached {
    result: Option<Report>,
    read_at: Instant,
}

/// Delivers the last result and, on its first collection, removes what an earlier crashed run
/// left in the scratch directory.
pub(crate) struct BenchmarkSection {
    store: Option<Store>,
    swept: bool,
    cached: Option<Cached>,
    live_seen: bool,
}

impl BenchmarkSection {
    /// A section over the benchmark directory of `state_dir`. Without one there is nothing to read.
    pub(crate) fn new(state_dir: Option<&Path>) -> Self {
        let store = state_dir.map(Store::new);
        if let Some(store) = &store {
            super::health::restore(store);
        }
        Self {
            store,
            swept: false,
            cached: None,
            live_seen: false,
        }
    }

    fn last_result(&mut self, live: bool) -> Option<Report> {
        let store = self.store.as_ref()?;
        let ended = self.live_seen && !live;
        let stale = self
            .cached
            .as_ref()
            .is_none_or(|cached| ended || cached.read_at.elapsed() >= RESCAN);
        if stale {
            store.sweep_volumes_when_idle();
            self.cached = Some(Cached {
                result: store.latest(),
                read_at: Instant::now(),
            });
        }
        self.live_seen = live;
        self.cached.as_ref()?.result.clone()
    }
}

impl SectionProvider for BenchmarkSection {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Medium
    }

    fn delivery(&self) -> Delivery {
        Delivery::OnChange {
            ignore: &[],
            refresh: REFRESH,
        }
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        let store = self.store.as_ref()?;
        if !self.swept {
            store.sweep_when_idle();
            self.swept = true;
        }
        let live = store.live();
        let network_live = store.network_live();
        let run_live = store.run_live();
        let measuring = live.is_some() || network_live.is_some() || run_live.is_some();
        let last_result = self.last_result(measuring);
        serde_json::to_value(Payload {
            version: PAYLOAD_VERSION,
            last_result,
            live,
            network_live,
            run_live,
        })
        .ok()
    }
}
