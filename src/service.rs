use anyhow::{Context, Result, bail};
use std::{path::Path, process::Command};

#[cfg(unix)]
mod unix;
#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use windows::unregister as unregister_windows_startup;

#[derive(Clone, Copy)]
pub enum Action {
    Status,
    Start,
    Stop,
    Restart,
}

pub enum Manager {
    #[cfg(target_os = "macos")]
    Launchd,
    #[cfg(target_os = "linux")]
    Systemd,
    #[cfg(target_os = "linux")]
    OpenRc,
    #[cfg(target_os = "windows")]
    TaskScheduler,
}

impl Manager {
    pub fn detect() -> Result<Self> {
        if matches!(crate::platform_name(), "docker" | "kubernetes") {
            bail!(
                "Use the container restart policy or Kubernetes Deployment to manage automatic startup."
            );
        }
        #[cfg(target_os = "macos")]
        return Ok(Self::Launchd);
        #[cfg(target_os = "windows")]
        return Ok(Self::TaskScheduler);
        #[cfg(target_os = "linux")]
        {
            if Path::new("/run/systemd/system").is_dir() {
                return Ok(Self::Systemd);
            }
            if Path::new("/run/openrc").is_dir() {
                return Ok(Self::OpenRc);
            }
        }
        #[allow(unreachable_code)]
        {
            bail!(
                "Automatic startup requires launchd, Windows Task Scheduler, systemd, or OpenRC. Use nodestats run with your system's supervisor."
            );
        }
    }

    pub fn check_setup(&self) -> Result<()> {
        #[cfg(unix)]
        unix::check_setup()?;
        Ok(())
    }

    /// Registers the background agent. `allow` is applied by the Windows setup only, because the service there
    /// keeps its own state directory. Elsewhere the service reads the directory the caller already wrote.
    pub fn install(
        &self,
        state: &Path,
        audit_log_access: bool,
        allow: &[crate::access::Access],
    ) -> Result<()> {
        let executable = std::env::current_exe().context("Locating the NodeStats executable")?;
        #[cfg(unix)]
        if audit_log_access {
            bail!("The audit log access switch applies to Windows only.");
        }
        #[cfg(unix)]
        {
            let _ = allow;
            unix::install(self, &executable, state)
        }
        #[cfg(target_os = "windows")]
        return windows::install(&executable, state, audit_log_access, allow);
    }

    pub fn control(&self, action: Action) -> Result<()> {
        #[cfg(unix)]
        return unix::control(self, action);
        #[cfg(target_os = "windows")]
        return windows::control(action);
    }
}

/// Installs the service of an ESXi collector. Only systemd can run one, so everywhere else this returns `false` and
/// installs nothing.
#[cfg(target_os = "linux")]
pub fn install_esxi(unit: &str, state: &Path) -> Result<bool> {
    if !matches!(Manager::detect(), Ok(Manager::Systemd)) {
        return Ok(false);
    }
    unix::install_esxi_systemd(unit, state)?;
    Ok(true)
}

#[cfg(not(target_os = "linux"))]
pub fn install_esxi(_unit: &str, _state: &Path) -> Result<bool> {
    Ok(false)
}

fn checked(command: &mut Command, operation: &str) -> Result<()> {
    let status = command.status().with_context(|| operation.to_owned())?;
    if !status.success() {
        bail!("{operation} failed ({status}).");
    }
    Ok(())
}
