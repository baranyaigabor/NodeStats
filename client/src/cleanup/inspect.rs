//! The facts that `docker system df -v` does not print: restart policy, exit code and finish time
//! of stopped containers, and whether an image can be pulled again.
//!
//! One bounded `docker inspect` per kind answers them. The commands print only the fields read
//! here, one JSON object per line, so labels, mounts and environment are never read. A failed
//! command leaves its facts out and the inventory goes out without them.

use super::{
    docker::{self, field, rows},
    facts,
};
use crate::engine_access::{DockerEngine, short_id};
use serde_json::Value;
use std::collections::HashMap;

/// The most objects one `docker inspect` call is asked about.
pub(crate) const MAX_INSPECTED: usize = 300;
const KEEP_VALUE: &str = "keep";
const CONTAINER_FORMAT: &str = r#"{"Id":{{json .Id}},"RestartPolicy":{{json .HostConfig.RestartPolicy.Name}},"ExitCode":{{json .State.ExitCode}},"FinishedAt":{{json .State.FinishedAt}}}"#;
/// `index` instead of `.Labels`: an image whose config has no labels key makes `.Labels` a template
/// error, and one failing image fails the whole batch.
const IMAGE_FORMAT: &str = r#"{"Id":{{json .Id}},"RepoDigests":{{json .RepoDigests}},"Labels":{{with .Config}}{{with index . "Labels"}}{{json .}}{{else}}null{{end}}{{else}}null{{end}}}"#;

/// What inspecting a stopped container revealed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ContainerState {
    /// The restart policy name; `no` when the container has none.
    pub restart_policy: String,
    pub exit_code: Option<i64>,
    pub finished_at: Option<String>,
}

/// What inspecting an image revealed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ImageState {
    /// The image carries at least one registry digest.
    pub pullable: bool,
    /// The label `nodestats.cleanup=keep` is set.
    pub keep: bool,
}

/// The result of one collection's inspect calls, keyed by the short runtime id.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Inspected {
    containers: HashMap<String, ContainerState>,
    images: HashMap<String, ImageState>,
}

impl Inspected {
    pub(crate) fn container(&self, id: &str) -> Option<&ContainerState> {
        self.containers.get(&short_id(id))
    }

    pub(crate) fn image(&self, id: &str) -> Option<&ImageState> {
        self.images.get(&short_id(id))
    }
}

/// The runtime ids to inspect: stopped containers and images, at most [`MAX_INSPECTED`] of each.
/// Unused images come first, because they are the ones the inventory offers.
pub(crate) fn targets(usage: &Value) -> (Vec<String>, Vec<String>) {
    let containers = rows(usage, "Containers")
        .filter(|row| docker::is_stopped(row))
        .filter_map(|row| field(row, "ID").filter(|id| !id.is_empty()))
        .take(MAX_INSPECTED)
        .collect();
    let mut images: Vec<(bool, String)> = rows(usage, "Images")
        .filter_map(|row| {
            let id = field(row, "ID").filter(|id| !id.is_empty())?;
            Some((docker::image_in_use(row), id))
        })
        .collect();
    images.sort_by_key(|(in_use, _)| *in_use);
    let mut ids: Vec<String> = Vec::new();
    for (_, id) in images {
        if ids.len() == MAX_INSPECTED {
            break;
        }
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    (containers, ids)
}

fn lines(text: &str) -> impl Iterator<Item = Value> + '_ {
    text.lines()
        .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
}

/// Parses the output of the container inspect command.
pub(crate) fn parse_containers(text: &str) -> HashMap<String, ContainerState> {
    lines(text)
        .filter_map(|item| {
            let id = short_id(item["Id"].as_str()?);
            if id.is_empty() {
                return None;
            }
            let policy = item["RestartPolicy"].as_str().unwrap_or_default();
            let state = ContainerState {
                restart_policy: if policy.is_empty() { "no" } else { policy }.to_owned(),
                exit_code: item["ExitCode"].as_i64(),
                finished_at: item["FinishedAt"].as_str().and_then(facts::whole_seconds),
            };
            Some((id, state))
        })
        .collect()
}

/// Parses the output of the image inspect command.
pub(crate) fn parse_images(text: &str) -> HashMap<String, ImageState> {
    lines(text)
        .filter_map(|item| {
            let id = short_id(item["Id"].as_str()?);
            if id.is_empty() {
                return None;
            }
            let state = ImageState {
                pullable: item["RepoDigests"]
                    .as_array()
                    .is_some_and(|digests| !digests.is_empty()),
                keep: item["Labels"][docker::KEEP_LABEL].as_str() == Some(KEEP_VALUE),
            };
            Some((id, state))
        })
        .collect()
}

fn inspect(engine: &DockerEngine, head: &[&str], format: &str, ids: &[String]) -> Option<String> {
    if ids.is_empty() {
        return None;
    }
    let mut args = head.to_vec();
    args.extend(["--format", format]);
    args.extend(ids.iter().map(String::as_str));
    engine.run_heavy(&args).ok()
}

/// Inspects the stopped containers and the images of a disk usage document. A call that fails
/// contributes nothing.
pub(crate) fn read(engine: &DockerEngine, usage: &Value) -> Inspected {
    let (containers, images) = targets(usage);
    Inspected {
        containers: inspect(
            engine,
            &["inspect", "--type", "container"],
            CONTAINER_FORMAT,
            &containers,
        )
        .map(|text| parse_containers(&text))
        .unwrap_or_default(),
        images: inspect(engine, &["image", "inspect"], IMAGE_FORMAT, &images)
            .map(|text| parse_images(&text))
            .unwrap_or_default(),
    }
}

#[cfg(test)]
impl Inspected {
    /// The inspected state of the fixtures, from the text the inspect commands print.
    pub(crate) fn from_output(containers: &str, images: &str) -> Self {
        Self {
            containers: parse_containers(containers),
            images: parse_images(images),
        }
    }
}
