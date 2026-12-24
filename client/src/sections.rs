//! Pluggable top-level sections of a sample.
//!
//! A [`SectionProvider`] produces one named, optional JSON object. The registry runs every provider
//! on the tier scheduler, so a slow provider only delays its own section, and merges the objects
//! that are due into the sample as top-level fields. Each merged section carries the metadata
//! fields `tier`, `status`, `collectedAt`, `partial` (only when true) and `intervalMs`, so a
//! consumer can tell a fresh value from a stale or unknown one. The run loops never change when a
//! provider is added: they only ask the registry for the pending sections and confirm them after a
//! successful upload.
//!
//! Adding a section means implementing [`SectionProvider`] and registering it in
//! [`standard`] (or with [`Sections::register`]).

use crate::{
    capabilities::CapabilitiesSection,
    engines, hardware, host,
    policy::PolicyHandle,
    process_sample::ProcessSampler,
    scheduler::{
        Availability, Context, Grant, Handle, Provider, Reading, Registration, Scheduler,
        SectionReport, Status, Tier,
    },
    startup_items::StartupItems,
    watched_processes::{ProcessWatchList, WatchedProcesses},
    workload_sections,
};
use ring::digest::{self, Digest};
use serde_json::{Map, Value, json};
use std::{
    collections::BTreeMap,
    error::Error,
    fmt, mem,
    sync::Arc,
    time::{Duration, Instant},
};
use time::OffsetDateTime;

#[cfg(test)]
mod tests;

/// The longest section name, in characters.
pub(crate) const MAX_NAME_LEN: usize = 32;
/// The largest serialized payload of one section. Larger payloads are dropped.
pub(crate) const MAX_SECTION_BYTES: usize = 256 * 1024;
/// Top-level fields the sample already owns. A section cannot use these names.
pub(crate) const RESERVED_NAMES: [&str; 9] = [
    "at",
    "metrics",
    "sections",
    "tasks",
    "taskList",
    "backlog",
    "workloadControl",
    "sample",
    "metalFps",
];
/// The `reason` of a section that was reported and then lost its grant. The section is sent with
/// the status `denied` and only this field.
pub(crate) const REVOKED_REASON: &str = "policy";
/// Fields the registry writes into every section. A provider cannot set these.
pub(crate) const METADATA_KEYS: [&str; 5] =
    ["tier", "status", "collectedAt", "partial", "intervalMs"];

/// When a collected section goes into a sample.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Delivery {
    /// Every sample carries the section. While nothing usable exists it still appears with only
    /// its metadata, so `unknown` and `stale` stay distinguishable from a real value.
    Always,
    /// Every collection is sent once. It is repeated until an upload with it succeeded.
    PerCollection,
    /// The section is sent when it differs from the last confirmed one, ignoring the listed
    /// top-level fields, and at the latest after `refresh`.
    OnChange {
        /// Volatile top-level fields that must not count as a change, such as a report time.
        ignore: &'static [&'static str],
        /// The longest gap between two confirmed deliveries of an unchanged section.
        refresh: Duration,
    },
}

impl Delivery {
    /// The longest gap between two deliveries of a section that is collected every `collection`.
    ///
    /// This is the cadence a consumer can rely on, so it is what the section advertises as
    /// `intervalMs`. A section that waits for a change is still sent again after its refresh
    /// period, which can be much longer than the collection cadence of its tier.
    pub(crate) fn cadence(self, collection: Duration) -> Duration {
        match self {
            Self::Always | Self::PerCollection => collection,
            Self::OnChange { refresh, .. } => collection.max(refresh),
        }
    }
}

