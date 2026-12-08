# Packages Agent PokePets for Windows, installs it to %LOCALAPPDATA%\Programs\Agent PokePets,
# and creates a Start Menu shortcut.
param(
  [ValidateSet("auto", "x64", "arm64")]
  [string]$Arch = "auto"
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
  if ($Arch -eq "auto") {
    $osArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
    $Arch = if ($osArch -eq "arm64") { "arm64" } else { "x64" }
  }

  # Clear ELECTRON_RUN_AS_NODE in case we were invoked from an Electron-based host.
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

  # Stop any running instance before replacing files.
  $running = Get-Process -Name "Agent PokePets" -ErrorAction SilentlyContinue
  if ($running) {
    $running | Stop-Process -Force
    Start-Sleep -Milliseconds 600
  }

  $pkgScript = if ($Arch -eq "arm64") { "package:win:arm64" } else { "package:win" }
  npm run $pkgScript
  if ($LASTEXITCODE -ne 0) { throw "npm run $pkgScript failed with exit code $LASTEXITCODE" }

  $src = Join-Path $repoRoot "dist\Agent PokePets-win32-$Arch"
  $dst = Join-Path $env:LOCALAPPDATA "Programs\Agent PokePets"

  if (Test-Path -LiteralPath $dst) {
    Remove-Item -LiteralPath $dst -Recurse -Force
  }
  New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
  Copy-Item -LiteralPath $src -Destination $dst -Recurse -Force

  $exe = Join-Path $dst "Agent PokePets.exe"
  if (-not (Test-Path -LiteralPath $exe)) { throw "Expected executable not found: $exe" }

  # Create Start Menu shortcut (the app updates it with its AppUserModelId on first launch for toast notifications).
  $startMenu = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
  $lnkPath = Join-Path $startMenu "Agent PokePets.lnk"
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($lnkPath)
  $shortcut.TargetPath = $exe
  $shortcut.WorkingDirectory = $dst
  $shortcut.IconLocation = "$exe,0"
  $shortcut.Description = "Desktop Pokemon pet for your coding agents"
  $shortcut.Save()

  Write-Host "Installed Agent PokePets ($Arch) to $dst"
  Write-Host "Start Menu shortcut: $lnkPath"
} finally {
  Pop-Location
}
