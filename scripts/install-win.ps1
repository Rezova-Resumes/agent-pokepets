# Install a verified Windows build, or restore a previous install. App data stays in APPDATA.
[CmdletBinding(DefaultParameterSetName = "Build")]
param(
  [Parameter(ParameterSetName = "Build")]
  [ValidateSet("auto", "x64", "arm64")]
  [string]$Arch = "auto",

  [Parameter(Mandatory, ParameterSetName = "From")]
  [string]$From,

  [Parameter(Mandatory, ParameterSetName = "Rollback")]
  [switch]$Rollback,

  [Parameter(ParameterSetName = "Rollback")]
  [ValidatePattern('^[0-9]{8}T[0-9]{9}Z-[0-9a-f]{8}$')]
  [string]$BackupId
)

$ErrorActionPreference = "Stop"

function Get-PackageManifest([string]$Root) {
  $rootItem = Get-Item -LiteralPath $Root -Force
  if (-not $rootItem.PSIsContainer -or ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Expected a normal package directory at $Root"
  }

  $pending = New-Object 'System.Collections.Generic.Stack[string]'
  $pending.Push($rootItem.FullName)
  $manifest = @{}
  while ($pending.Count -gt 0) {
    foreach ($item in Get-ChildItem -LiteralPath ($pending.Pop()) -Force) {
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Package contains a symbolic link or junction: $($item.FullName)"
      }
      if ($item.PSIsContainer) {
        $pending.Push($item.FullName)
      } else {
        $relative = $item.FullName.Substring($rootItem.FullName.Length + 1)
        $manifest[$relative] = (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash
      }
    }
  }

  foreach ($required in @("Agent PokePets.exe", "resources\app.asar")) {
    if (-not $manifest.ContainsKey($required) -or (Get-Item -LiteralPath (Join-Path $Root $required)).Length -eq 0) {
      throw "Missing or empty package file: $required in $Root"
    }
  }
  return $manifest
}

function Assert-VerifiedCopy([string]$Root, [hashtable]$Expected) {
  $actual = Get-PackageManifest $Root
  if ($actual.Count -ne $Expected.Count) {
    throw "Package file count differs in $Root"
  }
  foreach ($file in $Expected.Keys) {
    if ($actual[$file] -ne $Expected[$file]) {
      throw "Package file differs from the source: $file in $Root"
    }
  }
}

# True if anything under $Root is a symbolic link or junction (Remove-Item could follow it).
function Test-ContainsReparsePoint([string]$Root) {
  $pending = New-Object 'System.Collections.Generic.Stack[string]'
  $pending.Push($Root)
  while ($pending.Count -gt 0) {
    foreach ($item in Get-ChildItem -LiteralPath ($pending.Pop()) -Force) {
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $true }
      if ($item.PSIsContainer) { $pending.Push($item.FullName) }
    }
  }
  return $false
}

# Keeps only the newest backup. Only our own backup folders (by name) are removed, never links,
# and a folder that can't be removed is left with a warning; the install has already succeeded.
function Remove-OldBackups([string]$Root) {
  if (-not (Test-Path -LiteralPath $Root -PathType Container)) { return }
  if ((Get-Item -LiteralPath $Root -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { return }
  $old = Get-ChildItem -LiteralPath $Root -Directory -Force |
    Where-Object { $_.Name -cmatch '^[0-9]{8}T[0-9]{9}Z-[0-9a-f]{8}$' } |
    Sort-Object Name -Descending | Select-Object -Skip 1
  foreach ($dir in $old) {
    try {
      if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "it's a link" }
      if (Test-ContainsReparsePoint $dir.FullName) { throw "it contains a link" }
      Remove-Item -LiteralPath $dir.FullName -Recurse -Force -ErrorAction Stop
      Write-Host "Removed old backup $($dir.Name)"
    } catch {
      Write-Warning "Kept old backup $($dir.FullName): $($_.Exception.Message)"
    }
  }
}

# Match this installation by full path. Dev builds and other copies may use the same process name.
function Assert-AppClosed([string]$Exe) {
  $running = Get-Process -Name "Agent PokePets" -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $Exe }
  if ($running) {
    throw "Quit Agent PokePets from its system tray menu and run this command again."
  }
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$programs = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA "Programs"))
$target = Join-Path $programs "Agent PokePets"
$exe = Join-Path $target "Agent PokePets.exe"
$backupRoot = Join-Path $programs "Agent PokePets Backups"
$id = [DateTime]::UtcNow.ToString("yyyyMMddTHHmmssfffZ") + "-" + [Guid]::NewGuid().ToString("N").Substring(0, 8)
$stage = Join-Path $programs ".agent-pokepets-stage-$id"
$backup = Join-Path $backupRoot $id
$startMenu = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
$shortcut = Join-Path $startMenu "Agent PokePets.lnk"
$stagedShortcut = Join-Path $startMenu ".agent-pokepets-stage-$id.lnk"
$oldShortcut = Join-Path $startMenu ".agent-pokepets-previous-$id.lnk"
$wake = Join-Path $env:USERPROFILE ".agent-pokepets\wake"
$pausedWake = "$wake.paused-by-windows-install"

$null = [IO.Directory]::CreateDirectory($programs)
try {
  $lock = [IO.File]::Open((Join-Path $programs ".agent-pokepets-install.lock"), "OpenOrCreate", "ReadWrite", "None")
} catch {
  throw "Couldn't lock the Windows installation folder. Close any other PokéPets installer and try again. $($_.Exception.Message)"
}

