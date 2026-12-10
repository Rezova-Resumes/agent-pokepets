# The Windows update swap (see platform-win.js). Started detached by the app, which then quits.
# Waits for the app to exit, checks the downloaded zip against the SHA256 the app verified from
# the release's SHA256SUMS, unpacks it into a fresh folder, runs install-win.ps1 -From that folder
# (staged copy, previous build kept, rolled back on failure), writes the result for the app's next
# launch, and reopens the app if the user chose "Restart to update". Files unpacked earlier are
# never installed: only what comes out of the checked zip, right now.
param(
  [Parameter(Mandatory)][int]$AppPid,
  [Parameter(Mandatory)][string]$Zip,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$Sha256,
  [Parameter(Mandatory)][string]$Installer,
  [Parameter(Mandatory)][string]$Exe,
  [Parameter(Mandatory)][string]$Version,
  [Parameter(Mandatory)][string]$ResultFile,
  [Parameter(Mandatory)][string]$LogFile,
  [switch]$Relaunch
)

$ErrorActionPreference = "Stop"
$result = [ordered]@{ version = $Version; ok = $false }
$fresh = $null

function Write-Log([string]$Message) {
  Add-Content -LiteralPath $LogFile -Value "$([DateTime]::UtcNow.ToString('o')) $Message" -ErrorAction SilentlyContinue
}

# The folder in the unpacked zip that holds the app: the top, or its one subfolder.
function Get-PackageRoot([string]$Dir) {
  if (Test-Path -LiteralPath (Join-Path $Dir "Agent PokePets.exe") -PathType Leaf) { return $Dir }
  $subs = @(Get-ChildItem -LiteralPath $Dir -Directory -Force)
  if ($subs.Count -eq 1 -and (Test-Path -LiteralPath (Join-Path $subs[0].FullName "Agent PokePets.exe") -PathType Leaf)) { return $subs[0].FullName }
  throw "The download doesn't contain Agent PokePets.exe"
}

try {
  Write-Log "update to ${Version}: waiting for pid $AppPid to quit"
  $app = Get-Process -Id $AppPid -ErrorAction SilentlyContinue
  if ($app -and -not $app.WaitForExit(120000)) {
    throw "Agent PokePets didn't quit, so nothing was changed."
  }

  $actual = (Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $Sha256) { throw "The downloaded update changed since it was checked, so nothing was changed." }

  $fresh = Join-Path (Split-Path -Parent $Zip) ("install-" + [Guid]::NewGuid().ToString("N"))
  $null = New-Item -ItemType Directory -Path $fresh
  # tar.exe ships with Windows 10 1803 and later and reads zip files.
  $tar = Join-Path $env:SystemRoot "System32\tar.exe"
  & $tar -xf $Zip -C $fresh *>> $LogFile
  if ($LASTEXITCODE -ne 0) { throw "Couldn't unpack the download (tar exit code $LASTEXITCODE)." }

  & $Installer -From (Get-PackageRoot $fresh) *>> $LogFile
  $result.ok = $true
  Write-Log "installed $Version"
} catch {
  $result.error = $_.Exception.Message
  Write-Log "update failed: $($result.error)"
} finally {
  if ($fresh -and (Test-Path -LiteralPath $fresh)) {
    Remove-Item -LiteralPath $fresh -Recurse -Force -ErrorAction SilentlyContinue
  }
}

$result.at = [DateTime]::UtcNow.ToString("o")
try {
  $tmp = "$ResultFile.tmp"
  [IO.File]::WriteAllText($tmp, ($result | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
  Move-Item -LiteralPath $tmp -Destination $ResultFile -Force
} catch {
  Write-Log "couldn't write the result: $($_.Exception.Message)"
}

if ($Relaunch -and (Test-Path -LiteralPath $Exe)) {
  Start-Process -FilePath $Exe
}
