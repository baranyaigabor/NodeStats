//! Cleanup candidates from `docker system df -v`.

use super::{
    facts::{self, Observations},
    inspect::Inspected,
    model::{ProjectFacts, RepositoryFacts, Resource, ResourceKind},
};
use crate::engine_access::{
    Access, COMPOSE_PROJECT_LABEL, DockerEngine, Engine, LOCAL_CLUSTER, NO_NAMESPACE, bounded,
    object_id,
};
use serde_json::Value;

const MAX_NAME_CHARS: usize = 200;
const NONE_PLACEHOLDER: &str = "<none>";
pub(super) const STOPPED_STATES: [&str; 3] = ["exited", "created", "dead"];
/// The label that names the compose service of a container.
pub(super) const COMPOSE_SERVICE_LABEL: &str = "com.docker.compose.service";
/// The label that protects an object from cleanup when set to `keep`.
pub(super) const KEEP_LABEL: &str = "nodestats.cleanup";
/// The value of [`KEEP_LABEL`] that protects an object from removal.
pub(super) const KEEP_VALUE: &str = "keep";
/// The refusal message returned when an object carries `nodestats.cleanup=keep`.
pub(super) const KEEP_REASON: &str = "protected by the label nodestats.cleanup=keep";
const SIZE_UNITS: [(&str, f64); 6] = [
    ("B", 1.0),
    ("kB", 1e3),
    ("MB", 1e6),
    ("GB", 1e9),
    ("TB", 1e12),
    ("PB", 1e15),
];

/// Parses the decimal sizes Docker prints, such as `21.27kB` or `1.001GB`. The result is an
/// estimate: Docker rounds what it prints.
pub(crate) fn parse_size(text: &str) -> Option<u64> {
    let token = text.split_whitespace().next()?;
    let split = token.find(|character: char| !(character.is_ascii_digit() || character == '.'))?;
    let (number, unit) = token.split_at(split);
    let amount: f64 = number.parse().ok()?;
    let factor = SIZE_UNITS
        .iter()
        .find(|(name, _)| *name == unit)
        .map(|(_, factor)| *factor)?;
    let bytes = (amount * factor).round();
    (bytes.is_finite() && bytes >= 0.0 && bytes < u64::MAX as f64).then_some(bytes as u64)
}

pub(super) fn field(row: &Value, key: &str) -> Option<String> {
    match &row[key] {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

pub(super) fn rows<'a>(usage: &'a Value, group: &str) -> impl Iterator<Item = &'a Value> {
    usage[group].as_array().into_iter().flatten()
}

fn is_in_use(count: Option<String>) -> bool {
    count
        .and_then(|count| count.parse::<u64>().ok())
        .is_none_or(|count| count > 0)
}

/// Whether a container count of an image row says a container holds the image.
pub(super) fn image_in_use(row: &Value) -> bool {
    is_in_use(field(row, "Containers"))
}

/// Whether a container row is not running.
pub(super) fn is_stopped(row: &Value) -> bool {
    field(row, "State").is_some_and(|state| STOPPED_STATES.contains(&state.as_str()))
}

/// The repository and tag of an image row that has both.
pub(super) fn tagged_reference(row: &Value) -> Option<(String, String)> {
    let repository = field(row, "Repository").unwrap_or_default();
    let tag = field(row, "Tag").unwrap_or_default();
    let tagged = ![repository.as_str(), tag.as_str()]
        .iter()
        .any(|part| part.is_empty() || *part == NONE_PLACEHOLDER);
    tagged.then_some((repository, tag))
}

fn resource(kind: ResourceKind, id: String, name: &str, instance: String) -> Resource {
    Resource {
        id,
        kind,
        engine: Engine::Docker.name(),
        name: bounded(name, MAX_NAME_CHARS),
        instance,
        estimated_bytes: None,
        in_use: false,
        executable: kind.executable(),
        facts: None,
    }
}

fn local_id(kind: ResourceKind, name: &str) -> String {
    object_id(
        Engine::Docker,
        LOCAL_CLUSTER,
        NO_NAMESPACE,
        kind.segment(),
        name,
    )
}

fn image(row: &Value, observed: Option<&Observations>) -> Option<Resource> {
    let id = field(row, "ID").filter(|id| !id.is_empty())?;
    let mut resource = match tagged_reference(row) {
        Some((repository, tag)) => {
            let name = format!("{repository}:{tag}");
            resource(
                ResourceKind::Image,
                local_id(ResourceKind::Image, &name),
                &name,
                id,
            )
        }
        None => {
            let name = id.trim_start_matches("sha256:").to_owned();
            let identifier = local_id(ResourceKind::DanglingLayer, &name);
            resource(ResourceKind::DanglingLayer, identifier, &name, id)
        }
    };
    resource.estimated_bytes = field(row, "UniqueSize").and_then(|size| parse_size(&size));
    resource.in_use = image_in_use(row);
    resource.facts = observed.map(|observed| observed.image(row));
    Some(resource)
}