/// A source of one named section of a sample.
pub(crate) trait SectionProvider: Send + 'static {
    /// The section name, a camelCase ASCII identifier of at most [`MAX_NAME_LEN`] characters. It is
    /// unique within the registry and is not one of [`RESERVED_NAMES`].
    fn name(&self) -> &'static str;

    /// The cadence family of the provider.
    fn tier(&self) -> Tier;

    /// Whether the section is a bounded sample rather than the complete state. Consumers must not
    /// infer that something is gone because it is missing from a partial section.
    fn partial(&self) -> bool {
        false
    }

    /// When the section goes into a sample. The default sends every collection once.
    fn delivery(&self) -> Delivery {
        Delivery::PerCollection
    }

    /// What the latest [`SectionProvider::collect`] found out about the source. Read right after
    /// each collection. `Denied` and `Unsupported` make the section appear with the status
    /// `denied` or `unsupported`, even when `collect` returned `None`, so the server can tell a
    /// missing permission and a missing source from a value that is simply not there.
    fn availability(&self) -> Availability {
        Availability::Available
    }

    /// Whether a switch outside the section lets it collect right now, for example an opt-in
    /// capability of the policy. The default is [`Grant::Unconditional`].
    ///
    /// A section whose grant is [`Grant::Withheld`] collects nothing. The registry looks at the
    /// grant between ticks and collects as soon as it is given, so a freshly enabled section
    /// reports within seconds. A section that reported a value and then loses its grant is reported
    /// once as `denied` with [`REVOKED_REASON`], so a consumer stops showing the last value as
    /// current.
    fn grant(&self) -> Grant {
        Grant::Unconditional
    }

    /// Collects the section. May block; only this provider's own slot waits for it.
    ///
    /// The value must be a JSON object of at most [`MAX_SECTION_BYTES`] serialized bytes. Fields
    /// named in [`METADATA_KEYS`] are replaced by the registry. `None` means there is nothing to
    /// report right now, and the section is left out.
    fn collect(&mut self, context: &Context) -> Option<Value>;
}

/// Why a provider cannot be registered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RegisterError {
    /// The name is empty, too long or not a camelCase ASCII identifier.
    InvalidName(&'static str),
    /// The name belongs to a field the sample already owns.
    Reserved(&'static str),
    /// Another provider already uses the name.
    Duplicate(&'static str),
}

impl fmt::Display for RegisterError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidName(name) => write!(
                formatter,
                "the section name \"{name}\" must be a camelCase ASCII identifier of at most {MAX_NAME_LEN} characters"
            ),
            Self::Reserved(name) => {
                write!(
                    formatter,
                    "the section name \"{name}\" is reserved by the sample"
                )
            }
            Self::Duplicate(name) => {
                write!(formatter, "the section \"{name}\" is already registered")
            }
        }
    }
}

impl Error for RegisterError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Rejected {
    NotAnObject,
    TooLarge,
    Unserializable,
}

impl fmt::Display for Rejected {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::NotAnObject => "the value is not a JSON object",
            Self::TooLarge => "the value is larger than the section limit",
            Self::Unserializable => "the value cannot be serialized",
        })
    }
}

/// A collected section that passed validation, with the fingerprint used for change detection.
#[derive(Debug)]
pub(crate) struct Prepared {
    object: Map<String, Value>,
    digest: Digest,
}

impl Prepared {
    pub(crate) fn new(value: Value, ignore: &[&str]) -> Result<Self, Rejected> {
        let Value::Object(mut object) = value else {
            return Err(Rejected::NotAnObject);
        };
        for key in METADATA_KEYS {
            object.remove(key);
        }
        let mut context = digest::Context::new(&digest::SHA256);
        let mut size = 0usize;
        for (key, value) in &object {
            let bytes = serde_json::to_vec(value).map_err(|_| Rejected::Unserializable)?;
            size = size.saturating_add(key.len()).saturating_add(bytes.len());
            if size > MAX_SECTION_BYTES {
                return Err(Rejected::TooLarge);
            }
            if !ignore.contains(&key.as_str()) {
                context.update(key.as_bytes());
                context.update(&[0]);
                context.update(&bytes);
                context.update(&[0]);
            }
        }
        Ok(Self {
            object,
            digest: context.finish(),
        })
    }
}

impl Prepared {
    /// The fingerprint that decides whether the section changed.
    #[cfg(test)]
    pub(crate) fn fingerprint(&self) -> &[u8] {
        self.digest.as_ref()
    }
}

struct Adapter<P> {
    provider: P,
    name: &'static str,
    ignore: &'static [&'static str],
    reported: bool,
    delivered: bool,
    revoked: bool,
}

impl<P: SectionProvider> Adapter<P> {
    fn revocation(&self) -> Option<Prepared> {
        Prepared::new(json!({ "reason": REVOKED_REASON }), self.ignore).ok()
    }
}

impl<P: SectionProvider> Provider for Adapter<P> {
    type Output = Option<Prepared>;

    fn collect(&mut self, context: &Context) -> Option<Prepared> {
        if self.provider.grant() == Grant::Withheld {
            self.revoked = self.delivered;
            return self.revoked.then(|| self.revocation()).flatten();
        }
        self.revoked = false;
        let value = self.provider.collect(context)?;
        self.delivered = true;
        match Prepared::new(value, self.ignore) {
            Ok(prepared) => Some(prepared),
            Err(reason) => {
                if !self.reported {
                    self.reported = true;
                    eprintln!("the {} section was dropped: {reason}", self.name);
                }
                None
            }
        }
    }

