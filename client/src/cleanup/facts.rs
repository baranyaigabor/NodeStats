//! Facts about the Docker objects of a disk usage document: who holds an image or volume, the
//! compose projects, the image repositories, and the timestamps in canonical form.
//!
//! Everything here is derived from the one `docker system df -v` read; only restart policy, exit
//! code, finish time and registry digests come from [`Inspected`].

use super::{
    docker::{
        COMPOSE_SERVICE_LABEL, KEEP_LABEL, field, is_stopped, label, parse_size, rows,
        tagged_reference,
    },
    inspect::Inspected,
    model::{Facts, ProjectFacts, RepositoryFacts},
};
use crate::engine_access::{COMPOSE_PROJECT_LABEL, NO_NAMESPACE, bounded, short_id, timestamp};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

/// The most holders listed in `usedBy`.
pub(crate) const MAX_USED_BY: usize = 8;
/// The most projects and repositories in one report.
pub(crate) const MAX_GROUPS: usize = 100;
const MAX_RUNNING_TAGS: usize = 32;
const MAX_REPOSITORY_CHARS: usize = 300;
const MAX_TAG_CHARS: usize = 200;
const MAX_LABEL_CHARS: usize = 200;
const MAX_POLICY_CHARS: usize = 32;
const MAX_DRIVER_CHARS: usize = 64;
const KEEP_VALUE: &str = "keep";
const LATEST_TAG: &str = "latest";
const FULL_ID_CHARS: usize = 64;
const SHORT_ID_CHARS: usize = 12;
const OFFSET_CHARS: usize = 5;

/// Turns the time Docker prints (`2026-12-14 01:11:49.990310256 +0000 UTC`) into RFC 3339 with
/// whole seconds. An unset or unreadable time is `None`.
pub(crate) fn docker_time(text: &str) -> Option<String> {
    let mut parts = text.split_whitespace();
    let (date, clock, offset) = (parts.next()?, parts.next()?, parts.next()?);
    let clock = clock.split('.').next()?;
    let sign = offset
        .chars()
        .next()
        .filter(|sign| matches!(sign, '+' | '-'))?;
    if offset.len() != OFFSET_CHARS || !offset.is_ascii() {
        return None;
    }
    let canonical = format!("{date}T{clock}{sign}{}:{}", &offset[1..3], &offset[3..]);
    whole_seconds(&canonical)
}

/// An RFC 3339 time of a runtime, cut to whole seconds, or `None` when it is unset or unreadable.
pub(crate) fn whole_seconds(text: &str) -> Option<String> {
    let parsed = OffsetDateTime::parse(text, &Rfc3339).ok()?;
    let parsed = parsed.replace_nanosecond(0).ok()?;
    timestamp(&parsed.format(&Rfc3339).ok()?)
}

/// Splits an image reference into repository and tag. A reference without tag and digest means
/// `latest`; a digest reference has no tag. `None` for the ids Docker prints in place of a name.
pub(crate) fn split_reference(reference: &str) -> Option<(String, Option<String>)> {
    let name = reference.split('@').next().unwrap_or_default();
    let digest = name.len() != reference.len();
    if name.is_empty() || is_image_id(name) {
        return None;
    }
    let slash = name.rfind('/').map_or(0, |index| index + 1);
    match name[slash..].rfind(':') {
        Some(colon) => {
            let (repository, tag) = name.split_at(slash + colon);
            Some((repository.to_owned(), Some(tag[1..].to_owned())))
        }
        None if digest => Some((name.to_owned(), None)),
        None => Some((name.to_owned(), Some(LATEST_TAG.to_owned()))),
    }
}

fn is_image_id(text: &str) -> bool {
    let hex = text.strip_prefix("sha256:").unwrap_or(text);
    matches!(hex.len(), SHORT_ID_CHARS | FULL_ID_CHARS)
        && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// The key an image is looked up by: its normalized reference, or the short id when the
/// container was created from an id.
fn reference_key(reference: &str) -> String {
    if let Some((_, digest)) = reference.split_once('@') {
        return format!("{DIGEST_KEY}{digest}");
    }
    match split_reference(reference) {
        Some((repository, Some(tag))) => format!("ref:{repository}:{tag}"),
        Some((repository, None)) => format!("ref:{repository}"),
        None => id_key(reference),
    }
}

fn id_key(id: &str) -> String {
    format!("id:{}", short_id(id))
}

/// The key of a registry digest (`sha256:…`), which a container created from `repo@sha256:…` names.
const DIGEST_KEY: &str = "digest:";

/// Whether a volume name is an anonymous id.
pub(crate) fn is_anonymous(name: &str) -> bool {
    name.len() == FULL_ID_CHARS && name.bytes().all(|byte| byte.is_ascii_hexdigit())
}

struct Holder {
    id: String,
    running: bool,
}

/// Every container of the document with the images and volumes it holds.
pub(crate) struct Observations<'a> {
    inspected: &'a Inspected,
    known: bool,
    holders: Vec<Holder>,
    by_image: HashMap<String, Vec<usize>>,
    by_volume: HashMap<String, Vec<usize>>,
    projects: BTreeMap<String, (u32, u32)>,
}