fn volume(row: &Value, observed: Option<&Observations>) -> Option<Resource> {
    let name = field(row, "Name").filter(|name| !name.is_empty())?;
    let mut resource = resource(
        ResourceKind::Volume,
        local_id(ResourceKind::Volume, &name),
        &name,
        name.clone(),
    );
    resource.estimated_bytes = field(row, "Size").and_then(|size| parse_size(&size));
    resource.in_use = is_in_use(field(row, "Links"));
    resource.facts = observed.map(|observed| observed.volume(row));
    Some(resource)
}

/// The value of one label of a comma separated `key=value` list. An empty value is no value.
pub(super) fn label<'a>(labels: &'a str, key: &str) -> Option<&'a str> {
    labels
        .split(',')
        .filter_map(|entry| entry.split_once('='))
        .find_map(|(name, value)| (name == key).then_some(value))
        .filter(|value| !value.is_empty())
}

fn stopped_container(row: &Value, observed: Option<&Observations>) -> Option<Resource> {
    if !is_stopped(row) {
        return None;
    }
    let id = field(row, "ID").filter(|id| !id.is_empty())?;
    let names = field(row, "Names")?;
    let name = names.split(',').next()?.trim_start_matches('/').to_owned();
    if name.is_empty() {
        return None;
    }
    let labels = field(row, "Labels").unwrap_or_default();
    let project = label(&labels, COMPOSE_PROJECT_LABEL).unwrap_or(NO_NAMESPACE);
    let mut resource = resource(
        ResourceKind::StoppedContainer,
        super::model::container_id(project, &name),
        &name,
        id,
    );
    resource.estimated_bytes = field(row, "Size").and_then(|size| parse_size(&size));
    resource.facts = observed.map(|observed| observed.container(row));
    Some(resource)
}

fn build_cache(row: &Value, observed: Option<&Observations>) -> Option<Resource> {
    let id = field(row, "ID").filter(|id| !id.is_empty())?;
    let bytes = field(row, "Size").and_then(|size| parse_size(&size))?;
    if bytes == 0 {
        return None;
    }
    let description = field(row, "Description").filter(|text| !text.trim().is_empty());
    let mut resource = resource(
        ResourceKind::BuildCache,
        local_id(ResourceKind::BuildCache, &id),
        &id,
        id.clone(),
    );
    if let Some(description) = description {
        resource.name = bounded(description.trim(), MAX_NAME_CHARS);
    }
    resource.estimated_bytes = Some(bytes);
    resource.in_use = field(row, "InUse").is_none_or(|flag| flag != "false");
    resource.facts = observed.map(|_| facts::build_cache(row));
    Some(resource)
}

fn collect(usage: &Value, observed: Option<&Observations>) -> Vec<Resource> {
    let mut found = Vec::new();
    found.extend(rows(usage, "Images").filter_map(|row| image(row, observed)));
    found.extend(rows(usage, "Volumes").filter_map(|row| volume(row, observed)));
    found.extend(rows(usage, "Containers").filter_map(|row| stopped_container(row, observed)));
    found.extend(rows(usage, "BuildCache").filter_map(|row| build_cache(row, observed)));
    found
}

/// Every cleanup candidate of a `docker system df -v --format json` document, without facts.
///
/// Records that hold no space (empty build cache entries) are left out. An unparsable in-use
/// count or flag counts as in use, so an unclear entry is never offered as removable.
#[cfg(test)]
pub(crate) fn resources(usage: &Value) -> Vec<Resource> {
    collect(usage, None)
}

/// The Docker part of the inventory: the candidates with their facts, the compose projects and the
/// image repositories.
pub(crate) struct Inventory {
    pub resources: Vec<Resource>,
    pub projects: Vec<ProjectFacts>,
    pub repositories: Vec<RepositoryFacts>,
}

/// Like [`resources`], with the facts of every candidate. The candidates, their ids, order and
/// use flags are the same; the facts only add to them.
pub(crate) fn inventory(usage: &Value, inspected: &Inspected) -> Inventory {
    let observed = Observations::new(usage, inspected);
    Inventory {
        resources: collect(usage, Some(&observed)),
        projects: observed.projects(),
        repositories: observed.repositories(usage),
    }
}

/// Reads the disk usage document of the Docker daemon. The command may walk the layers, so it runs
/// with the heavy timeout.
pub(crate) fn read_usage(engine: &DockerEngine) -> Result<Value, Access> {
    let text = engine.run_heavy(&["system", "df", "-v", "--format", "json"])?;
    serde_json::from_str(&text).map_err(|_| Access::Unknown)
}
