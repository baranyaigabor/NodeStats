//! The `benchmark` section: the result of the last finished run.

use super::{model::Report, store::Store};
use crate::{
    scheduler::{Context, Tier},
    sections::{Delivery, SectionProvider},
};
use serde::Serialize;
use serde_json::Value;
use std::{path::Path, time::Duration};

/// The section name used in the sample.
pub(crate) const SECTION: &str = "benchmark";
/// Version of the section payload.
pub(crate) const PAYLOAD_VERSION: u8 = 1;
const REFRESH: Duration = Duration::from_secs(6 * 60 * 60);

/// The payload of the section. `lastResult` is null until a run finished.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Payload {
    version: u8,
    last_result: Option<Report>,
}

/// Delivers the last result and, on its first collection, removes what an earlier crashed run
/// left in the scratch directory.
pub(crate) struct BenchmarkSection {
    store: Option<Store>,
    swept: bool,
}

impl BenchmarkSection {
    /// A section over the benchmark directory of `state_dir`. Without one there is nothing to read.
    pub(crate) fn new(state_dir: Option<&Path>) -> Self {
        Self {
            store: state_dir.map(Store::new),
            swept: false,
        }
    }
}

impl SectionProvider for BenchmarkSection {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Slow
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
        serde_json::to_value(Payload {
            version: PAYLOAD_VERSION,
            last_result: store.latest(),
        })
        .ok()
    }
}