impl<'a> Observations<'a> {
    pub(crate) fn new(usage: &Value, inspected: &'a Inspected) -> Self {
        let mut observed = Self {
            inspected,
            known: usage["Containers"].is_array(),
            holders: Vec::new(),
            by_image: HashMap::new(),
            by_volume: HashMap::new(),
            projects: BTreeMap::new(),
        };
        for row in rows(usage, "Containers") {
            observed.add_container(row);
        }
        observed
    }

    fn add_container(&mut self, row: &Value) {
        let Some(name) = field(row, "Names")
            .and_then(|names| names.split(',').next().map(str::to_owned))
            .map(|name| name.trim_start_matches('/').to_owned())
            .filter(|name| !name.is_empty())
        else {
            return;
        };
        let labels = field(row, "Labels").unwrap_or_default();
        let project = label(&labels, COMPOSE_PROJECT_LABEL);
        let running = !is_stopped(row);
        let index = self.holders.len();
        self.holders.push(Holder {
            id: super::model::container_id(project.unwrap_or(NO_NAMESPACE), &name),
            running,
        });
        if let Some(image) = field(row, "Image") {
            self.by_image
                .entry(reference_key(&image))
                .or_default()
                .push(index);
        }
        for mount in field(row, "Mounts").unwrap_or_default().split(',') {
            let mount = mount.trim();
            if !mount.is_empty() {
                self.by_volume
                    .entry(mount.to_owned())
                    .or_default()
                    .push(index);
            }
        }
        if let Some(project) = project {
            let counts = self.projects.entry(project.to_owned()).or_default();
            if running {
                counts.0 += 1;
            } else {
                counts.1 += 1;
            }
        }
    }

