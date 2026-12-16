# Agent PokePets hook (Windows). Forwards the hook event (stdin JSON) to the running app.
# It never blocks or fails the agent: short timeouts, passive responses, always exit 0.
# If the app isn't running and "Wake with agents" is on, a new prompt or session opens it.
param([string]$Agent = "claude", [string]$Event = "")

$ErrorActionPreference = "SilentlyContinue"
function Finish-Hook {
  if ($Agent -eq "cursor" -and $Event -eq "beforeSubmitPrompt") {
    '{"continue":true}'
  } elseif ($Agent -eq "cursor" -or $Agent -eq "copilot" -or $Agent -eq "cline") {
    '{}'
  } elseif ($Agent -eq "antigravity") {
    switch ($Event) {
      "PreToolUse" { '{"decision":"allow"}' }
      "Stop" { '{"decision":"stop"}' }
      default { '{}' }
    }
  }
  exit 0
}
try {
  $homeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
  $dir = Join-Path $homeDir ".agent-pokepets"
  $tokenFile = Join-Path $dir "token"

  # Read stdin as raw bytes so we never mutate a shared console's InputEncoding or fail without a console.
  $ms = New-Object System.IO.MemoryStream
  try {
    $inStream = [Console]::OpenStandardInput()
    if ($null -ne $inStream) {
      $inStream.CopyTo($ms)
    }
  } catch {}
  $bytes = $ms.ToArray()
  $ms.Dispose()

  # Devin loads Claude's hook config as well as its own.
  if ($Agent -eq "claude" -and $env:DEVIN_PROJECT_DIR) { Finish-Hook }

  if (-not (Test-Path -LiteralPath $tokenFile)) {
    Finish-Hook
  }

  $appPathFile = Join-Path $dir "app-path"
  $appPath = if (Test-Path -LiteralPath $appPathFile) { ([System.IO.File]::ReadAllText($appPathFile)).Trim() } else { "" }
  $wakeEnabled = Test-Path -LiteralPath (Join-Path $dir "wake")

  function Try-WakeApp([byte[]]$rawBytes) {
    if (-not $wakeEnabled -or -not $appPath -or -not (Test-Path -LiteralPath $appPath)) { return }
    $text = [System.Text.Encoding]::UTF8.GetString($rawBytes)
    if (($Agent -eq "cursor" -and $Event -eq "beforeSubmitPrompt") -or ($Agent -eq "antigravity" -and $Event -eq "PreInvocation") -or ($Agent -eq "cline" -and $Event -match "^(TaskStart|TaskResume|UserPromptSubmit)$") -or $text -match '"(UserPromptSubmit|SessionStart)"') {
      $workDir = Split-Path -Parent $appPath
      Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
      Start-Process -FilePath $appPath -WorkingDirectory $workDir | Out-Null
    }
  }

  # Fast path: if we know the packaged exe and it isn't running, wake it immediately instead of
  # waiting 1-2 s for Windows' localhost TCP connect-refused retry.
  if ($appPath -and (Test-Path -LiteralPath $appPath)) {
    $procName = [System.IO.Path]::GetFileNameWithoutExtension($appPath)
    $running = Get-Process -Name $procName -ErrorAction SilentlyContinue
    if (-not $running) {
      Try-WakeApp $bytes
      Finish-Hook
    }
  }

  $token = ([System.IO.File]::ReadAllText($tokenFile)).Trim()
  $portFile = Join-Path $dir "port"
  $port = if (Test-Path -LiteralPath $portFile) { ([System.IO.File]::ReadAllText($portFile)).Trim() } else { "47621" }
  if (-not $port) { $port = "47621" }

  # Detect the host terminal / IDE process name for click-to-focus on Windows.
  $winApp = ""
  if ($env:CURSOR_TRACE_ID -or ($env:VSCODE_GIT_ASKPASS_NODE -and $env:VSCODE_GIT_ASKPASS_NODE -match "Cursor")) {
    $winApp = "Cursor"
  } elseif ($env:VSCODE_GIT_ASKPASS_NODE -and $env:VSCODE_GIT_ASKPASS_NODE -match "Devin") {
    $winApp = "Devin"
  } elseif ($env:VSCODE_GIT_ASKPASS_NODE -and $env:VSCODE_GIT_ASKPASS_NODE -match "Windsurf") {
    $winApp = "Windsurf"
  } elseif ($env:VSCODE_GIT_ASKPASS_NODE -and $env:VSCODE_GIT_ASKPASS_NODE -match "Insiders") {
    $winApp = "Code - Insiders"
  } elseif ($env:TERM_PROGRAM -eq "vscode" -or $env:VSCODE_PID -or $env:VSCODE_IPC_HOOK_CLI) {
    $winApp = "Code"
  } elseif ($env:WT_SESSION) {
    $winApp = "WindowsTerminal"
  } elseif ($env:WEZTERM_EXECUTABLE -or $env:TERM_PROGRAM -eq "WezTerm") {
    $winApp = "wezterm-gui"
  } elseif ($env:ALACRITTY_WINDOW_ID -or $env:ALACRITTY_SOCKET) {
    $winApp = "alacritty"
  } elseif ($env:ConEmuPID) {
    $winApp = "ConEmu64"
  } elseif ($env:KITTY_WINDOW_ID) {
    $winApp = "kitty"
  } elseif ($env:TERM_PROGRAM -eq "WarpTerminal") {
    $winApp = "Warp"
  } elseif ($env:TERM_PROGRAM -eq "Hyper") {
    $winApp = "Hyper"
  } elseif ($env:TERM_PROGRAM -eq "Tabby") {
    $winApp = "Tabby"
  } elseif ($env:TERM_PROGRAM -eq "mintty") {
    $winApp = "mintty"
  } elseif ($env:TERM_PROGRAM -eq "zed") {
    $winApp = "Zed"
  }

  $uri = "http://127.0.0.1:$port/hook?agent=$([Uri]::EscapeDataString($Agent))"
  $req = [System.Net.HttpWebRequest]::Create($uri)
  $req.Method = "POST"
  $req.ContentType = "application/json"
  $req.Timeout = 800
  $req.ReadWriteTimeout = 800
  $req.Proxy = $null

  function Add-SafeHeader($request, [string]$name, [string]$value) {
    if (-not $value) { return }
    try { $request.Headers.Add($name, [Uri]::EscapeDataString($value)) } catch {}
  }

  $req.Headers.Add("X-PokePets-Token", $token)
  $req.Headers.Add("X-PokePets-Encoded", "1")
  Add-SafeHeader $req "X-T3-Thread" $env:T3CODE_THREAD_ID
  Add-SafeHeader $req "X-Bundle-Id" $env:__CFBundleIdentifier
  Add-SafeHeader $req "X-Term-Program" $env:TERM_PROGRAM
  Add-SafeHeader $req "X-Codex-Home" $env:CODEX_HOME
  Add-SafeHeader $req "X-Codex-Originator" $env:CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  Add-SafeHeader $req "X-Wt-Session" $env:WT_SESSION
  Add-SafeHeader $req "X-Win-App" $winApp
  if ($Agent -eq "junie") {
    $agentCwd = if ($env:EJ_PROJECT) { $env:EJ_PROJECT } else { (Get-Location).Path }
    Add-SafeHeader $req "X-Agent-Session" $env:MATTERHORN_SESSION_ID
    Add-SafeHeader $req "X-Agent-Cwd" $agentCwd
  } elseif ($Agent -eq "devin") {
    $agentCwd = if ($env:DEVIN_PROJECT_DIR) { $env:DEVIN_PROJECT_DIR } else { (Get-Location).Path }
    Add-SafeHeader $req "X-Agent-Cwd" $agentCwd
  }

  $req.ContentLength = $bytes.Length
  $failedConnect = $false
  try {
    $stream = $req.GetRequestStream()
    if ($bytes.Length -gt 0) { $stream.Write($bytes, 0, $bytes.Length) }
    $stream.Close()
    $resp = $req.GetResponse()
    $resp.Close()
  } catch [System.Net.WebException] {
    $st = $_.Exception.Status
    if ($st -eq [System.Net.WebExceptionStatus]::ConnectFailure -or $st -eq [System.Net.WebExceptionStatus]::Timeout) {
      $failedConnect = $true
    } elseif ($_.Exception.InnerException -is [System.Net.Sockets.SocketException] -and $_.Exception.InnerException.ErrorCode -eq 10061) {
      $failedConnect = $true
    }
  }

  if ($failedConnect) {
    Try-WakeApp $bytes
  }
} catch {
  # Never fail or block the agent.
}
Finish-Hook
