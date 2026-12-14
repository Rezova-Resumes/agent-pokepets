# Installing Agent PokePets (instructions for a coding agent)

You are installing Agent PokePets for the user on their Mac or Windows PC. It is a desktop Pokémon
pet that shows what their Claude Code, Codex and T3 Code agents are doing. Follow these steps in
order. Run every command yourself, check each result, and only ask the user for the steps marked
**User step**.

## 0. Check requirements

**macOS:**
```sh
sw_vers -productVersion   # macOS 13 or newer (Appshots need 14)
node -v                   # v22.13 or newer (v24 recommended)
git --version
xcrun swiftc --version    # Xcode command line tools, to build the small native helper
```

**Windows (PowerShell):**
```powershell
[System.Environment]::OSVersion.Version   # Windows 10 or 11
node -v                                   # v22.13 or newer (v24 recommended)
git --version
```

- If Node is missing or older than 22.13, install it (macOS: `brew install node` or nvm; Windows: `winget install OpenJS.NodeJS.LTS` or nvm-windows) and recheck.
- If `xcrun swiftc` fails, ask the user to run `xcode-select --install` (it opens an installer they confirm) and recheck.
- For experimental Linux builds, follow the [Linux instructions](README.md#linux-experimental) instead of the steps below. Stop here on other systems.

If you're running inside an Electron-based host (T3 Code, VS Code, Cursor), it may set
`ELECTRON_RUN_AS_NODE=1`. That breaks Electron, so clear it before running build and launch commands
(macOS: `env -u ELECTRON_RUN_AS_NODE ...`; Windows PowerShell: `Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue`).

## 1. Get the code

**macOS:**
```bash
mkdir -p ~/code && cd ~/code
git clone https://github.com/Rezova-Resumes/agent-pokepets.git
cd agent-pokepets
```

**Windows (PowerShell):**
```powershell
New-Item -ItemType Directory -Force -Path "$HOME\code" | Out-Null
Set-Location "$HOME\code"
git clone https://github.com/Rezova-Resumes/agent-pokepets.git
Set-Location agent-pokepets
```

The repo is public, so cloning needs no sign-in. If it fails, check the network and retry.
Don't fall back to downloading a prebuilt app from the releases: it isn't signed by Apple or
Microsoft, so macOS and Windows warn about it. A build made on this machine doesn't.

## 2. Install, test and build

**macOS:**
```bash
npm ci
npm test                                        # expect: all tests pass, 0 fail
npm run setup:signing -- release                # once per Mac: this Mac's own signing identity
env -u ELECTRON_RUN_AS_NODE npm run install-app # builds, signs, installs in /Applications
```

`setup:signing` creates a self-signed code-signing certificate for this Mac in its own keychain
under `~/Library/Application Support/Agent PokePets Release Signing/`. macOS ties the app's
permissions to it, so they survive updates. Skip it if that folder already has `identity.json`.
Never copy, upload or commit that folder.

`install-app` checks the new build's signature, quits a running copy of the app gracefully, backs
up the old app and the user's data to `~/Library/Application Support/Agent PokePets Backups/`, and
only then swaps the apps; it reopens the app if it was running. `npm run install-app:rollback`
puts the previous app back. Nothing in the backups is deleted automatically.

A local build isn't quarantined, so macOS opens it without a security prompt. (A `.dmg` shared
over the internet is signed with a self-signed certificate, not a Developer ID: the recipient
has to right-click the app, choose **Open**, and confirm once.)

**Windows (PowerShell):**
```powershell
npm ci
node --test test/windows.test.js test/windows-installer.test.js
npm run install-app:win                         # builds, installs to %LOCALAPPDATA%\Programs\Agent PokePets, adds Start Menu shortcut
```

Quit the installed app from its system tray menu before upgrading. `install-app:win` packages the
app for your Windows architecture (`x64` or `arm64`), stages and verifies a copy, then swaps it into
`%LOCALAPPDATA%\Programs\Agent PokePets` and updates the Start Menu shortcut. If the swap fails,
the installer restores the previous app. Pokémon, settings, and hook configurations stay in place.

Previous builds are kept in `%LOCALAPPDATA%\Programs\Agent PokePets Backups`. To restore the most
recent one, quit the app and run `npm run install-app:win -- -Rollback`. Add `-BackupId <folder-name>`
to choose an older backup, or use `npm run install-app:win -- -From <package-folder>` to install an
already packaged build.

## 3. First launch