    fn holding<'k>(&self, groups: impl IntoIterator<Item = &'k String>) -> (Vec<String>, u32) {
        let indexes: BTreeSet<usize> = groups
            .into_iter()
            .filter_map(|key| self.by_image.get(key).or_else(|| self.by_volume.get(key)))
            .flatten()
            .copied()
            .collect();
        let running = indexes
            .iter()
            .filter(|index| self.holders[**index].running)
            .count();
        let mut used_by: Vec<String> = indexes
            .iter()
            .map(|index| self.holders[*index].id.clone())
            .collect();
        used_by.sort();
        used_by.truncate(MAX_USED_BY);
        (used_by, u32::try_from(running).unwrap_or(u32::MAX))
    }

    fn set_holders(&self, facts: &mut Facts, keys: &[String]) {
        if self.known {
            let (used_by, running) = self.holding(keys);
            facts.used_by = Some(used_by);
            facts.used_by_running = Some(running);
        }
    }

    /// The facts of an image row, tagged or dangling.
    pub(crate) fn image(&self, row: &Value) -> Facts {
        let id = field(row, "ID").unwrap_or_default();
        let inspected = self.inspected.image(&id);
        let reference = tagged_reference(row);
        let mut keys = vec![id_key(&id)];
        if let Some(digest) = field(row, "Digest").filter(|digest| digest.starts_with("sha256:")) {
            keys.push(format!("{DIGEST_KEY}{digest}"));
        }
        let mut facts = Facts {
            created_at: field(row, "CreatedAt").and_then(|time| docker_time(&time)),
            pullable: inspected.map(|image| image.pullable).or_else(|| {
                field(row, "Digest")
                    .is_some_and(|digest| digest.starts_with("sha256:"))
                    .then_some(true)
            }),
            keep: inspected.is_some_and(|image| image.keep).then_some(true),
            ..Facts::default()
        };
        if let Some((repository, tag)) = reference {
            keys.push(reference_key(&format!("{repository}:{tag}")));
            facts.repository = Some(bounded(&repository, MAX_REPOSITORY_CHARS));
            facts.tag = Some(bounded(&tag, MAX_TAG_CHARS));
        }
        self.set_holders(&mut facts, &keys);
        facts
    }

    /// The facts of a volume row.
    pub(crate) fn volume(&self, row: &Value) -> Facts {
        let name = field(row, "Name").unwrap_or_default();
        let labels = field(row, "Labels").unwrap_or_default();
        let mut facts = Facts {
            compose_project: label(&labels, COMPOSE_PROJECT_LABEL)
                .map(|project| bounded(project, MAX_LABEL_CHARS)),
            driver: field(row, "Driver")
                .filter(|driver| !driver.is_empty())
                .map(|driver| bounded(&driver, MAX_DRIVER_CHARS)),
            anonymous: Some(is_anonymous(&name)),
            keep: keeps(&labels),
            ..Facts::default()
        };
        self.set_holders(&mut facts, &[name]);
        facts
    }

    /// The facts of a stopped container row.
    pub(crate) fn container(&self, row: &Value) -> Facts {
        let labels = field(row, "Labels").unwrap_or_default();
        let image = field(row, "Image").filter(|image| !image.is_empty());
        let reference = image.as_deref().and_then(split_reference);
        let state = field(row, "ID").and_then(|id| self.inspected.container(&id));
        Facts {
            created_at: field(row, "CreatedAt").and_then(|time| docker_time(&time)),
            image: image.map(|image| bounded(&image, MAX_REPOSITORY_CHARS)),
            repository: reference
                .as_ref()
                .map(|(repository, _)| bounded(repository, MAX_REPOSITORY_CHARS)),
            tag: reference
                .and_then(|(_, tag)| tag)
                .map(|tag| bounded(&tag, MAX_TAG_CHARS)),
            compose_project: label(&labels, COMPOSE_PROJECT_LABEL)
                .map(|project| bounded(project, MAX_LABEL_CHARS)),
            compose_service: label(&labels, COMPOSE_SERVICE_LABEL)
                .map(|service| bounded(service, MAX_LABEL_CHARS)),
            keep: keeps(&labels),
            writable_bytes: field(row, "Size").and_then(|size| parse_size(&size)),
            restart_policy: state.map(|state| bounded(&state.restart_policy, MAX_POLICY_CHARS)),
            exit_code: state.and_then(|state| state.exit_code),
            finished_at: state.and_then(|state| state.finished_at.clone()),
            ..Facts::default()
        }
    }

    /// The compose projects with their running and stopped containers, the busiest first.
    pub(crate) fn projects(&self) -> Vec<ProjectFacts> {
        let mut projects: Vec<ProjectFacts> = self
            .projects
            .iter()
            .map(|(name, (running, stopped))| ProjectFacts {
                name: bounded(name, MAX_LABEL_CHARS),
                running: *running,
                stopped: *stopped,
            })
            .collect();
        projects.sort_by(|left, right| {
            right
                .running
                .cmp(&left.running)
                .then_with(|| right.stopped.cmp(&left.stopped))
                .then_with(|| left.name.cmp(&right.name))
        });
        projects.truncate(MAX_GROUPS);
        projects
    }

    /// The image repositories with the tags running containers use and the newest tag, those with
    /// running tags first.
    pub(crate) fn repositories(&self, usage: &Value) -> Vec<RepositoryFacts> {
        #[derive(Default)]
        struct Group {
            running: BTreeSet<String>,
            newest: Option<(OffsetDateTime, String)>,
        }
        let mut groups: BTreeMap<String, Group> = BTreeMap::new();
        for row in rows(usage, "Images") {
            let Some((repository, tag)) = tagged_reference(row) else {
                continue;
            };
            let group = groups.entry(repository.clone()).or_default();
            let id = field(row, "ID").unwrap_or_default();
            let keys = [id_key(&id), reference_key(&format!("{repository}:{tag}"))];
            if self.known && self.holding(&keys).1 > 0 {
                group.running.insert(bounded(&tag, MAX_TAG_CHARS));
            }
            let created = field(row, "CreatedAt")
                .and_then(|time| docker_time(&time))
                .and_then(|time| OffsetDateTime::parse(&time, &Rfc3339).ok());
            if let Some(created) = created {
                let candidate = (created, bounded(&tag, MAX_TAG_CHARS));
                if group.newest.as_ref().is_none_or(|best| candidate > *best) {
                    group.newest = Some(candidate);
                }
            }
        }
        let mut repositories: Vec<RepositoryFacts> = groups
            .into_iter()
            .map(|(name, group)| RepositoryFacts {
                name: bounded(&name, MAX_REPOSITORY_CHARS),
                running_tags: group.running.into_iter().take(MAX_RUNNING_TAGS).collect(),
                newest_tag: group.newest.map(|(_, tag)| tag),
            })
            .collect();
        repositories.sort_by_key(|repository| repository.running_tags.is_empty());
        repositories.truncate(MAX_GROUPS);
        repositories
    }
}

/// The facts of a build cache record.
pub(crate) fn build_cache(row: &Value) -> Facts {
    Facts {
        created_at: field(row, "CreatedAt").and_then(|time| docker_time(&time)),
        last_used_at: field(row, "LastUsedAt").and_then(|time| docker_time(&time)),
        usage_count: field(row, "UsageCount").and_then(|count| count.parse().ok()),
        ..Facts::default()
    }
}

fn keeps(labels: &str) -> Option<bool> {
    (label(labels, KEEP_LABEL) == Some(KEEP_VALUE)).then_some(true)
}
