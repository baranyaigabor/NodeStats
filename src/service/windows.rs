use super::{Action, checked};
use crate::access::{self, Access};
use anyhow::{Context, Result};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::{
    env,
    path::{Path, PathBuf},
    process::Command,
};

fn system_tool(relative: &str) -> Result<PathBuf> {
    Ok(
        PathBuf::from(env::var_os("SystemRoot").context("Missing the Windows system directory")?)
            .join("System32")
            .join(relative),
    )
}

fn literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn path_literal(path: &Path) -> Result<String> {
    Ok(literal(path.to_str().context(
        "Use a Unicode path for the NodeStats installation",
    )?))
}

fn encoded(script: &str) -> String {
    let utf16: Vec<_> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    STANDARD.encode(utf16)
}

/// The command that starts `script` in an elevated PowerShell and passes its exit code on.
///
/// The script travels as one encoded argument of the elevated process. The launcher itself is
/// handed to `-Command` as plain text, because encoding it a second time would multiply the size
/// of the script by more than seven and push a script of five kilobytes over the command line
/// limit.
fn launcher(powershell: &Path, script: &str) -> Result<String> {
    Ok(format!(
        "$ErrorActionPreference = 'Stop'; try {{ \
          $child = Start-Process -FilePath {} -Verb RunAs -WindowStyle Hidden -Wait -PassThru \
          -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','{}'; \
          exit $child.ExitCode \
          }} catch {{ Write-Error $_; exit 1 }}",
        path_literal(powershell)?,
        encoded(script)
    ))
}

fn elevate(script: &str, operation: &str) -> Result<()> {
    let powershell = system_tool(r"WindowsPowerShell\v1.0\powershell.exe")?;
    checked(
        Command::new(&powershell).args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &launcher(&powershell, script)?,
        ]),
        operation,
    )
}

/// The setup script with the paths and the switches it needs written in front of it.
///
/// `audit_log_access` makes the script add the service account to the Event Log Readers group. `allow` is
/// what the service may do, applied to its own configuration when it has none yet.
fn setup_script(
    executable: &Path,
    state: &Path,
    audit_log_access: bool,
    allow: &[Access],
) -> Result<String> {
    Ok(format!(
        "$sourceBinary = {}\n$sourceIdentity = {}\n$sourceAccess = {}\n$auditLogAccess = ${}\n$allow = {}\n{}",
        path_literal(executable)?,
        path_literal(&state.join("identity.json"))?,
        path_literal(&state.join("cloudflare-access.json"))?,
        audit_log_access,
        literal(&access::joined(allow)),
        include_str!("windows-setup.ps1"),
    ))
}

/// Where the elevated setup leaves its words about the access choice. Every account may read it.
fn access_report() -> Option<PathBuf> {
    Some(
        PathBuf::from(env::var_os("ProgramData")?)
            .join("NodeStats")
            .join("access-report.txt"),
    )
}

pub fn install(
    executable: &Path,
    state: &Path,
    audit_log_access: bool,
    allow: &[Access],
) -> Result<()> {
    elevate(
        &setup_script(executable, state, audit_log_access, allow)?,
        "Registering the NodeStats startup task",
    )?;
    if let Some(words) = access_report().and_then(|path| std::fs::read_to_string(path).ok()) {
        let printable: String = words
            .chars()
            .filter(|character| *character == '\n' || !character.is_control())
            .collect();
        if !printable.is_empty() {
            println!("{printable}");
        }
    }
    Ok(())
}

/// The script that stops the agent. The task is disabled first, so its repeating trigger cannot
/// start the agent again.
fn stop_script() -> &'static str {
    "$ErrorActionPreference = 'Stop'; Disable-ScheduledTask -TaskName NodeStats | Out-Null; Stop-ScheduledTask -TaskName NodeStats"
}

/// The script that lets the startup task run again and starts the agent now.
fn start_script() -> &'static str {
    "$ErrorActionPreference = 'Stop'; Enable-ScheduledTask -TaskName NodeStats | Out-Null; Start-ScheduledTask -TaskName NodeStats"
}