    fn availability(&self) -> Availability {
        if self.revoked {
            Availability::Denied
        } else {
            self.provider.availability()
        }
    }

    fn grant(&self) -> Grant {
        self.provider.grant()
    }
}

#[derive(Clone, Copy, Debug)]
struct Confirmed {
    collected_at: Option<OffsetDateTime>,
    digest: Option<Digest>,
    status: Status,
    at: Instant,
}

/// What the server last accepted of one section, and the rule for sending the next one.
#[derive(Debug)]
pub(crate) struct Ledger {
    delivery: Delivery,
    confirmed: Option<Confirmed>,
}

impl Ledger {
    pub(crate) fn new(delivery: Delivery) -> Self {
        Self {
            delivery,
            confirmed: None,
        }
    }

    /// Whether a collection made at `collected_at` with fingerprint `digest` and `status` has to be
    /// sent at `now`.
    pub(crate) fn due(
        &self,
        collected_at: Option<OffsetDateTime>,
        digest: Option<&Digest>,
        status: Status,
        now: Instant,
    ) -> bool {
        let Some(confirmed) = &self.confirmed else {
            return true;
        };
        match self.delivery {
            Delivery::Always => true,
            Delivery::PerCollection => collected_at != confirmed.collected_at,
            Delivery::OnChange { refresh, .. } => {
                let changed = digest.map(AsRef::<[u8]>::as_ref)
                    != confirmed.digest.as_ref().map(AsRef::<[u8]>::as_ref);
                changed
                    || status != confirmed.status
                    || now.saturating_duration_since(confirmed.at) >= refresh
            }
        }
    }

    /// Records that the server accepted the delivery described by `stamp` at `now`.
    pub(crate) fn confirm(&mut self, stamp: &Stamp, now: Instant) {
        self.confirmed = Some(Confirmed {
            collected_at: stamp.collected_at,
            digest: stamp.digest,
            status: stamp.status,
            at: now,
        });
    }
}

/// Identifies one delivered section so it can be confirmed after the upload.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Stamp {
    index: usize,
    collected_at: Option<OffsetDateTime>,
    digest: Option<Digest>,
    status: Status,
}

/// The sections that are due for one sample.
#[derive(Debug, Default)]
pub(crate) struct Batch {
    sections: BTreeMap<&'static str, Value>,
    stamps: Vec<Stamp>,
}

impl Batch {
    /// Moves the section values out to be merged into the sample. The batch can still be confirmed.
    pub(crate) fn take_sections(&mut self) -> BTreeMap<&'static str, Value> {
        mem::take(&mut self.sections)
    }
}

struct Entry {
    name: &'static str,
    handle: Handle<Option<Prepared>>,
    ledger: Ledger,
}

impl Entry {
    /// The report with the delivery cadence of the section as `intervalMs`.
    ///
    /// The scheduler reports how often the tier collects. What a consumer needs for its freshness
    /// rule is how often the section arrives, which is longer for a section that is only sent on
    /// change and after its refresh period.
    fn advertised(&self, report: &SectionReport) -> SectionReport {
        let collection = Duration::from_millis(report.interval_ms);
        let cadence = self.ledger.delivery.cadence(collection);
        SectionReport {
            interval_ms: u64::try_from(cadence.as_millis()).unwrap_or(u64::MAX),
            ..report.clone()
        }
    }

    fn render(
        &self,
        index: usize,
        reading: &Reading<Option<Prepared>>,
        now: Instant,
    ) -> Option<(Value, Stamp)> {
        let collected_at = reading.report.collected_at;
        let status = reading.report.status;
        let blocked = matches!(status, Status::Denied | Status::Unsupported);
        let (object, digest) = match reading.value.as_deref() {
            Some(Some(prepared)) => (prepared.object.clone(), Some(prepared.digest)),
            Some(None) if blocked => (Map::new(), None),
            Some(None) => return None,
            None if self.ledger.delivery == Delivery::Always => (Map::new(), None),
            None => return None,
        };
        if !self.ledger.due(collected_at, digest.as_ref(), status, now) {
            return None;
        }
        Some((
            envelope(object, &self.advertised(&reading.report)),
            Stamp {
                index,
                collected_at,
                digest,
                status,
            },
        ))
    }
}

fn envelope(mut object: Map<String, Value>, report: &SectionReport) -> Value {
    if let Ok(Value::Object(metadata)) = serde_json::to_value(report) {
        object.extend(metadata);
    }
    Value::Object(object)
}

