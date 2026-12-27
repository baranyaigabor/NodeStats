$ErrorActionPreference = 'Stop'

function Assert-RegularPath($Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "The NodeStats service path cannot be a reparse point: $Path"
    }
}

function Set-Access($Path, [string[]] $Grants) {
    & "$env:SystemRoot\System32\icacls.exe" $Path /inheritance:r /grant:r @Grants | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not set permissions on $Path." }
}

try {
    $root = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'NodeStats Agent'
    $agent = Join-Path $root 'nodestats.exe'
    $state = Join-Path $root 'state'
    $identity = Join-Path $state 'identity.json'
    $lock = Join-Path $state 'agent.lock'
    $access = Join-Path $state 'cloudflare-access.json'
    $config = Join-Path $state 'config.toml'
    $desktopSettings = Join-Path $state 'desktop-settings.toml'
    $auditMarker = Join-Path $state 'audit-log-access'
    $statusRoot = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'NodeStats'
    $status = Join-Path $statusRoot 'status'
    $report = Join-Path $statusRoot 'access-report.txt'
    foreach ($path in @($root, $agent, $state, $identity, $lock, $access, $config, $desktopSettings, $auditMarker, $statusRoot, $status, $report)) {
        Assert-RegularPath $path
    }

    $oldTask = Get-ScheduledTask -TaskName NodeStats -ErrorAction SilentlyContinue
    if ($oldTask -and $oldTask.State -eq 'Running') {
        Stop-ScheduledTask -TaskName NodeStats
    }
    New-Item -ItemType Directory -Path $root, $state -Force | Out-Null

    $admins = '*S-1-5-32-544'
    $system = '*S-1-5-18'
    $service = '*S-1-5-19'
    Set-Access $root @("${admins}:(OI)(CI)F", "${system}:(OI)(CI)F", "${service}:(OI)(CI)RX")
    Set-Access $state @("${admins}:(OI)(CI)F", "${system}:(OI)(CI)F", "${service}:(OI)(CI)M")

    $users = '*S-1-5-32-545'
    foreach ($path in @($statusRoot, $status)) {
        New-Item -ItemType Directory -Path $path -Force | Out-Null
        & "$env:SystemRoot\System32\icacls.exe" $path /setowner $admins | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Could not take ownership of $path." }
    }
    Set-Access $statusRoot @("${admins}:(OI)(CI)F", "${system}:(OI)(CI)F", "${users}:(OI)(CI)RX")
    Set-Access $status @("${admins}:(OI)(CI)F", "${system}:(OI)(CI)F", "${service}:(OI)(CI)M", "${users}:(OI)(CI)RX")
    Copy-Item -LiteralPath $sourceBinary -Destination $agent -Force
    Copy-Item -LiteralPath $sourceIdentity -Destination $identity -Force
    if (Test-Path -LiteralPath $sourceAccess) { Copy-Item -LiteralPath $sourceAccess -Destination $access -Force }
    elseif (Test-Path -LiteralPath $access) { Remove-Item -LiteralPath $access }
    if (-not (Test-Path -LiteralPath $lock)) { New-Item -ItemType File -Path $lock | Out-Null }
    Set-Access $lock @("${admins}:F", "${system}:F", "${service}:M")
    # The service keeps its own configuration, so the access choice of setup is applied here.
    Remove-Item -LiteralPath $report -Force -ErrorAction SilentlyContinue
    $accessArguments = @('apply-access', '--state-dir', $state, '--report', $report)
    if ($allow) { $accessArguments += @('--allow', $allow) }
    & $agent @accessArguments
    if ($LASTEXITCODE -ne 0) { throw 'Could not apply the access choice.' }
    foreach ($protected in @($identity, $access, $config, $desktopSettings)) {
        if (Test-Path -LiteralPath $protected) { Set-Access $protected @("${admins}:F", "${system}:F", "${service}:R") }
    }

    if ($auditLogAccess) {
        $eventLogReaders = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-573')
        try {
            Add-LocalGroupMember -SID $eventLogReaders -Member 'S-1-5-19' -ErrorAction Stop
            New-Item -ItemType File -Path $auditMarker -Force | Out-Null
            Set-Access $auditMarker @("${admins}:F", "${system}:F", "${service}:R")
        } catch {
            if ($_.FullyQualifiedErrorId -notlike 'MemberExists*') { throw }
        }
    }

    $account = [Security.Principal.SecurityIdentifier]::new('S-1-5-19').Translate([Security.Principal.NTAccount]).Value
    $action = New-ScheduledTaskAction -Execute $agent -Argument ('run --managed --state-dir "' + $state + '"')
    $startup = New-ScheduledTaskTrigger -AtStartup
    $watchdog = New-ScheduledTaskTrigger -Once -At ([DateTime]::Today) -RepetitionInterval ([TimeSpan]::FromMinutes(1))
    $principal = New-ScheduledTaskPrincipal -UserId $account -LogonType ServiceAccount -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval ([TimeSpan]::FromMinutes(1))
    Register-ScheduledTask -TaskName NodeStats -Action $action -Trigger @($startup, $watchdog) -Principal $principal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName NodeStats
} catch {
    # UAC may start this process in a separate window. Show the failure before that window closes.
    Add-Type -AssemblyName System.Windows.Forms
    [void][Windows.Forms.MessageBox]::Show($_.Exception.Message, 'NodeStats setup')
    exit 1
}