/// The script that restarts the agent. It waits until the previous run has ended, because the task
/// ignores a start request while an instance is still running.
fn restart_script() -> String {
    format!(
        "{}\nfor ($attempt = 0; $attempt -lt 50 -and (Get-ScheduledTask -TaskName NodeStats).State -eq 'Running'; $attempt++) {{ Start-Sleep -Milliseconds 200 }}\n{}",
        stop_script(),
        start_script()
    )
}

/// Queries, starts, stops or restarts the startup task of the agent.
///
/// Stopping disables the task so its once-a-minute trigger does not start the agent again, and
/// starting enables it again. A stop therefore also holds across a reboot until the next start.
pub fn control(action: Action) -> Result<()> {
    let (script, operation) = match action {
        Action::Status => {
            return checked(
                Command::new(system_tool("schtasks.exe")?).args(["/Query", "/TN", "NodeStats"]),
                "Checking the NodeStats startup task",
            );
        }
        Action::Start => (start_script().to_owned(), "Starting NodeStats"),
        Action::Stop => (stop_script().to_owned(), "Stopping NodeStats"),
        Action::Restart => (restart_script(), "Restarting NodeStats"),
    };
    elevate(&script, operation)
}

/// Removes the startup task together with everything the setup installed: the copy of the agent,
/// its paired identity and the system status directory.
pub fn unregister() -> Result<()> {
    elevate(
        include_str!("windows-unregister.ps1"),
        "Removing automatic startup",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::ValueEnum;

    /// The longest command line Windows accepts for a new process, in UTF-16 units.
    const COMMAND_LINE_LIMIT: usize = 32_767;

    #[test]
    fn stopping_disables_the_task_before_ending_it() {
        let script = stop_script();
        let disable = script.find("Disable-ScheduledTask").unwrap();
        let end = script.find("Stop-ScheduledTask").unwrap();
        assert!(disable < end);
    }

    #[test]
    fn starting_enables_the_task_before_running_it() {
        let script = start_script();
        let enable = script.find("Enable-ScheduledTask").unwrap();
        let run = script.find("Start-ScheduledTask").unwrap();
        assert!(enable < run);
    }

    #[test]
    fn restarting_waits_for_the_old_run_to_end_before_starting_again() {
        let script = restart_script();
        let stop = script.find("Stop-ScheduledTask").unwrap();
        let wait = script.find("Start-Sleep").unwrap();
        let start = script.find("Start-ScheduledTask").unwrap();
        assert!(stop < wait && wait < start);
    }

    #[test]
    fn the_removal_deletes_the_installed_copy_the_identity_and_the_status_directory() {
        let removal = include_str!("windows-unregister.ps1");
        assert!(removal.contains("Unregister-ScheduledTask"));
        assert!(removal.contains("'NodeStats Agent'"));
        assert!(removal.contains("GetFolderPath('CommonApplicationData')"));
        assert!(removal.contains("rmdir /s /q"));
    }

    #[test]
    fn the_audit_log_switch_is_written_in_front_of_the_setup_script() {
        let executable = Path::new(r"C:\Temp\nodestats.exe");
        let state = Path::new(r"C:\Temp\state");
        let off = setup_script(executable, state, false, &[]).unwrap();
        let on = setup_script(executable, state, true, &[]).unwrap();
        assert!(off.contains("$auditLogAccess = $false\n"));
        assert!(on.contains("$auditLogAccess = $true\n"));
        assert!(
            on.find("$auditLogAccess = $true").unwrap() < on.find("if ($auditLogAccess)").unwrap()
        );
    }

    #[test]
    fn the_access_choice_reaches_the_service_configuration_before_it_is_locked_down() {
        let executable = Path::new(r"C:\Temp\nodestats.exe");
        let state = Path::new(r"C:\Temp\state");
        let none = setup_script(executable, state, false, &[]).unwrap();
        let chosen = setup_script(
            executable,
            state,
            false,
            &[Access::Logs, Access::DockerControl],
        )
        .unwrap();
        assert!(none.contains("$allow = ''\n"));
        assert!(chosen.contains("$allow = 'logs,docker-control'\n"));
        let setup = include_str!("windows-setup.ps1");
        let apply = setup.find("& $agent @accessArguments").unwrap();
        let protect = setup.find("foreach ($protected in").unwrap();
        let register = setup.find("Register-ScheduledTask").unwrap();
        assert!(apply < protect && protect < register);
        assert!(setup.contains("$config, $desktopSettings)) {"));
    }

    #[test]
    fn the_event_log_readers_group_is_changed_by_sid_before_the_task_is_registered() {
        let setup = include_str!("windows-setup.ps1");
        let change = setup
            .find("Add-LocalGroupMember -SID $eventLogReaders")
            .unwrap();
        let register = setup.find("Register-ScheduledTask").unwrap();
        assert!(change < register);
        assert!(setup.contains("'S-1-5-32-573'"));
        assert!(setup.contains("MemberExists*"));
    }

    #[test]
    fn every_elevated_script_fits_the_command_line_with_room_to_grow() {
        let powershell = Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
        let long = "x".repeat(200);
        let executable = PathBuf::from(format!(r"C:\Users\{long}\AppData\Local\nodestats.exe"));
        let state = PathBuf::from(format!(r"C:\Users\{long}\AppData\Roaming\nodestats"));
        let scripts = [
            setup_script(&executable, &state, true, Access::value_variants()).unwrap(),
            include_str!("windows-unregister.ps1").to_owned(),
            restart_script(),
        ];
        for script in scripts {
            let command = launcher(powershell, &script).unwrap();
            assert!(command.encode_utf16().count() < COMMAND_LINE_LIMIT / 2);
        }
    }

    #[test]
    fn the_group_change_leaves_a_marker_that_the_removal_honours() {
        let setup = include_str!("windows-setup.ps1");
        let added = setup
            .find("Add-LocalGroupMember -SID $eventLogReaders")
            .unwrap();
        let marker = setup
            .find("New-Item -ItemType File -Path $auditMarker")
            .unwrap();
        let catch = setup.find("MemberExists*").unwrap();
        assert!(added < marker && marker < catch);
        assert!(setup.contains(
            "Set-Access $auditMarker @(\"${admins}:F\", \"${system}:F\", \"${service}:R\")"
        ));
        let removal = include_str!("windows-unregister.ps1");
        let check = removal.find("Test-Path -LiteralPath $auditMarker").unwrap();
        let revoke = removal.find("Remove-LocalGroupMember -SID").unwrap();
        let delete = removal.find("rmdir /s /q").unwrap();
        assert!(check < revoke && revoke < delete);
        assert!(removal.contains("MemberNotFound*"));
    }

    #[test]
    fn the_setup_restarts_a_crashed_agent_and_owns_the_status_directories() {
        let setup = include_str!("windows-setup.ps1");
        assert!(setup.contains("-RepetitionInterval ([TimeSpan]::FromMinutes(1))"));
        assert!(setup.contains("-Trigger @($startup, $watchdog)"));
        assert!(setup.contains("/setowner $admins"));
        assert!(setup.contains("Set-Access $statusRoot"));
    }

    #[test]
    fn the_service_writes_to_its_state_but_cannot_change_the_credentials_or_the_policy() {
        let setup = include_str!("windows-setup.ps1");
        assert!(setup.contains(r#"Set-Access $state @("${admins}:(OI)(CI)F", "${system}:(OI)(CI)F", "${service}:(OI)(CI)M")"#));
        assert!(setup.contains("@($identity, $access, $config)"));
        assert!(
            setup.contains(
                r#"Set-Access $protected @("${admins}:F", "${system}:F", "${service}:R")"#
            )
        );
    }
}