**macOS:**
```bash
env -u ELECTRON_RUN_AS_NODE open -a "/Applications/Agent PokePets.app"
```
Check that it's running: `pgrep -fl "Agent PokePets.app/Contents/MacOS/Agent PokePets$"`.

**Windows (PowerShell):**
```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Start-Process "$env:LOCALAPPDATA\Programs\Agent PokePets\Agent PokePets.exe"
```
Check that it's running: `Get-Process -Name "Agent PokePets"`.

**User step:** a "Choose your partner" panel opens next to the pet in the bottom-right corner.
Ask the user to pick a starter Pokémon.

## 4. Connect the agents

T3 Code is detected automatically if it's installed, so no setup is needed for it.

Claude Code and Codex sessions started outside T3 report through hooks. Install them:

```sh
npm run hooks:install
```

What this does:
- Copies the hook script to `~/.agent-pokepets/hook.sh` (macOS) or `%USERPROFILE%\.agent-pokepets\hook.ps1` (Windows).
- Adds the hooks to `~/.claude/settings.json` and `~/.codex/hooks.json`, next to any existing ones.
- Backs up each file first, as `*.pokepets-backup-<time>`.
- Doesn't change any other hooks.

The output should show `"installed": true` for both. If the user had AgentPet installed and
wants it replaced, run `npm run hooks:install -- --remove-agentpet` instead, after asking them.

**User step (Codex only):** Codex skips new hooks until they're approved. Ask the user to open
Codex, run `/hooks` (or open **Settings → Hooks**), and review and trust the Agent PokePets hook
entries. Look for hook.sh (macOS) or hook.ps1 (Windows) in the .agent-pokepets folder. Claude Code hooks work immediately.

## 5. Verify

1. Start a short Claude Code prompt in a terminal, for example `claude -p "say hi"`.
2. Within a few seconds a card should appear above the pet. When the prompt finishes, it turns
   into a green "Ready" card.
3. Right-click the pet. The menu should list Show agents, Party, Settings, Hide pet and Quit.

If no card appears:
- Run `npm run hooks:install` again and check the output.
- Make sure the app is running.
- For Codex, make sure the hooks were trusted in `/hooks`.

## 6. Tell the user how to use it

- **Pet:** click it for the agent list, party and settings. Drag it anywhere, and it walks.
  Control-Option-P (macOS) or Ctrl+Alt+P (Windows) hides or shows it (changeable in Settings ? Keyboard shortcuts).
- **Cards:** click a card above the pet to jump to that thread or terminal.
- **Reopening:** open the app from Launchpad / Spotlight (macOS) or the Start Menu (Windows).
  While "Wake with agents" is on (Settings, on by default), a new Claude Code or Codex prompt also reopens it.
- **Quitting:** use the right-click menu. "Quit until I reopen it" keeps it closed.
- **Progress:** the pet levels up from the tokens their agents use, counted the same way as T3
  Code's usage page. Only usage after installation counts. A wild Pokémon appears every 100M
  tokens. 1 in 20 is shiny.

## Uninstall

**macOS:**
```sh
osascript -e 'quit app "Agent PokePets"'
cd ~/code/agent-pokepets && npm run hooks:uninstall
rm -rf "/Applications/Agent PokePets.app" ~/.agent-pokepets
rm -rf ~/Library/"Application Support/Agent PokePets"   # deletes the user's Pokémon: ask first
```

**Windows (PowerShell):**
```powershell
Get-Process -Name "Agent PokePets" -ErrorAction SilentlyContinue | Stop-Process -Force
Set-Location "$HOME\code\agent-pokepets"; npm run hooks:uninstall
Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "electron.app.Agent PokePets" -ErrorAction SilentlyContinue
Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "Agent PokePets" -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force "$env:LOCALAPPDATA\Programs\Agent PokePets" -ErrorAction SilentlyContinue
Remove-Item -Force "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Agent PokePets.lnk" -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force "$env:USERPROFILE\.agent-pokepets" -ErrorAction SilentlyContinue
# Deletes the user's Pokémon — ask first:
Remove-Item -Recurse -Force "$env:APPDATA\Agent PokePets" -ErrorAction SilentlyContinue
```

## Notes

- **Licensing:** the Pokémon sprites are downloaded on first use, from PokeAPI and from PMD
  SpriteCollab (CC BY-NC 4.0). This is a personal, non-commercial project. Don't publish builds.
- **No network calls for agents:** the app reads local transcripts and T3's database read-only.
  It sends nothing anywhere except sprite downloads from GitHub.