fn validate(name: &'static str, taken: &[Entry]) -> Result<(), RegisterError> {
    let mut characters = name.chars();
    let valid = name.len() <= MAX_NAME_LEN
        && characters.next().is_some_and(|c| c.is_ascii_lowercase())
        && characters.all(|c| c.is_ascii_alphanumeric());
    if !valid {
        return Err(RegisterError::InvalidName(name));
    }
    if RESERVED_NAMES.contains(&name) {
        return Err(RegisterError::Reserved(name));
    }
    if taken.iter().any(|entry| entry.name == name) {
        return Err(RegisterError::Duplicate(name));
    }
    Ok(())
}

/// The registered section providers of one agent run.
#[derive(Default)]
pub(crate) struct Sections {
    entries: Vec<Entry>,
}

impl Sections {
    /// An empty registry.
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Validates the provider, starts its worker on the scheduler and adds it to the registry.
    pub(crate) fn register<P: SectionProvider>(
        &mut self,
        scheduler: &Scheduler,
        provider: P,
    ) -> Result<(), RegisterError> {
        let name = provider.name();
        validate(name, &self.entries)?;
        let delivery = provider.delivery();
        let ignore = match delivery {
            Delivery::OnChange { ignore, .. } => ignore,
            Delivery::Always | Delivery::PerCollection => &[],
        };
        let mut registration = Registration::new(name, provider.tier());
        if provider.partial() {
            registration = registration.partial();
        }
        let handle = scheduler.register(
            registration,
            Adapter {
                provider,
                name,
                ignore,
                reported: false,
                delivered: false,
                revoked: false,
            },
        );
        self.entries.push(Entry {
            name,
            handle,
            ledger: Ledger::new(delivery),
        });
        Ok(())
    }

    /// The names of the registered sections in registration order.
    #[cfg(test)]
    pub(crate) fn names(&self) -> Vec<&'static str> {
        self.entries.iter().map(|entry| entry.name).collect()
    }

    /// The sections that are due for the next sample.
    pub(crate) fn pending(&self, now: Instant) -> Batch {
        let mut batch = Batch::default();
        for (index, entry) in self.entries.iter().enumerate() {
            let reading = entry.handle.read();
            if let Some((value, stamp)) = entry.render(index, &reading, now) {
                batch.sections.insert(entry.name, value);
                batch.stamps.push(stamp);
            }
        }
        batch
    }

    /// Records that the server accepted the sample that carried `batch`.
    pub(crate) fn confirm(&mut self, batch: &Batch, now: Instant) {
        for stamp in &batch.stamps {
            if let Some(entry) = self.entries.get_mut(stamp.index) {
                entry.ledger.confirm(stamp, now);
            }
        }
    }
}

/// Registers the sections every agent run reports and returns the registry.
///
/// This is the single place where a new section provider is added. `process_sample` enables the
/// background process sample of a host agent.
pub(crate) fn standard(
    scheduler: &Scheduler,
    policy: &Arc<PolicyHandle>,
    process_sample: bool,
) -> Sections {
    standard_with_engines(
        scheduler,
        policy,
        process_sample,
        Arc::new(ProcessWatchList::new()),
    )
    .0
}

/// Registers the standard sections like [`standard`] and also returns the engine reachability
/// handle, so the control channel reports the same capabilities as the samples.
pub(crate) fn standard_with_engines(
    scheduler: &Scheduler,
    policy: &Arc<PolicyHandle>,
    process_sample: bool,
    process_watches: Arc<ProcessWatchList>,
) -> (Sections, Handle<engines::Engines>) {
    let mut sections = Sections::new();
    let engines = scheduler.register(
        Registration::new(engines::SECTION, Tier::Medium),
        engines::EngineProbe,
    );
    log_registration(sections.register(
        scheduler,
        CapabilitiesSection::new(Arc::clone(policy), engines.clone()),
    ));
    if process_sample {
        log_registration(sections.register(scheduler, ProcessSampler::new(Arc::clone(policy))));
        log_registration(sections.register(
            scheduler,
            WatchedProcesses::new(Arc::clone(policy), process_watches),
        ));
    }
    hardware::register(&mut sections, scheduler, policy);
    crate::hardware_health::register(&mut sections, scheduler);
    host::register(&mut sections, scheduler, policy);
    crate::network_sections::register(&mut sections, scheduler, policy);
    log_registration(sections.register(scheduler, StartupItems::new(Arc::clone(policy))));
    workload_sections::register(&mut sections, scheduler, policy);
    (sections, engines)
}

/// Reports a provider that the registry refused, so one bad provider never stops the others.
pub(crate) fn log_registration(result: Result<(), RegisterError>) {
    if let Err(error) = result {
        eprintln!("cannot register a section: {error}");
    }
}
