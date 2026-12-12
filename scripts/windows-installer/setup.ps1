# Runs inside the Windows installer (installer.nsi), from its temporary folder. Checks the embedded
# release ZIP against the SHA-256 compiled into the installer, unpacks it with Windows' tar.exe (as
# the in-app updater does), and installs it with install-win.ps1 -From: staged copy, verified,
# previous build kept, rolled back on failure, Start Menu shortcut.
# Exit codes: 0 installed, 2 the installed app is open, 1 anything else (the reason is printed).
param(
  [Parameter(Mandatory)][string]$Zip,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$Sha256,
  [Parameter(Mandatory)][string]$Installer
)

$ErrorActionPreference = "Stop"
$work = $null
try {
  if (-not $env:LOCALAPPDATA) { throw "LOCALAPPDATA isn't set, so there's nowhere to install." }
  $exe = Join-Path ([IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA "Programs"))) "Agent PokePets\Agent PokePets.exe"
  # Only this install counts; other copies (an unzipped build, a dev build) can keep running.
  if (Get-Process -Name "Agent PokePets" -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }) {
    Write-Output "Agent PokePets is open. Quit it from its tray icon menu, then try again."
    exit 2
  }

  $actual = (Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $Sha256) { throw "The installer is damaged: its app archive doesn't match the checksum it was built with. Download the installer again." }

  $work = Join-Path (Split-Path -Parent $Zip) ("app-" + [Guid]::NewGuid().ToString("N"))
  $null = New-Item -ItemType Directory -Path $work
  # tar.exe ships with Windows 10 1803 and later and reads ZIP files.
  $tar = Join-Path $env:SystemRoot "System32\tar.exe"
  if (-not (Test-Path -LiteralPath $tar -PathType Leaf)) { throw "Windows' tar.exe is missing ($tar). Update Windows 10 to version 1803 or later." }
  & $tar -xf $Zip -C $work
  if ($LASTEXITCODE -ne 0) { throw "Couldn't unpack the app (tar exit code $LASTEXITCODE)." }

  # The release ZIP holds exactly one folder, "Agent PokePets-win32-<arch>".
  $top = @(Get-ChildItem -LiteralPath $work -Force)
  if ($top.Count -ne 1 -or -not $top[0].PSIsContainer -or -not (Test-Path -LiteralPath (Join-Path $top[0].FullName "Agent PokePets.exe") -PathType Leaf)) {
    throw "The app archive has unexpected contents."
  }

  & $Installer -From $top[0].FullName
  exit 0
} catch {
  Write-Output "Error: $($_.Exception.Message)"
  exit 1
} finally {
  if ($work -and (Test-Path -LiteralPath $work)) {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  }
}
