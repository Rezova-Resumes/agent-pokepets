# Agent PokePets hook (Windows). Forwards the hook event (stdin JSON) to the running app.
# It never blocks or fails the agent: short timeouts, no output, always exit 0.
# If the app isn't running and "Wake with agents" is on, a new prompt or session opens it.
param([string]$Agent = "claude")

$ErrorActionPreference = "SilentlyContinue"
try {
  $homeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
  $dir = Join-Path $homeDir ".agent-pokepets"
  $tokenFile = Join-Path $dir "token"
  if (-not (Test-Path -LiteralPath $tokenFile)) {
    [void][Console]::In.ReadToEnd()
    exit 0
  }

  [Console]::InputEncoding = [System.Text.Encoding]::UTF8
  $payload = [Console]::In.ReadToEnd()
  if ($null -eq $payload) { $payload = "" }

  $token = ([System.IO.File]::ReadAllText($tokenFile)).Trim()
  $portFile = Join-Path $dir "port"
  $port = if (Test-Path -LiteralPath $portFile) { ([System.IO.File]::ReadAllText($portFile)).Trim() } else { "47621" }
  if (-not $port) { $port = "47621" }

  # Detect the host terminal / IDE process name for click-to-focus on Windows.
  $winApp = ""
  if ($env:CURSOR_TRACE_ID -or ($env:VSCODE_GIT_ASKPASS_NODE -and $env:VSCODE_GIT_ASKPASS_NODE -match "Cursor")) {
    $winApp = "Cursor"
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
  $req.Timeout = 1000
  $req.ReadWriteTimeout = 1000
  $req.Proxy = $null
  $req.Headers.Add("X-PokePets-Token", $token)
  if ($env:T3CODE_THREAD_ID) { $req.Headers.Add("X-T3-Thread", $env:T3CODE_THREAD_ID) }
  if ($env:__CFBundleIdentifier) { $req.Headers.Add("X-Bundle-Id", $env:__CFBundleIdentifier) }
  if ($env:TERM_PROGRAM) { $req.Headers.Add("X-Term-Program", $env:TERM_PROGRAM) }
  if ($env:CODEX_HOME) { $req.Headers.Add("X-Codex-Home", $env:CODEX_HOME) }
  if ($env:WT_SESSION) { $req.Headers.Add("X-Wt-Session", $env:WT_SESSION) }
  if ($winApp) { $req.Headers.Add("X-Win-App", $winApp) }

  $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
  $req.ContentLength = $bytes.Length
  $connRefused = $false
  try {
    $stream = $req.GetRequestStream()
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Close()
    $resp = $req.GetResponse()
    $resp.Close()
  } catch [System.Net.WebException] {
    if ($_.Exception.Status -eq [System.Net.WebExceptionStatus]::ConnectFailure) {
      $connRefused = $true
    } elseif ($_.Exception.InnerException -is [System.Net.Sockets.SocketException] -and $_.Exception.InnerException.ErrorCode -eq 10061) {
      $connRefused = $true
    }
  }

  if ($connRefused -and (Test-Path -LiteralPath (Join-Path $dir "wake"))) {
    if ($payload -match '"(UserPromptSubmit|SessionStart)"') {
      $appPathFile = Join-Path $dir "app-path"
      if (Test-Path -LiteralPath $appPathFile) {
        $appPath = ([System.IO.File]::ReadAllText($appPathFile)).Trim()
        if ($appPath -and (Test-Path -LiteralPath $appPath)) {
          Start-Process -FilePath $appPath | Out-Null
        }
      }
    }
  }
} catch {
  # Never fail or block the agent.
}
exit 0
