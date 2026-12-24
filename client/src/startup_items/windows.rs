//! Windows startup items reader: Run registry keys, Startup folders, StartupApproved,
//! automatic services, and logon scheduled tasks.

use super::{Collected, StartupItemKind, StartupItemScope, build_item};
#[cfg(target_os = "windows")]
use crate::platform::probe_detailed;
use serde::Deserialize;
#[cfg(target_os = "windows")]
use std::time::Duration;

#[cfg(target_os = "windows")]
const SCRIPT: &str = r#"[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false);
$partial = New-Object System.Collections.Generic.List[string];
$items = New-Object System.Collections.Generic.List[object];
function Read-Approved($path) {
  $map = @{};
  try {
    $props = Get-ItemProperty -LiteralPath $path -ErrorAction Stop;
    foreach ($p in $props.PSObject.Properties) {
      if ($p.Name -notlike 'PS*' -and $p.Value -is [byte[]] -and $p.Value.Length -gt 0) {
        $map[$p.Name] = [int]$p.Value[0];
      }
    }
  } catch { }
  return $map;
}
$approvedUserRun = Read-Approved 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run';
$approvedSysRun = Read-Approved 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run';
$approvedSysRun32 = Read-Approved 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32';
$approvedUserFolder = Read-Approved 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder';
$approvedSysFolder = Read-Approved 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder';
$runSources = @(
  @{ path = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'; scope = 'user'; approved = $approvedUserRun; tag = 'HKCU\Run' },
  @{ path = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run'; scope = 'system'; approved = $approvedSysRun; tag = 'HKLM\Run' },
  @{ path = 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'; scope = 'system'; approved = $approvedSysRun32; tag = 'HKLM\WOW6432Node\Run' }
);
foreach ($src in $runSources) {
  try {
    if (Test-Path -LiteralPath $src.path) {
      $props = Get-ItemProperty -LiteralPath $src.path -ErrorAction Stop;
      foreach ($p in $props.PSObject.Properties) {
        if ($p.Name -notlike 'PS*') {
          $flag = $null;
          if ($src.approved.ContainsKey($p.Name)) { $flag = $src.approved[$p.Name] }
          $items.Add(@{ kind = 'registryRun'; scope = $src.scope; key = ($src.tag + '\' + $p.Name); name = $p.Name; path = [string]$p.Value; approvedByte = $flag });
        }
      }
    }
  } catch { $partial.Add('Could not read ' + $src.tag) }
}
$folderSources = @(
  @{ path = [Environment]::GetFolderPath('Startup'); scope = 'user'; approved = $approvedUserFolder; tag = 'UserStartup' },
  @{ path = [Environment]::GetFolderPath('CommonStartup'); scope = 'system'; approved = $approvedSysFolder; tag = 'CommonStartup' }
);
foreach ($src in $folderSources) {
  try {
    if ($src.path -and (Test-Path -LiteralPath $src.path)) {
      Get-ChildItem -LiteralPath $src.path -File -ErrorAction Stop | Where-Object { $_.Name -ne 'desktop.ini' } | ForEach-Object {
        $flag = $null;
        if ($src.approved.ContainsKey($_.Name)) { $flag = $src.approved[$_.Name] }
        $items.Add(@{ kind = 'startupFolder'; scope = $src.scope; key = ($src.tag + '\' + $_.Name); name = $_.BaseName; path = $_.FullName; approvedByte = $flag });
      }
    }
  } catch { $partial.Add('Could not read ' + $src.tag + ' folder') }
}
try {
  Get-CimInstance Win32_Service -Filter "StartMode='Auto'" -ErrorAction Stop | ForEach-Object {
    $items.Add(@{ kind = 'windowsService'; scope = 'system'; key = $_.Name; name = $(if ($_.DisplayName) { $_.DisplayName } else { $_.Name }); path = [string]$_.PathName; enabled = $true; running = ($_.State -eq 'Running'); pid = [uint32]$_.ProcessId });
  }
} catch { $partial.Add('Could not read automatic Windows services') }
try {
  Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.Triggers | Where-Object { $_ -and $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' } } | ForEach-Object {
    $act = $_.Actions | Select-Object -First 1;
    $scope = $(if ($_.TaskPath -like '\Microsoft\*') { 'system' } else { 'user' });
    $items.Add(@{ kind = 'scheduledTask'; scope = $scope; key = ($_.TaskPath + $_.TaskName); name = $_.TaskName; publisher = [string]$_.Author; path = $(if ($act) { [string]$act.Execute } else { '' }); enabled = ($_.Settings.Enabled -ne $false); running = ($_.State -eq 'Running') });
  }
} catch { $partial.Add('Could not read logon scheduled tasks') }
@{ items = $items; partialReasons = $partial } | ConvertTo-Json -Depth 4 -Compress"#;

/// Interprets the first byte of a Windows `StartupApproved` registry value.
///
/// Even values (`0x00`, `0x02`, `0x06`, ...) mean enabled; odd values (`0x01`, `0x03`, `0x07`, ...)
/// mean disabled.
pub(super) fn startup_approved_enabled(first_byte: Option<u8>) -> bool {
    first_byte.is_none_or(|b| b % 2 == 0)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawReport {
    #[serde(default)]
    items: Vec<RawItem>,
    #[serde(default)]
    partial_reasons: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawItem {
    kind: String,
    scope: String,
    key: String,
    name: String,
    #[serde(default)]
    publisher: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    approved_byte: Option<u8>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    running: bool,
    #[serde(default)]
    pid: Option<u32>,
}

/// Parses the JSON output produced by the Windows startup items PowerShell script.
pub(super) fn parse_windows_report(
    text: &str,
    is_local: bool,
) -> Result<Collected, serde_json::Error> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(Collected::default());
    }
    let raw: RawReport = serde_json::from_str(trimmed)?;
    let mut collected = Collected::default();
    for reason in raw.partial_reasons {
        let r = reason.trim();
        if !r.is_empty() {
            collected.partial_reasons.insert(r.to_owned());
        }
    }
    for entry in raw.items {
        let kind = match entry.kind.as_str() {
            "registryRun" => StartupItemKind::RegistryRun,
            "startupFolder" => StartupItemKind::StartupFolder,
            "windowsService" => StartupItemKind::WindowsService,
            "scheduledTask" => StartupItemKind::ScheduledTask,
            _ => continue,
        };
        let scope = match entry.scope.as_str() {
            "system" => StartupItemScope::System,
            _ => StartupItemScope::User,
        };
        let enabled = entry
            .enabled
            .unwrap_or_else(|| startup_approved_enabled(entry.approved_byte));
        collected.items.push(build_item(
            kind,
            scope,
            &entry.key,
            &entry.name,
            entry.publisher.as_deref(),
            entry.path.as_deref(),
            enabled,
            entry.running,
            entry.pid,
            is_local,
        ));
    }
    Ok(collected)
}

/// Reads Windows startup items through PowerShell.
#[cfg(target_os = "windows")]
pub(super) fn collect(timeout: Duration, is_local: bool) -> Collected {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
    let exe = format!("{root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    let probed = match probe_detailed(
        &exe,
        &["-NoProfile", "-NonInteractive", "-Command", SCRIPT],
        timeout,
        false,
        |status| status == 0,
    ) {
        Ok(probed) => probed,
        Err(_) => {
            let mut collected = Collected::default();
            collected
                .partial_reasons
                .insert("Could not query Windows startup items".to_owned());
            return collected;
        }
    };
    parse_windows_report(&String::from_utf8_lossy(&probed.output), is_local).unwrap_or_else(|_| {
        let mut collected = Collected::default();
        collected
            .partial_reasons
            .insert("Could not parse Windows startup items output".to_owned());
        collected
    })
}
