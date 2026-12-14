//! The `imageFreshness` section: whether the running images are the ones their tags point to now.
//!
//! The check is opt-in (`[registry_check]` in `config.toml`), rare and cached. For every running
//! image that is referenced by a tag it compares the digest the image was pulled as with the digest
//! the registry serves for that tag today. A registry that cannot be reached, asks for credentials
//! or does not know the tag leaves the image `unknown`; it is never reported as current.
//!
//! The lookups run on the slow tier in a section of their own, so a slow registry never delays the
//! workload sections.

mod cache;
mod candidates;
mod registry;

#[cfg(test)]
mod tests;

use crate::{
    engine_access::{Access, DockerEngine, EngineAccess, KubeEngine, Link, bounded},
    policy::PolicyHandle,
    scheduler::{Availability, Context, Tier},
    sections::{Delivery, SectionProvider},
};
use cache::{Cache, Entry};
use candidates::{Candidate, Running};
use registry::{HttpsTransport, Reason, Transport, manifest_digest};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeSet,
    sync::Arc,
    time::{Duration, Instant},
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

/// The section name used in the sample.
pub(crate) const SECTION: &str = "imageFreshness";
/// Version of the section payload.
pub(crate) const REPORT_VERSION: u8 = 1;
/// The most images one report lists.
pub(crate) const MAX_IMAGES: usize = 100;
const DEFAULT_INTERVAL_SECS: u64 = 6 * 3600;
const MIN_INTERVAL: Duration = Duration::from_secs(3600);
const MAX_INTERVAL: Duration = Duration::from_secs(7 * 24 * 3600);
const MAX_LOOKUPS_PER_COLLECTION: usize = 12;
const COLLECTION_BUDGET: Duration = Duration::from_secs(90);
const REPORT_REFRESH: Duration = Duration::from_secs(3600);
const MAX_REFERENCE_CHARS: usize = 255;

/// The `[registry_check]` table of `config.toml`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct RegistryCheck {
    /// Whether registries are asked at all. Off unless the administrator turns it on.
    pub enabled: bool,
    /// How often a registry is asked again for the same reference. Clamped to one hour up to
    /// seven days.
    pub interval_secs: u64,
}

impl Default for RegistryCheck {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_secs: DEFAULT_INTERVAL_SECS,
        }
    }
}

impl RegistryCheck {
    /// The lookup interval within its bounds.
    pub(crate) fn interval(&self) -> Duration {
        Duration::from_secs(self.interval_secs).clamp(MIN_INTERVAL, MAX_INTERVAL)
    }
}

/// How the running digest compares with the registry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Freshness {
    /// Every running digest is the one the registry serves for the tag.
    Current,
    /// At least one running digest differs from the one the registry serves.
    Outdated,
    /// The comparison could not be made. See the reason.
    Unknown,
}

/// The result for one image reference.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ImageReport {
    reference: String,
    state: Freshness,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<Reason>,
    running_digests: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    registry_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    checked_at: Option<String>,
    workloads: u32,
}

/// The payload of the section.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    version: u8,
    enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    interval_seconds: Option<u64>,
    complete: bool,
    images: Vec<ImageReport>,
}

impl Report {
    fn disabled() -> Self {
        Self {
            version: REPORT_VERSION,
            enabled: false,
            interval_seconds: None,
            complete: true,
            images: Vec::new(),
        }
    }
}

/// Compares what runs with what the registry serves.
fn classify(
    running: &BTreeSet<String>,
    lookup: &Result<String, Reason>,
) -> (Freshness, Option<Reason>) {
    match lookup {
        Err(reason) => (Freshness::Unknown, Some(*reason)),
        Ok(_) if running.is_empty() => (Freshness::Unknown, Some(Reason::NoRunningDigest)),
        Ok(registry) if running.iter().all(|digest| digest == registry) => {
            (Freshness::Current, None)
        }
        Ok(_) => (Freshness::Outdated, None),
    }
}

fn describe(candidate: &Candidate, entry: Option<&Entry>) -> ImageReport {
    let reference = bounded(&candidate.reference.canonical(), MAX_REFERENCE_CHARS);
    let running_digests = candidate.running_digests.iter().cloned().collect();
    let Some(entry) = entry else {
        return ImageReport {
            reference,
            state: Freshness::Unknown,
            reason: Some(Reason::NotChecked),
            running_digests,
            registry_digest: None,
            checked_at: None,
            workloads: candidate.workloads,
        };
    };
    let (state, reason) = classify(&candidate.running_digests, &entry.lookup);
    ImageReport {
        reference,
        state,
        reason,
        running_digests,
        registry_digest: entry.lookup.as_ref().ok().cloned(),
        checked_at: entry.checked_at.format(&Rfc3339).ok(),
        workloads: candidate.workloads,
    }
}

