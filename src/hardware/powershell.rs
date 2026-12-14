//! A bounded way to run a read-only Windows PowerShell query that prints JSON.

use crate::platform::probe_runtime;
use std::time::Duration;

const SYSTEM_ROOT_FALLBACK: &str = "C:\\Windows";
const POWERSHELL_RELATIVE_PATH: &str = "System32\\WindowsPowerShell\\v1.0\\powershell.exe";

/// Runs `script` in the Windows PowerShell of the system directory and returns its output.
///
/// The executable is resolved from `SystemRoot`, never from `PATH`. The call is killed after
/// `timeout` and its output is bounded by the platform probe. `None` means the script did not
/// finish cleanly in time.
pub(crate) fn run_json(script: &str, timeout: Duration) -> Option<Vec<u8>> {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| SYSTEM_ROOT_FALLBACK.into());
    let executable = format!("{root}\\{POWERSHELL_RELATIVE_PATH}");
    probe_runtime(
        &executable,
        &["-NoProfile", "-NonInteractive", "-Command", script],
        timeout,
        false,
    )
}
