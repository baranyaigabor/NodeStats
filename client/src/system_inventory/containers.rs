//! Versions of the container engines installed on the machine.
//!
//! An engine that is not installed is simply absent. An installed one is asked for the version of
//! its daemon and, when the daemon cannot be reached, for the version of its client, and the
//! report says which of the two it is.

use crate::{
    section_command::{self, Limits},
    section_wire::bounded_text,
};
use serde::Serialize;
use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
    time::Duration,
};

const BUDGET: Duration = Duration::from_secs(8);
const MAX_OUTPUT_BYTES: usize = 16 * 1024;
const MAX_VERSION_CHARS: usize = 48;

/// Which program a version belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum EngineName {
    Containerd,
    Docker,
    Podman,
}

/// Whether the version is the one of the running daemon or of the command line client.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum VersionSource {
    Server,
    Client,
}

/// One installed engine.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Engine {
    pub name: EngineName,
    pub version: String,
    pub source: VersionSource,
}

/// The version out of `docker --version`: `Docker version 27.3.1, build ce12230`.
pub(crate) fn parse_docker_client(output: &str) -> Option<String> {
    let rest = output.trim().strip_prefix("Docker version ")?;
    version_token(rest.split(',').next()?)
}

/// The version out of `podman --version`: `podman version 4.9.3`.
pub(crate) fn parse_podman(output: &str) -> Option<String> {
    version_token(output.trim().strip_prefix("podman version ")?)
}

/// The version out of `containerd --version`:
/// `containerd containerd.io 1.7.24 88bf19b2105c8b17560993bee28a01ddc2f97182`.
pub(crate) fn parse_containerd(output: &str) -> Option<String> {
    output
        .split_whitespace()
        .skip(1)
        .find(|token| {
            token
                .trim_start_matches('v')
                .starts_with(|c: char| c.is_ascii_digit())
        })
        .and_then(version_token)
}

fn version_token(text: &str) -> Option<String> {
    let token = bounded_text(text.trim().trim_start_matches('v'), MAX_VERSION_CHARS);
    (token.starts_with(|c: char| c.is_ascii_digit()) && !token.contains(char::is_whitespace))
        .then_some(token)
}

fn run(tool: &Path, args: &[&str]) -> Option<String> {
    let outcome = section_command::run(
        tool.as_os_str(),
        args.iter().map(OsStr::new),
        Limits::new(BUDGET, MAX_OUTPUT_BYTES),
    )
    .ok()?;
    outcome
        .succeeded()
        .then(|| String::from_utf8_lossy(&outcome.stdout).into_owned())
}

/// The first of the `directories` that holds an executable called `name`.
pub(super) fn locate(name: &str, directories: &[PathBuf]) -> Option<PathBuf> {
    let file = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    directories
        .iter()
        .map(|directory| directory.join(&file))
        .find(|candidate| candidate.is_file())
}

/// The directories searched for engine binaries: the standard ones and the `PATH`.
pub(crate) fn search_directories() -> Vec<PathBuf> {
    let standard: &[&str] = if cfg!(windows) {
        &[]
    } else {
        &[
            "/usr/bin",
            "/usr/local/bin",
            "/opt/homebrew/bin",
            "/snap/bin",
            "/usr/sbin",
        ]
    };
    let mut directories: Vec<PathBuf> = standard.iter().map(PathBuf::from).collect();
    if let Some(path) = std::env::var_os("PATH") {
        directories.extend(std::env::split_paths(&path));
    }
    if let Some(files) = std::env::var_os("ProgramFiles") {
        directories.push(
            PathBuf::from(files)
                .join("Docker")
                .join("Docker")
                .join("resources")
                .join("bin"),
        );
    }
    directories.dedup();
    directories
}

fn docker(tool: &Path) -> Option<Engine> {
    if let Some(version) = run(tool, &["version", "--format", "{{.Server.Version}}"])
        .and_then(|text| version_token(&text))
    {
        return Some(Engine {
            name: EngineName::Docker,
            version,
            source: VersionSource::Server,
        });
    }
    let version = run(tool, &["--version"]).and_then(|text| parse_docker_client(&text))?;
    Some(Engine {
        name: EngineName::Docker,
        version,
        source: VersionSource::Client,
    })
}

fn client_only(name: EngineName, tool: &Path, parse: fn(&str) -> Option<String>) -> Option<Engine> {
    let version = run(tool, &["--version"]).and_then(|text| parse(&text))?;
    Some(Engine {
        name,
        version,
        source: VersionSource::Client,
    })
}

/// The installed engines whose version could be read, and the names of installed ones that could not.
pub(crate) fn read(directories: &[PathBuf]) -> (Vec<Engine>, Vec<&'static str>) {
    let mut engines = Vec::new();
    let mut failed = Vec::new();
    if let Some(tool) = locate("docker", directories) {
        match docker(&tool) {
            Some(engine) => engines.push(engine),
            None => failed.push("containerEngines.docker"),
        }
    }
    if let Some(tool) = locate("podman", directories) {
        match client_only(EngineName::Podman, &tool, parse_podman) {
            Some(engine) => engines.push(engine),
            None => failed.push("containerEngines.podman"),
        }
    }
    if let Some(tool) = locate("containerd", directories) {
        match client_only(EngineName::Containerd, &tool, parse_containerd) {
            Some(engine) => engines.push(engine),
            None => failed.push("containerEngines.containerd"),
        }
    }
    engines.sort_by_key(|engine| engine.name);
    (engines, failed)
}