/// Asks the registry for every candidate that is due, within the lookup and time budget.
fn refresh(
    cache: &mut Cache,
    candidates: &[Candidate],
    transport: &dyn Transport,
    interval: Duration,
    started: Instant,
) {
    let mut lookups = 0;
    for candidate in candidates {
        let key = candidate.reference.canonical();
        let now = Instant::now();
        if !cache.due(&key, now, interval) {
            continue;
        }
        if lookups == MAX_LOOKUPS_PER_COLLECTION
            || now.saturating_duration_since(started) >= COLLECTION_BUDGET
        {
            break;
        }
        lookups += 1;
        cache.store(
            key,
            Entry {
                lookup: manifest_digest(transport, &candidate.reference),
                checked: Instant::now(),
                checked_at: OffsetDateTime::now_utc(),
            },
        );
    }
}

/// Builds the report of the candidates from the cached answers.
fn report(
    cache: &Cache,
    candidates: &[Candidate],
    interval: Duration,
    sources_complete: bool,
) -> Report {
    let truncated = candidates.len() > MAX_IMAGES;
    Report {
        version: REPORT_VERSION,
        enabled: true,
        interval_seconds: Some(interval.as_secs()),
        complete: sources_complete && !truncated,
        images: candidates
            .iter()
            .take(MAX_IMAGES)
            .map(|candidate| describe(candidate, cache.get(&candidate.reference.canonical())))
            .collect(),
    }
}

/// Collects the section on the slow tier.
pub(crate) struct ImageFreshness {
    policy: Arc<PolicyHandle>,
    transport: Box<dyn Transport>,
    cache: Cache,
    docker: Link<DockerEngine>,
    kubernetes: Link<KubeEngine>,
    availability: Availability,
}

impl ImageFreshness {
    /// A check that follows the live `[registry_check]` configuration of `policy`.
    pub(crate) fn new(policy: Arc<PolicyHandle>) -> Self {
        Self::with_transport(policy, Box::new(HttpsTransport::new()))
    }

    fn with_transport(policy: Arc<PolicyHandle>, transport: Box<dyn Transport>) -> Self {
        Self {
            policy,
            transport,
            cache: Cache::default(),
            docker: Link::default(),
            kubernetes: Link::default(),
            availability: Availability::default(),
        }
    }

    fn observe(&mut self) -> Observed {
        let docker = match self.docker.get(DockerEngine::connect) {
            Ok(engine) => docker_running(engine),
            Err(access) => Err(*access),
        };
        let kubernetes = match self.kubernetes.get(KubeEngine::connect) {
            Ok(engine) => engine
                .items("pods")
                .map(|pods| candidates::from_pods(&pods)),
            Err(access) => Err(*access),
        };
        if docker.is_err() {
            self.docker.reset();
        }
        if kubernetes.is_err() {
            self.kubernetes.reset();
        }
        Observed::of(docker, kubernetes)
    }
}

struct Observed {
    running: Vec<Running>,
    engines: EngineAccess,
    truncated: bool,
}

impl Observed {
    fn of(
        docker: Result<(Vec<Running>, bool), Access>,
        kubernetes: Result<Vec<Running>, Access>,
    ) -> Self {
        let mut observed = Self {
            running: Vec::new(),
            engines: EngineAccess::default(),
            truncated: false,
        };
        match docker {
            Ok((running, truncated)) => {
                observed.engines.docker = Access::Available;
                observed.truncated = truncated;
                observed.running.extend(running);
            }
            Err(access) => observed.engines.docker = access,
        }
        match kubernetes {
            Ok(running) => {
                observed.engines.kubernetes = Access::Available;
                observed.running.extend(running);
            }
            Err(access) => observed.engines.kubernetes = access,
        }
        observed
    }
}

fn docker_running(engine: &DockerEngine) -> Result<(Vec<Running>, bool), Access> {
    let listing = engine.containers()?;
    let images = engine.images(&candidates::docker_image_ids(&listing.items))?;
    Ok((
        candidates::from_docker(&listing.items, &images),
        listing.truncated,
    ))
}

impl SectionProvider for ImageFreshness {
    fn name(&self) -> &'static str {
        SECTION
    }

    fn tier(&self) -> Tier {
        Tier::Slow
    }

    fn delivery(&self) -> Delivery {
        Delivery::OnChange {
            ignore: &[],
            refresh: REPORT_REFRESH,
        }
    }

    fn availability(&self) -> Availability {
        self.availability
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        let check = self.policy.sampling().registry_check;
        if !check.enabled {
            self.cache.clear();
            return serde_json::to_value(Report::disabled()).ok();
        }
        let started = Instant::now();
        let interval = check.interval();
        let observed = self.observe();
        self.availability = observed.engines.availability();
        let candidates = candidates::group(observed.running);
        let keys: BTreeSet<String> = candidates
            .iter()
            .map(|candidate| candidate.reference.canonical())
            .collect();
        self.cache.retain(&keys);
        refresh(
            &mut self.cache,
            &candidates,
            self.transport.as_ref(),
            interval,
            started,
        );
        let complete = observed.engines.is_conclusive() && !observed.truncated;
        serde_json::to_value(report(&self.cache, &candidates, interval, complete)).ok()
    }
}
