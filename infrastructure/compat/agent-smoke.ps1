param(
    [Parameter(Mandatory = $true)][string]$Binary,
    [Parameter(Mandatory = $true)][string]$OutputDirectory,
    [int]$RunSeconds = 60
)

$ErrorActionPreference = 'Stop'

$SampleIntervalMs = 2000
$PollPeriodSeconds = 5
$BytesPerKibibyte = 1024
$ExitWaitMilliseconds = 30000

function Invoke-Redirected([string]$Arguments, [string]$StdoutPath, [string]$StderrPath) {
    cmd.exe /c "`"$script:ResolvedBinary`" $Arguments > `"$StdoutPath`" 2> `"$StderrPath`""
    return $LASTEXITCODE
}

function Find-Agent {
    $name = [IO.Path]::GetFileNameWithoutExtension($script:ResolvedBinary)
    Get-Process -Name $name -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $script:ResolvedBinary } |
        Select-Object -First 1
}

function Get-ElapsedSeconds {
    return [int]((Get-Date) - $script:StartedAt).TotalSeconds
}

function Add-UsageReading($Agent) {
    $Agent.Refresh()
    $invariant = [Globalization.CultureInfo]::InvariantCulture
    $cpuSeconds = $Agent.TotalProcessorTime.TotalSeconds.ToString('0.000', $invariant)
    $residentKib = [int]($Agent.WorkingSet64 / $BytesPerKibibyte)
    Add-Content -Path (Join-Path $script:OutputDirectory 'usage.tsv') -Value "$(Get-ElapsedSeconds)`t$cpuSeconds`t$residentKib" -Encoding ascii
}

function Save-Status {
    $exitCode = Invoke-Redirected 'status --json' (Join-Path $script:OutputDirectory 'status.json') (Join-Path $script:OutputDirectory 'status.err')
    Set-Content -Path (Join-Path $script:OutputDirectory 'status.exit') -Value $exitCode -Encoding ascii
}

function Start-Pipeline {
    $localOutput = Join-Path $script:OutputDirectory 'local.jsonl'
    $localLog = Join-Path $script:OutputDirectory 'local.err'
    $holdSeconds = $RunSeconds + 1
    $command = "ping -n $holdSeconds 127.0.0.1 > nul | `"$script:ResolvedBinary`" desktop-local --interval-ms $SampleIntervalMs --read-only > `"$localOutput`" 2> `"$localLog`""
    return Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $command -PassThru -WindowStyle Hidden
}

function Watch-Agent {
    $statusSaved = $false
    while ((Get-ElapsedSeconds) -lt $RunSeconds) {
        $agent = Find-Agent
        if ($null -eq $agent) {
            Start-Sleep -Seconds 1
            continue
        }
        Add-UsageReading $agent
        if (-not $statusSaved -and (Get-ElapsedSeconds) -ge ($RunSeconds / 2)) {
            Save-Status
            $statusSaved = $true
        }
        Start-Sleep -Seconds $PollPeriodSeconds
    }
}

$script:ResolvedBinary = (Resolve-Path $Binary).Path
$script:OutputDirectory = $OutputDirectory
$stateDirectory = Join-Path $OutputDirectory 'state'

Remove-Item -Recurse -Force $OutputDirectory -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $stateDirectory | Out-Null
$env:NODESTATS_STATE_DIR = $stateDirectory

Invoke-Redirected '--version' (Join-Path $OutputDirectory 'version.txt') (Join-Path $OutputDirectory 'version.err') | Out-Null
Set-Content -Path (Join-Path $OutputDirectory 'platform.txt') -Value "$([Environment]::OSVersion.VersionString) $env:PROCESSOR_ARCHITECTURE" -Encoding ascii

$script:StartedAt = Get-Date
$pipeline = Start-Pipeline
Watch-Agent
$pipeline.WaitForExit($ExitWaitMilliseconds) | Out-Null
Remove-Item -Recurse -Force $stateDirectory -ErrorAction SilentlyContinue
Write-Output "smoke run finished: $OutputDirectory"
