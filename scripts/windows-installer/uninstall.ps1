# Runs inside the uninstaller (installer.nsi), from its temporary folder. Removes the installed app
# (%LOCALAPPDATA%\Programs\Agent PokePets), the earlier builds install-win.ps1 kept for rollback,
# and the shortcuts and startup entries that open that app.
#
# It never touches the user's data: %APPDATA%\Agent PokePets (Pokemon, settings, downloaded
# updates) and %USERPROFILE%\.agent-pokepets (agent hooks) stay, so a reinstall picks them up.
# Shortcuts or startup entries that open anything else, even with our name, are left alone.
# Exit codes: 0 removed, 2 the app is open or an install or update is running, 1 anything else.

$ErrorActionPreference = "Stop"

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

# Moves the folder aside first, so a file in use stops the uninstall before anything is deleted.
# Never follows a link or junction out of it.
function Remove-OwnedFolder([string]$Dir, [string]$Parent, [string]$Id) {
  if (-not (Test-Path -LiteralPath $Dir)) { return }
  $item = Get-Item -LiteralPath $Dir -Force
  if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Expected a normal folder at $Dir, so it was left in place."
  }
  if (Test-ContainsReparsePoint $Dir) { throw "$Dir contains a link or junction, so it was left in place." }
  $aside = Join-Path $Parent ".agent-pokepets-remove-$Id"
  try {
    [IO.Directory]::Move($Dir, $aside)
  } catch {
    throw "Couldn't remove $Dir. A file in it is in use. Close any window or program using it and try again."
  }
  Remove-Item -LiteralPath $aside -Recurse -Force -ErrorAction Continue
  if (Test-Path -LiteralPath $aside) { Write-Warning "Some files in $aside couldn't be deleted. Delete that folder after restarting Windows." }
  Write-Output "Removed $Dir"
}

function Test-OpensApp([string]$Target, [string]$Exe) {
  if (-not $Target) { return $false }
  try { return [IO.Path]::GetFullPath($Target) -eq $Exe } catch { return $false }
}

function Remove-OwnedShortcut($Shell, [string]$Lnk, [string]$Exe) {
  if (-not [IO.File]::Exists($Lnk)) { return }
  if (Test-OpensApp $Shell.CreateShortcut($Lnk).TargetPath $Exe) {
    Remove-Item -LiteralPath $Lnk -Force
    Write-Output "Removed $Lnk"
  } else {
    Write-Output "Left $Lnk alone: it doesn't open the installed Agent PokePets."
  }
}

# "Open at login" (Electron's setLoginItemSettings) writes a Run value whose command is the exe.
function Remove-StartupEntries([string]$Exe) {
  $run = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
  $approved = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"
  if (-not (Test-Path -LiteralPath $run)) { return }
  $key = Get-Item -LiteralPath $run
  foreach ($name in $key.GetValueNames()) {
    $command = [string]$key.GetValue($name)
    $path = if ($command -match '^\s*"([^"]+)"') { $Matches[1] } else { $command.Trim() }
    if (Test-OpensApp $path $Exe) {
      Remove-ItemProperty -LiteralPath $run -Name $name
      if (Test-Path -LiteralPath $approved) { Remove-ItemProperty -LiteralPath $approved -Name $name -ErrorAction SilentlyContinue }
      Write-Output "Removed the startup entry $name"
    }
  }
}

$lock = $null
try {
  if (-not $env:LOCALAPPDATA) { throw "LOCALAPPDATA isn't set, so the app can't be found." }
  $programs = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA "Programs"))
  $target = Join-Path $programs "Agent PokePets"
  $exe = Join-Path $target "Agent PokePets.exe"
  $backups = Join-Path $programs "Agent PokePets Backups"
  $id = [Guid]::NewGuid().ToString("N").Substring(0, 8)

  # The same lock install-win.ps1 holds, so an update can't run halfway through this.
  if ([IO.Directory]::Exists($programs)) {
    try {
      $lock = [IO.File]::Open((Join-Path $programs ".agent-pokepets-install.lock"), "OpenOrCreate", "ReadWrite", "None")
    } catch {
      Write-Output "Agent PokePets is installing an update. Wait a minute, then try again."
      exit 2
    }
  }
  if (Get-Process -Name "Agent PokePets" -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }) {
    Write-Output "Agent PokePets is open. Quit it from its tray icon menu, then try again."
    exit 2
  }

  Remove-OwnedFolder $target $programs "$id-app"
  Remove-OwnedFolder $backups $programs "$id-backups"

  $shell = New-Object -ComObject WScript.Shell
  Remove-OwnedShortcut $shell (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Agent PokePets.lnk") $exe
  Remove-OwnedShortcut $shell (Join-Path ([Environment]::GetFolderPath("Desktop")) "Agent PokePets.lnk") $exe
  Remove-StartupEntries $exe
  exit 0
} catch {
  Write-Output "Error: $($_.Exception.Message)"
  exit 1
} finally {
  if ($lock) {
    $lock.Dispose()
    Remove-Item -LiteralPath (Join-Path $programs ".agent-pokepets-install.lock") -Force -ErrorAction SilentlyContinue
  }
}
