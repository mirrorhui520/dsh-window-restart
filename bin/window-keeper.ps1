param(
  [Parameter(Mandatory = $true)][int]$ParentPid,
  [Parameter(Mandatory = $true)][string]$DataFile,
  [string]$LogFile = '',
  [string]$LockFile = '',
  [int]$Enabled = 1,
  [int]$IntervalMs = 400,
  [int]$TimeoutHours = 12
)

# Window keeper for the DeepSeek Harness Desktop shell.
#
# The shell keeps no window geometry and exposes no IPC for it, so this helper
# samples the rectangle of the shell's MAIN window through user32 and writes it
# to $DataFile whenever it changes. On the first sighting of the window it
# restores the previously saved rectangle (and the maximized flag).
#
# "Main window" means: a VISIBLE top-level window owned by the shell's main
# process, with a title, whose area is the largest of that process. Looking at
# Process.MainWindowHandle is not enough — right after launch the shell owns the
# small welcome window first and that handle points at it; on 2026-10-31 a
# 223x145 splash rectangle replaced a real 1293x1081 one that way, and the
# restore gate then rejected the state, so the window "was not remembered".
#
# It is a separate process: a Desktop auto-update (which replaces app.asar)
# leaves this script untouched, so the feature survives upgrades.

$ErrorActionPreference = 'SilentlyContinue'

# Self-healing: a plugin reload can orphan a keeper from the previous module
# generation. Take over by stopping every other keeper of this script first,
# then claim the lock.
$selfId = $PID
try {
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like '*window-keeper.ps1*' -and $_.ProcessId -ne $selfId } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
} catch { }

if (-not [string]::IsNullOrEmpty($LockFile)) {
  try {
    $lock = [System.IO.File]::Open($LockFile, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  } catch {
    Write-Output 'another keeper already holds the lock'
    exit 0
  }
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DshWin32 {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT lpwndpl);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT {
    public int length, flags, showCmd;
    public POINT ptMinPosition, ptMaxPosition;
    public RECT rcNormalPosition;
  }
}
"@

[void][DshWin32]::SetProcessDPIAware()

function Write-Log([string]$Message) {
  if ([string]::IsNullOrEmpty($LogFile)) { return }
  try {
    Add-Content -LiteralPath $LogFile -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message) -Encoding utf8
  } catch { }
}

# Smallest rectangle accepted as "the application window"; anything below is a
# splash / welcome / tool window and must never become the saved state.
$script:MinWidth = 600
$script:MinHeight = 400

# Largest visible titled window owned by the shell process, or IntPtr.Zero.
function Get-ShellWindow {
  $script:bestHandle = [IntPtr]::Zero
  $script:bestArea = 0
  $target = $ParentPid
  $callback = [DshWin32+EnumWindowsProc]{
    param([IntPtr]$handle, [IntPtr]$param)
    $owner = 0
    [void][DshWin32]::GetWindowThreadProcessId($handle, [ref]$owner)
    if ($owner -ne $target) { return $true }
    if (-not [DshWin32]::IsWindowVisible($handle)) { return $true }
    if ([DshWin32]::GetWindowTextLength($handle) -le 0) { return $true }
    $rect = New-Object DshWin32+RECT
    if (-not [DshWin32]::GetWindowRect($handle, [ref]$rect)) { return $true }
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top
    if ($width -lt $script:MinWidth -or $height -lt $script:MinHeight) { return $true }
    $area = $width * $height
    if ($area -gt $script:bestArea) {
      $script:bestArea = $area
      $script:bestHandle = $handle
    }
    return $true
  }
  [void][DshWin32]::EnumWindows($callback, [IntPtr]::Zero)
  return $script:bestHandle
}

