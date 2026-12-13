param(
  [int]$ShellPid = 0,
  [string]$Exe = '',
  [string]$LogFile = '',
  [int]$GraceMs = 1200,
  [int]$WaitAfterKillMs = 1500,
  [int]$WindowTimeoutMs = 180000
)

# Restart worker for the DeepSeek Harness Desktop shell.
#
# WHERE THIS RUNS
# The Host spawns PowerShell inside a Windows Job Object owned by the shell's
# main process, so a helper that terminates that process dies with it (measured:
# IsProcessInJob = true for every Host child; restart.log used to end at
# "stopping main pid=…" with no relaunch). `restart-launcher.vbs` therefore starts
# this worker through explorer.exe, which creates it outside the job. That is why
# the worker can survive the kill and relaunch the shell.
#
# The Host writes the request to %TEMP%\dsh-window-restart-request.json first;
# explicit parameters still work for hand-run debugging.
#
# The kill order matters and was measured: the FIRST process to end must be the
# Electron MAIN process. Its `render-process-gone` handler writes
# `crash-<time>-renderer.log` ("Desktop renderer exited: crashed") whenever a
# renderer dies while the main process is still alive, and that report is what
# made the next launch show an error. Ending the main process first means
# nobody is left to write that report; the remaining children are cleaned as
# orphans afterwards.

$ErrorActionPreference = 'SilentlyContinue'
$scriptStart = Get-Date
$requestFile = Join-Path $env:TEMP 'dsh-window-restart-request.json'
$dryRun = $false
$requestedAt = ''
$launcherFile = ''
$taskName = ''

function Write-Log([string]$Message) {
  if ([string]::IsNullOrEmpty($LogFile)) { return }
  try {
    $stamp = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff')
    Add-Content -LiteralPath $LogFile -Value ("{0} {1}" -f $stamp, $Message) -Encoding utf8
  } catch { }
}

function Get-ShellProcess([int]$ProcessId) {
  return Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
}

function Get-LeftoverShellProcesses {
  if ([string]::IsNullOrEmpty($Exe)) { return @() }
  return @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe })
}

function Resolve-Request {
  if (-not (Test-Path -LiteralPath $requestFile)) { return }
  try {
    $request = Get-Content -LiteralPath $requestFile -Raw -ErrorAction Stop | ConvertFrom-Json
  } catch { return }
  if ($ShellPid -eq 0 -and $null -ne $request.shellPid) { $script:ShellPid = [int]$request.shellPid }
  if ([string]::IsNullOrEmpty($Exe) -and -not [string]::IsNullOrEmpty($request.executable)) { $script:Exe = [string]$request.executable }
  if ([string]::IsNullOrEmpty($LogFile) -and -not [string]::IsNullOrEmpty($request.logFile)) { $script:LogFile = [string]$request.logFile }
  if ($request.dryRun -eq $true) { $script:dryRun = $true }
  if (-not [string]::IsNullOrEmpty($request.requestedAt)) { $script:requestedAt = [string]$request.requestedAt }
  if (-not [string]::IsNullOrEmpty($request.launcher)) { $script:launcherFile = [string]$request.launcher }
  if (-not [string]::IsNullOrEmpty($request.taskName)) { $script:taskName = [string]$request.taskName }
}

# The request file only supplies what the caller did not pass explicitly, so a
# hand-run with parameters is never contaminated by a stale request (notably its
# dryRun flag).
$explicit = $PSBoundParameters.ContainsKey('ShellPid') -or $PSBoundParameters.ContainsKey('Exe')
if (-not $explicit) { Resolve-Request }

if ([string]::IsNullOrEmpty($LogFile)) { $LogFile = Join-Path $env:USERPROFILE '.dsh\dsh-window-restart\restart.log' }

$jobHint = 'unknown'
try {
  Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class RestartJobProbe{[DllImport("kernel32.dll",SetLastError=true)]public static extern bool IsProcessInJob(IntPtr hProc,IntPtr hJob,out bool result);[DllImport("kernel32.dll")]public static extern IntPtr GetCurrentProcess();}' -ErrorAction Stop
  $inJob = $false
  [void][RestartJobProbe]::IsProcessInJob([RestartJobProbe]::GetCurrentProcess(), [IntPtr]::Zero, [ref]$inJob)
  $jobHint = [string]$inJob
} catch { }

Write-Log ("worker started pid={0} job={1} dryRun={2} requestedAt={3} shellPid={4} exe={5}" -f $PID, $jobHint, $dryRun, $requestedAt, $ShellPid, $Exe)

