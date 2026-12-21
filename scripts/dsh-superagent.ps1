#requires -Version 7.0
<#
.SYNOPSIS
Minimal native-Windows launcher for dsh-superagent (start/status/stop/restart).

.DESCRIPTION
The POSIX `scripts/dsh-superagent` controller uses Python fcntl/tmux/ps and stays POSIX-only.
This launcher starts DSH directly in the background, stores a PID and log under
`<repo>/.artifacts`, and stops the process tree with taskkill. It does not replace the
POSIX controller's Docker/tmux status semantics; use `dsh --profile <profile>` directly
when no service wrapper is needed.
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [ValidateSet('start', 'status', 'stop', 'restart', 'help')]
  [string]$Action = 'status',
  [string]$Profile = 'superagent',
  [string]$Url = '',
  [int]$TimeoutSeconds = 60,
  [switch]$RespectStop
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$Artifacts = Join-Path $RepoRoot '.artifacts'
$Control = Join-Path $Artifacts "control\profiles\$Profile"
$PidFile = Join-Path $Control 'service.pid'
$StopMarker = Join-Path $Control 'manually-stopped'

function Show-Usage {
  @'
Usage: ./scripts/dsh-superagent.ps1 <start|status|stop|restart> [-Profile <name>] [-Url <http://127.0.0.1:port>] [-RespectStop]

  start      Start `dsh --profile <name> --no-open` in the background (requires dsh on PATH or DSH_BIN)
  status     Show PID/process state; with -Url also query /orchestrator/api/state
  stop       Stop the recorded process tree and mark an intentional stop
  restart    Stop, then start
  help       Show this text
'@
}

function Get-RecordedPid {
  if (-not (Test-Path -LiteralPath $PidFile)) { return $null }
  $value = (Get-Content -LiteralPath $PidFile -Raw).Trim()
  if ($value -match '^\d+$') { return [int]$value }
  return $null
}

function Test-Alive([int]$ProcessId) {
  try { return $null -ne (Get-Process -Id $ProcessId -ErrorAction Stop) } catch { return $false }
}

if ($Action -eq 'help') { Show-Usage; exit 0 }

New-Item -ItemType Directory -Force -Path $Control | Out-Null

if ($Action -eq 'status') {
  $recorded = Get-RecordedPid
  $running = ($null -ne $recorded) -and (Test-Alive $recorded)
  $result = [ordered]@{
    profile         = $Profile
    running         = $running
    pid             = if ($running) { $recorded } else { $null }
    manuallyStopped = Test-Path -LiteralPath $StopMarker
  }
  if ($Url) {
    try {
      $state = Invoke-RestMethod -Uri ($Url.TrimEnd('/') + '/orchestrator/api/state') -Headers @{ 'x-orchestrator-request' = '1' } -TimeoutSec 10
      $result.state = $state
    } catch {
      $result.stateError = $_.Exception.Message
    }
  }
  $result | ConvertTo-Json -Depth 20
  if ($running) { exit 0 } else { exit 1 }
}

if ($Action -eq 'stop' -or $Action -eq 'restart') {
  $recorded = Get-RecordedPid
  if ($null -ne $recorded -and (Test-Alive $recorded)) {
    & taskkill.exe /PID $recorded /T /F *> $null
    $deadline = (Get-Date).AddSeconds([Math]::Max(1, [Math]::Min($TimeoutSeconds, 15)))
    while ((Test-Alive $recorded) -and ((Get-Date) -lt $deadline)) { Start-Sleep -Milliseconds 100 }
  }
  Set-Content -LiteralPath $StopMarker -Value (Get-Date).ToString('o') -NoNewline
  Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
  Write-Output "dsh-superagent stopped for profile $Profile; automatic recovery is paused until start."
  if ($Action -eq 'stop') { exit 0 }
}

if ($Action -eq 'start' -or $Action -eq 'restart') {
  if ($RespectStop -and (Test-Path -LiteralPath $StopMarker)) {
    Write-Output 'Intentional stop is active; refusing to start with -RespectStop.'
    exit 0
  }
  $recorded = Get-RecordedPid
  if ($null -ne $recorded -and (Test-Alive $recorded)) {
    Write-Error "dsh-superagent already runs for profile $Profile (PID $recorded)."
    exit 1
  }
  $dsh = if ($env:DSH_BIN) { Get-Item -LiteralPath $env:DSH_BIN } else { Get-Command dsh -ErrorAction SilentlyContinue }
  if (-not $dsh) { Write-Error 'Both dsh and a runnable DSH profile are required; dsh was not found on PATH (or set DSH_BIN).'; exit 1 }
  $dshPath = if ($dsh -is [System.Management.Automation.ApplicationInfo]) { $dsh.Source } else { $dsh.FullName }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $log = Join-Path $Artifacts "dsh-superagent-$Profile-$stamp.log"
  $errLog = Join-Path $Artifacts "dsh-superagent-$Profile-$stamp.err.log"
  Remove-Item -LiteralPath $StopMarker -Force -ErrorAction SilentlyContinue
  $proc = Start-Process -FilePath $dshPath -ArgumentList @('--profile', $Profile, '--no-open') -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput $log -RedirectStandardError $errLog
  Set-Content -LiteralPath $PidFile -Value $proc.Id
  Write-Output "Started dsh-superagent profile $Profile (PID $($proc.Id)); log: $log"
  if ($Url) {
    $deadline = (Get-Date).AddSeconds([Math]::Max(1, $TimeoutSeconds))
    $ready = $false
    while ((Get-Date) -lt $deadline) {
      if (-not (Test-Alive $proc.Id)) { break }
      try {
        $state = Invoke-RestMethod -Uri ($Url.TrimEnd('/') + '/orchestrator/api/state') -Headers @{ 'x-orchestrator-request' = '1' } -TimeoutSec 3
        if ($state.health.runtime.state -eq 'ready') { $ready = $true; break }
      } catch { /* Not listening yet. */ }
      Start-Sleep -Milliseconds 500
    }
    if (-not $ready) { Write-Error "dsh-superagent did not become ready at $Url within $TimeoutSeconds seconds; see $log and $errLog"; exit 1 }
    Write-Output "dsh-superagent is ready at $Url."
  }
  exit 0
}

Show-Usage
exit 0