# Normal (restored) rectangle plus the maximized flag; $null when the window is
# minimized, hidden, or smaller than the accepted minimum.
function Get-WindowState([IntPtr]$Window) {
  if ([DshWin32]::IsIconic($Window)) { return $null }
  if (-not [DshWin32]::IsWindowVisible($Window)) { return $null }
  $maximized = [DshWin32]::IsZoomed($Window)
  if ($maximized) {
    $placement = New-Object DshWin32+WINDOWPLACEMENT
    $placement.length = [System.Runtime.InteropServices.Marshal]::SizeOf($placement)
    if (-not [DshWin32]::GetWindowPlacement($Window, [ref]$placement)) { return $null }
    $rect = $placement.rcNormalPosition
    return [pscustomobject]@{
      x         = $rect.Left
      y         = $rect.Top
      width     = $rect.Right - $rect.Left
      height    = $rect.Bottom - $rect.Top
      maximized = $true
    }
  }
  $rect = New-Object DshWin32+RECT
  if (-not [DshWin32]::GetWindowRect($Window, [ref]$rect)) { return $null }
  return [pscustomobject]@{
    x         = $rect.Left
    y         = $rect.Top
    width     = $rect.Right - $rect.Left
    height    = $rect.Bottom - $rect.Top
    maximized = $false
  }
}

function Apply-SavedBounds([IntPtr]$Window, $Saved) {
  if ([DshWin32]::IsIconic($Window)) {
    [void][DshWin32]::ShowWindow($Window, 9)  # SW_RESTORE
    Start-Sleep -Milliseconds 250
  }
  $flags = 0x0004 -bor 0x0010                 # SWP_NOZORDER | SWP_NOACTIVATE
  [void][DshWin32]::SetWindowPos($Window, [IntPtr]::Zero, [int]$Saved.x, [int]$Saved.y, [int]$Saved.width, [int]$Saved.height, $flags)
  if ($Saved.maximized) { [void][DshWin32]::ShowWindow($Window, 3) }  # SW_MAXIMIZE
}

function Restore-WindowState([IntPtr]$Window) {
  if (-not (Test-Path -LiteralPath $DataFile)) { Write-Log 'restore skipped: no saved state'; return }
  try { $saved = Get-Content -LiteralPath $DataFile -Raw | ConvertFrom-Json } catch { Write-Log 'restore skipped: unreadable state'; return }
  if (-not $saved) { Write-Log 'restore skipped: empty state'; return }
  if ($null -eq $saved.width -or $null -eq $saved.height) { Write-Log 'restore skipped: incomplete state'; return }
  if ($saved.width -lt $script:MinWidth -or $saved.height -lt $script:MinHeight) {
    Write-Log ("restore skipped: saved rectangle {0}x{1} is a splash window" -f $saved.width, $saved.height)
    return
  }
  # Let the shell finish its own first layout, then apply twice: the launch
  # sequence sometimes resizes the window once more right after showing it.
  Start-Sleep -Milliseconds 900
  Apply-SavedBounds $Window $saved
  Start-Sleep -Milliseconds 1200
  Apply-SavedBounds $Window $saved
  Start-Sleep -Milliseconds 200
  $applied = Get-WindowState $Window
  Write-Log ("restored x={0} y={1} w={2} h={3} maximized={4} -> now {5}" -f $saved.x, $saved.y, $saved.width, $saved.height, $saved.maximized, ($applied | ConvertTo-Json -Compress))
}

Write-Log ("keeper started parentPid={0} enabled={1} data={2}" -f $ParentPid, $Enabled, $DataFile)

$deadline = (Get-Date).AddHours($TimeoutHours)
$restored = $false
$lastJson = ''
$missingTicks = 0

while ((Get-Date) -lt $deadline) {
  $window = Get-ShellWindow
  if ($window -eq [IntPtr]::Zero) {
    $missingTicks++
    # The shell may be restarting under us; give up only after ~30s without it.
    if ($missingTicks -gt 75) { Write-Log 'shell window gone for too long; keeper exits'; break }
    Start-Sleep -Milliseconds $IntervalMs
    continue
  }
  $missingTicks = 0

  if ($Enabled -eq 1) {
    if (-not $restored) {
      Restore-WindowState $window
      $restored = $true
    }
    $state = Get-WindowState $window
    if ($null -ne $state) {
      $json = $state | ConvertTo-Json -Compress
      if ($json -ne $lastJson) {
        $lastJson = $json
        $temporary = "$DataFile.tmp"
        # BOM-less UTF-8: the Host reads this file with JSON.parse, which
        # rejects a leading byte-order mark.
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($temporary, ($state | ConvertTo-Json), $utf8)
        Move-Item -LiteralPath $temporary -Destination $DataFile -Force
        Write-Log ("saved {0}" -f $json)
      }
    }
  }

  Start-Sleep -Milliseconds $IntervalMs
}

Write-Log 'keeper stopped'
