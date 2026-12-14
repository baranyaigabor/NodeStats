//! Cleanup candidates from `docker system df -v`.

use super::model::{Resource, ResourceKind};
use crate::engine_access::{
    Access, COMPOSE_PROJECT_LABEL, DockerEngine, Engine, LOCAL_CLUSTER, NO_NAMESPACE, bounded,
    docker_container_id, object_id,
};
use serde_json::Value;

const MAX_NAME_CHARS: usize = 200;
const NONE_PLACEHOLDER: &str = "<none>";
const STOPPED_STATES: [&str; 3] = ["exited", "created", "dead"];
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

fn field(row: &Value, key: &str) -> Option<String> {
    match &row[key] {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

fn rows<'a>(usage: &'a Value, group: &str) -> impl Iterator<Item = &'a Value> {
    usage[group].as_array().into_iter().flatten()
}

fn is_in_use(count: Option<String>) -> bool {
    count
        .and_then(|count| count.parse::<u64>().ok())
        .is_none_or(|count| count > 0)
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

fn image(row: &Value) -> Option<Resource> {
    let id = field(row, "ID").filter(|id| !id.is_empty())?;
    let repository = field(row, "Repository").unwrap_or_default();
    let tag = field(row, "Tag").unwrap_or_default();
    let tagged = ![repository.as_str(), tag.as_str()]
        .iter()
        .any(|part| part.is_empty() || *part == NONE_PLACEHOLDER);
    let mut resource = if tagged {
        let name = format!("{repository}:{tag}");
        resource(
            ResourceKind::Image,
            local_id(ResourceKind::Image, &name),
            &name,
            id,
        )
    } else {
        let name = id.trim_start_matches("sha256:").to_owned();
        let identifier = local_id(ResourceKind::DanglingLayer, &name);
        resource(ResourceKind::DanglingLayer, identifier, &name, id)
    };
    resource.estimated_bytes = field(row, "UniqueSize").and_then(|size| parse_size(&size));
    resource.in_use = is_in_use(field(row, "Containers"));
    Some(resource)
}

fn volume(row: &Value) -> Option<Resource> {
    let name = field(row, "Name").filter(|name| !name.is_empty())?;
    let mut resource = resource(
        ResourceKind::Volume,
        local_id(ResourceKind::Volume, &name),
        &name,
        name.clone(),
    );
    resource.estimated_bytes = field(row, "Size").and_then(|size| parse_size(&size));
    resource.in_use = is_in_use(field(row, "Links"));
    Some(resource)
}

fn compose_project(labels: &str) -> Option<&str> {
    let prefix = format!("{COMPOSE_PROJECT_LABEL}=");
    labels
        .split(',')
        .find_map(|label| label.strip_prefix(prefix.as_str()))
        .filter(|project| !project.is_empty())
}

fn stopped_container(row: &Value) -> Option<Resource> {
    let state = field(row, "State")?;
    if !STOPPED_STATES.contains(&state.as_str()) {
        return None;
    }
    let id = field(row, "ID").filter(|id| !id.is_empty())?;
    let names = field(row, "Names")?;
    let name = names.split(',').next()?.trim_start_matches('/').to_owned();
    if name.is_empty() {
        return None;
    }
    let labels = field(row, "Labels").unwrap_or_default();
    let project = compose_project(&labels).unwrap_or(NO_NAMESPACE);
    let mut resource = resource(
        ResourceKind::StoppedContainer,
        docker_container_id(project, &name),
        &name,
        id,
    );
    resource.estimated_bytes = field(row, "Size").and_then(|size| parse_size(&size));
    Some(resource)
}

fn build_cache(row: &Value) -> Option<Resource> {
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
    Some(resource)
}

/// Every cleanup candidate of a `docker system df -v --format json` document.
///
/// Records that hold no space (empty build cache entries) are left out. An unparsable in-use
/// count or flag counts as in use, so an unclear entry is never offered as removable.
pub(crate) fn resources(usage: &Value) -> Vec<Resource> {
    let mut found = Vec::new();
    found.extend(rows(usage, "Images").filter_map(image));
    found.extend(rows(usage, "Volumes").filter_map(volume));
    found.extend(rows(usage, "Containers").filter_map(stopped_container));
    found.extend(rows(usage, "BuildCache").filter_map(build_cache));
    found
}

/// Reads the disk usage document of the Docker daemon. The command may walk the layers, so it runs
/// with the heavy timeout.
pub(crate) fn read_usage(engine: &DockerEngine) -> Result<Value, Access> {
    let text = engine.run_heavy(&["system", "df", "-v", "--format", "json"])?;
    serde_json::from_str(&text).map_err(|_| Access::Unknown)
}