if ($ShellPid -eq 0) {
  Write-Log 'no shell pid available (request file missing or unreadable); nothing to do'
  exit 2
}

if ($dryRun) {
  Write-Log 'dry run: kill and relaunch skipped'
  exit 0
}

Start-Sleep -Milliseconds $GraceMs

# 1. End the main process first: no crash report can be written after this.
$main = Get-ShellProcess $ShellPid
if ($null -ne $main) {
  Write-Log ("stopping main pid={0}" -f $ShellPid)
  Stop-Process -Id $ShellPid -Force -ErrorAction SilentlyContinue
} else {
  Write-Log 'main process already gone'
}

# 2. Wait for it to disappear.
$waited = 0
while ($waited -lt 8000 -and $null -ne (Get-ShellProcess $ShellPid)) {
  Start-Sleep -Milliseconds 250
  $waited += 250
}
Write-Log ("main exited after {0}ms" -f $waited)

# 3. Clean the orphans it left behind (renderer, gpu, host). Safe now.
foreach ($process in Get-LeftoverShellProcesses) {
  Write-Log ("stopping orphan pid={0} name={1}" -f $process.Id, $process.ProcessName)
  Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
}

$waited = 0
while ($waited -lt 6000 -and (Get-LeftoverShellProcesses).Count -gt 0) {
  Start-Sleep -Milliseconds 250
  $waited += 250
}
Write-Log ("leftovers cleared after {0}ms" -f $waited)

Start-Sleep -Milliseconds $WaitAfterKillMs

# 4. Relaunch through Explorer.
#
#    Explorer creates the shell as ITS child, so the new instance is not in this
#    worker's console or task tree: closing a background window or ending the
#    task cannot take the desktop app down with it. `Start-Process $Exe` here
#    would make the shell this worker's child (measured: closing the console then
#    closed DeepSeek Harness too).
$launchAt = Get-Date
$explorer = Join-Path $env:SystemRoot 'explorer.exe'
try {
  Start-Process -FilePath $explorer -ArgumentList ('"' + $Exe + '"') -ErrorAction Stop
  Write-Log 'shell relaunch requested through explorer'
} catch {
  Write-Log ("explorer relaunch failed: {0}" -f $_.Exception.Message)
  exit 1
}

# Time the boot so the next slow start has numbers instead of a feeling. The new
# main process is found by name + start time because Explorer owns it.
$windowWaited = 0
$seen = $null
$fallbackUsed = $false
$exeName = [System.IO.Path]::GetFileNameWithoutExtension($Exe)
while ($windowWaited -lt $WindowTimeoutMs) {
  Start-Sleep -Milliseconds 500
  $windowWaited += 500
  $candidate = Get-Process -Name $exeName -ErrorAction SilentlyContinue | Where-Object {
    try { $_.StartTime -ge $launchAt.AddSeconds(-2) -and $_.MainWindowHandle -ne 0 } catch { $false }
  } | Select-Object -First 1
  if ($null -ne $candidate) { $seen = $candidate; break }
  # Explorer is reliable, but never leave the user without a shell: after 45s,
  # start one directly as a last resort.
  if (-not $fallbackUsed -and $windowWaited -ge 45000) {
    $fallbackUsed = $true
    try {
      Start-Process -FilePath $Exe -WorkingDirectory (Split-Path -Parent $Exe) -ErrorAction Stop
      Write-Log 'no window after 45s; started a direct instance as a fallback'
    } catch {
      Write-Log ("fallback launch failed: {0}" -f $_.Exception.Message)
    }
  }
}

if ($null -ne $seen) {
  Write-Log ("window visible after {0}ms (relaunch -> main window, pid={1})" -f $windowWaited, $seen.Id)
} else {
  Write-Log ("window not visible within {0}ms" -f $windowWaited)
}

$total = [int]((Get-Date) - $scriptStart).TotalMilliseconds
Write-Log ("restart finished in {0}ms" -f $total)

# The request and its one-shot launcher are no longer needed.
try { Remove-Item -LiteralPath $requestFile -Force -ErrorAction SilentlyContinue } catch { }
if (-not [string]::IsNullOrEmpty($launcherFile)) {
  try { Remove-Item -LiteralPath $launcherFile -Force -ErrorAction SilentlyContinue } catch { }
}

# Drop the one-shot scheduled task that launched this worker (last line, so a
# delete that also terminates the running instance cannot cut the restart short).
if (-not [string]::IsNullOrEmpty($taskName)) {
  try { & schtasks.exe /delete /tn $taskName /f *> $null } catch { }
}
