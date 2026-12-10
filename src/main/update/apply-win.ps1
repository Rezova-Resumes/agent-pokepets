# The Windows update swap (see platform-win.js). Started detached by the app, which then quits.
# Waits for the app to exit, runs install-win.ps1 -From <the verified download> (staged copy,
# previous build kept, rolled back on failure), writes the result for the app's next launch, and
# reopens the app if the user chose "Restart to update".
param(
  [Parameter(Mandatory)][int]$AppPid,
  [Parameter(Mandatory)][string]$From,
  [Parameter(Mandatory)][string]$Installer,
  [Parameter(Mandatory)][string]$Exe,
  [Parameter(Mandatory)][string]$Version,
  [Parameter(Mandatory)][string]$ResultFile,
  [Parameter(Mandatory)][string]$LogFile,
  [switch]$Relaunch
)

$ErrorActionPreference = "Stop"
$result = [ordered]@{ version = $Version; ok = $false }

function Write-Log([string]$Message) {
  Add-Content -LiteralPath $LogFile -Value "$([DateTime]::UtcNow.ToString('o')) $Message" -ErrorAction SilentlyContinue
}

try {
  Write-Log "update to ${Version}: waiting for pid $AppPid to quit"
  $app = Get-Process -Id $AppPid -ErrorAction SilentlyContinue
  if ($app -and -not $app.WaitForExit(120000)) {
    throw "Agent PokePets didn't quit, so nothing was changed."
  }
  & $Installer -From $From *>> $LogFile
  $result.ok = $true
  Write-Log "installed $Version"
} catch {
  $result.error = $_.Exception.Message
  Write-Log "update failed: $($result.error)"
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
