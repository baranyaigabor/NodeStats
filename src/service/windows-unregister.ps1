$ErrorActionPreference = 'Stop'

function Assert-RegularPath($Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "The NodeStats service path cannot be a reparse point: $Path"
    }
}

$root = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'NodeStats Agent'
$statusRoot = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'NodeStats'
foreach ($path in @($root, $statusRoot)) {
    Assert-RegularPath $path
}

$task = Get-ScheduledTask -TaskName NodeStats -ErrorAction SilentlyContinue
if ($task) {
    if ($task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task }
    Unregister-ScheduledTask -InputObject $task -Confirm:$false
}

$agent = Join-Path $root 'nodestats.exe'
function Get-Agent { Get-Process -Name nodestats -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $agent } }
for ($wait = 0; $wait -lt 25 -and (Get-Agent); $wait++) { Start-Sleep -Milliseconds 200 }
foreach ($process in @(Get-Agent)) {
    Stop-Process -Id $process.Id -Force
    Wait-Process -Id $process.Id -Timeout 10 -ErrorAction SilentlyContinue
}
if (Get-Agent) { throw 'The NodeStats agent is still running.' }

$auditMarker = Join-Path $root 'state\audit-log-access'
if (Test-Path -LiteralPath $auditMarker) {
    try {
        Remove-LocalGroupMember -SID ([Security.Principal.SecurityIdentifier]::new('S-1-5-32-573')) -Member 'S-1-5-19' -ErrorAction Stop
    } catch {
        if ($_.FullyQualifiedErrorId -notlike 'MemberNotFound*') { throw }
    }
}

foreach ($path in @($root, $statusRoot)) {
    for ($attempt = 0; $attempt -lt 20 -and (Test-Path -LiteralPath $path); $attempt++) {
        & "$env:SystemRoot\System32\cmd.exe" /d /c "rmdir /s /q ""$path"" 2>nul"
        if (Test-Path -LiteralPath $path) { Start-Sleep -Milliseconds 500 }
    }
    if (Test-Path -LiteralPath $path) { throw "Could not remove $path." }
}