$stagingStarted = $false
$wakePaused = $false
$previousMoved = $false
$replacementMoved = $false
$keepShortcutBackup = $false
try {
  # Recover the wake flag if the last installer was interrupted. This filename is only ours.
  if ([IO.File]::Exists($pausedWake)) {
    if ([IO.File]::Exists($wake)) { [IO.File]::Delete($pausedWake) }
    else { [IO.File]::Move($pausedWake, $wake) }
  }

  if ($Rollback) {
    if (-not $BackupId -and (Test-Path -LiteralPath $backupRoot -PathType Container)) {
      $latest = Get-ChildItem -LiteralPath $backupRoot -Directory |
        Where-Object { $_.Name -cmatch '^[0-9]{8}T[0-9]{9}Z-[0-9a-f]{8}$' } |
        Sort-Object Name -Descending | Select-Object -First 1
      if ($latest) { $BackupId = $latest.Name }
    }
    if (-not $BackupId) { throw "No previous Windows installation was found in $backupRoot." }
    $source = Join-Path $backupRoot $BackupId
  } elseif ($From) {
    $source = (Resolve-Path -LiteralPath $From).ProviderPath
  } else {
    if ($Arch -eq "auto") {
      $osArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
      $Arch = if ($osArch -eq "Arm64") { "arm64" } else { "x64" }
    }

    # An Electron-based host may set this, which breaks Electron during packaging.
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
    Push-Location $repoRoot
    try {
      $pkgScript = if ($Arch -eq "arm64") { "package:win:arm64" } else { "package:win" }
      npm.cmd run $pkgScript
      if ($LASTEXITCODE -ne 0) { throw "npm run $pkgScript failed with exit code $LASTEXITCODE" }
    } finally {
      Pop-Location
    }
    $source = Join-Path $repoRoot "dist\Agent PokePets-win32-$Arch"
  }

  $manifest = Get-PackageManifest $source
  if (Test-Path -LiteralPath $stage) { throw "Staging path already exists: $stage" }
  $stagingStarted = $true
  Copy-Item -LiteralPath $source -Destination $stage -Recurse -Force
  Assert-VerifiedCopy $stage $manifest

  # Create the replacement shortcut before changing the app or the existing shortcut.
  $null = [IO.Directory]::CreateDirectory($startMenu)
  $shell = New-Object -ComObject WScript.Shell
  $link = $shell.CreateShortcut($stagedShortcut)
  $link.TargetPath = $exe
  $link.WorkingDirectory = $target
  $link.IconLocation = "$exe,0"
  $link.Description = "Desktop Pokemon pet for your coding agents"
  $link.Save()
  if (-not [IO.File]::Exists($stagedShortcut)) { throw "Couldn't stage the Start Menu shortcut." }

  if ([IO.File]::Exists($wake)) {
    [IO.File]::Move($wake, $pausedWake)
    $wakePaused = $true
  }
  Assert-AppClosed $exe

  if (Test-Path -LiteralPath $target) {
    $targetItem = Get-Item -LiteralPath $target -Force
    if (-not $targetItem.PSIsContainer -or ($targetItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Expected a normal install directory at $target"
    }
    $null = [IO.Directory]::CreateDirectory($backupRoot)
    $backupItem = Get-Item -LiteralPath $backupRoot -Force
    if ($backupItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "The backup directory cannot be a symbolic link or junction: $backupRoot"
    }
    Write-Host "Keeping the previous app at $backup"
    [IO.Directory]::Move($target, $backup)
    $previousMoved = $true
  }

  try {
    [IO.Directory]::Move($stage, $target)
    $replacementMoved = $true
    Assert-VerifiedCopy $target $manifest
    if ([IO.File]::Exists($shortcut)) {
      [IO.File]::Replace($stagedShortcut, $shortcut, $oldShortcut)
    } else {
      [IO.File]::Move($stagedShortcut, $shortcut)
    }
  } catch {
    $installError = $_
    try {
      if ($replacementMoved) { [IO.Directory]::Move($target, $stage) }
      if ($previousMoved) { [IO.Directory]::Move($backup, $target) }
      if ([IO.File]::Exists($oldShortcut)) {
        if ([IO.File]::Exists($shortcut)) { [IO.File]::Replace($oldShortcut, $shortcut, $stagedShortcut) }
        else { [IO.File]::Move($oldShortcut, $shortcut) }
      }
    } catch {
      $keepShortcutBackup = $true
      throw "Install failed: $($installError.Exception.Message) Automatic recovery failed: $($_.Exception.Message) Check $target and $backup before retrying."
    }
    throw $installError
  }

  Write-Host "Installed Agent PokePets to $target"
  Write-Host "Start Menu shortcut: $shortcut"
  try { Remove-OldBackups $backupRoot } catch { Write-Warning "Couldn't prune old backups: $($_.Exception.Message)" }
} finally {
  try {
    if ($wakePaused -and [IO.File]::Exists($pausedWake)) {
      if ([IO.File]::Exists($wake)) { [IO.File]::Delete($pausedWake) }
      else { [IO.File]::Move($pausedWake, $wake) }
    }
  } finally {
    # Only remove our verified staging location, never the installed app or its backups.
    if ($stagingStarted -and (Test-Path -LiteralPath $stage)) {
      $resolved = (Get-Item -LiteralPath $stage -Force).FullName
      if ([IO.Path]::GetDirectoryName($resolved) -eq $programs -and [IO.Path]::GetFileName($resolved) -eq ".agent-pokepets-stage-$id") {
        Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction Continue
      }
    }
    if ([IO.File]::Exists($stagedShortcut)) { Remove-Item -LiteralPath $stagedShortcut -Force -ErrorAction Continue }
    if (-not $keepShortcutBackup -and [IO.File]::Exists($oldShortcut)) {
      Remove-Item -LiteralPath $oldShortcut -Force -ErrorAction Continue
    }
    $lock.Dispose()
  }
}
