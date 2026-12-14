//! Reads the sources of the CPU model on a Linux machine.

use super::{Sources, resolve};
use crate::section_command::{self, Limits};
use crate::system_inventory::containers;
use std::{
    ffi::OsStr,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

const LSCPU_BUDGET: Duration = Duration::from_secs(4);
const LSCPU_MAX_BYTES: usize = 128 * 1024;
const CPUINFO: &str = "/proc/cpuinfo";
const CPUINFO_MAX_BYTES: u64 = 512 * 1024;
const DEVICE_TREE_MODELS: [&str; 2] = [
    "/proc/device-tree/model",
    "/sys/firmware/devicetree/base/model",
];
const DEVICE_TREE_MAX_BYTES: u64 = 1024;

/// The CPU model of this machine, or `None` when no source names it.
pub(in crate::system_inventory) fn read(directories: &[PathBuf]) -> Option<String> {
    resolve(&Sources {
        lscpu_json: containers::locate("lscpu", directories).and_then(|tool| lscpu(&tool)),
        cpuinfo: read_text(Path::new(CPUINFO), CPUINFO_MAX_BYTES),
        device_tree_model: DEVICE_TREE_MODELS
            .iter()
            .find_map(|path| read_text(Path::new(path), DEVICE_TREE_MAX_BYTES)),
    })
}

fn lscpu(tool: &Path) -> Option<String> {
    let outcome = section_command::run(
        tool.as_os_str(),
        [OsStr::new("--json")],
        Limits::new(LSCPU_BUDGET, LSCPU_MAX_BYTES),
    )
    .ok()?;
    outcome
        .succeeded()
        .then(|| String::from_utf8_lossy(&outcome.stdout).into_owned())
}

fn read_text(path: &Path, limit: u64) -> Option<String> {
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(limit)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}
