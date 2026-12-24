//! Windows startup items reader: Run registry keys, Startup folders, StartupApproved,
//! automatic services, and logon scheduled tasks.

#[cfg(target_os = "windows")]
use super::{ActionOutcome, StartupItemAction};
use super::{ActionTarget, Collected, StartupItemKind, StartupItemScope, build_item};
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

/// Flips the first byte of a Windows `StartupApproved` binary entry (`0x02` enabled, `0x03`
/// disabled), preserving any existing trailing timestamp/metadata bytes and padding to 12 bytes.
pub(super) fn toggle_startup_approved_bytes(existing: Option<&[u8]>, enabled: bool) -> Vec<u8> {
    let mut bytes = match existing {
        Some(prev) if prev.len() >= 12 => prev.to_vec(),
        Some(prev) => {
            let mut padded = prev.to_vec();
            padded.resize(12, 0);
            padded
        }
        None => vec![0u8; 12],
    };
    bytes[0] = if enabled { 0x02 } else { 0x03 };
    bytes
}

/// Derives the mutable `HKCU` `StartupApproved` target handle for a parsed Windows entry.
pub(super) fn startup_approved_target(
    kind: StartupItemKind,
    scope: StartupItemScope,
    key: &str,
) -> ActionTarget {
    if scope != StartupItemScope::User {
        return ActionTarget::None;
    }
    match kind {
        StartupItemKind::RegistryRun => key
            .strip_prefix(r"HKCU\Run\")
            .filter(|name| !name.is_empty())
            .map(|name| ActionTarget::WindowsRegistryRun {
                name: name.to_owned(),
            })
            .unwrap_or(ActionTarget::None),
        StartupItemKind::StartupFolder => key
            .strip_prefix(r"UserStartup\")
            .filter(|name| !name.is_empty())
            .map(|name| ActionTarget::WindowsStartupFolder {
                filename: name.to_owned(),
            })
            .unwrap_or(ActionTarget::None),
        StartupItemKind::WindowsService
        | StartupItemKind::ScheduledTask
        | StartupItemKind::LaunchAgent
        | StartupItemKind::LaunchDaemon
        | StartupItemKind::SystemdUnit
        | StartupItemKind::XdgAutostart => ActionTarget::None,
    }
}

/// Quotes a literal string safely for PowerShell single-quoted context.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn ps_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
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
        let item = build_item(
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
        );
        let target = startup_approved_target(kind, scope, &entry.key);
        if target != ActionTarget::None {
            collected.targets.insert(item.id.clone(), target);
        }
        collected.items.push(item);
    }
    Ok(collected)
}

/// Updates `HKCU\...\Explorer\StartupApproved\{Run,StartupFolder}` without elevation or deletion.
#[cfg(target_os = "windows")]
pub(super) fn execute_action(
    target: &ActionTarget,
    action: StartupItemAction,
    timeout: Duration,
) -> ActionOutcome {
    let enabled = match action {
        StartupItemAction::Enable => true,
        StartupItemAction::Disable => false,
        StartupItemAction::Start | StartupItemAction::Stop | StartupItemAction::Restart => {
            return ActionOutcome::NotSupported(
                "Start, stop and restart apply only to services".to_owned(),
            );
        }
    };
    let (reg_path, value_name) = match target {
        ActionTarget::WindowsRegistryRun { name } => (
            r"HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
            name.as_str(),
        ),
        ActionTarget::WindowsStartupFolder { filename } => (
            r"HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder",
            filename.as_str(),
        ),
        _ => return ActionOutcome::Denied("Needs administrator rights".to_owned()),
    };
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
    let exe = format!("{root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    let q_path = ps_single_quote(reg_path);
    let q_name = ps_single_quote(value_name);
    let read_script = format!(
        "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); \
         try {{ $v = (Get-ItemProperty -LiteralPath {q_path} -Name {q_name} -ErrorAction Stop).{q_name}; \
         if ($v -is [byte[]]) {{ [string]::Join(',', $v) }} }} catch {{}}"
    );
    let existing = probe_detailed(
        &exe,
        &["-NoProfile", "-NonInteractive", "-Command", &read_script],
        timeout,
        false,
        |status| status == 0,
    )
    .ok()
    .and_then(|probed| parse_byte_csv(&String::from_utf8_lossy(&probed.output)));
    let next_bytes = toggle_startup_approved_bytes(existing.as_deref(), enabled);
    let byte_list = next_bytes
        .iter()
        .map(|b| b.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let write_script = format!(
        "$p = {q_path}; $n = {q_name}; $b = [byte[]]@({byte_list}); \
         if (-not (Test-Path -LiteralPath $p)) {{ New-Item -Path $p -Force | Out-Null }}; \
         Set-ItemProperty -LiteralPath $p -Name $n -Value $b -Type Binary -ErrorAction Stop"
    );
    match probe_detailed(
        &exe,
        &["-NoProfile", "-NonInteractive", "-Command", &write_script],
        timeout,
        false,
        |status| status == 0,
    ) {
        Ok(_) => ActionOutcome::Ok,
        Err(error) => ActionOutcome::Failed(format!("Could not update StartupApproved: {error:?}")),
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn parse_byte_csv(input: &str) -> Option<Vec<u8>> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bytes: Result<Vec<u8>, _> = trimmed
        .split(',')
        .map(|part| part.trim().parse::<u8>())
        .collect();
    bytes.ok().filter(|list| !list.is_empty())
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
