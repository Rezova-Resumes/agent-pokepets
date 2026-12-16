# Agent PokePets

Stop switching terminals to check on your coding agents. A card above your desktop Pokémon tells you when an agent needs input or has a result to review. Click it to return to the thread or app.

## Install with your coding agent (recommended)

The app isn't signed by Apple or Microsoft yet, so the downloads below show a security warning the first time you open them. A copy built on your own machine doesn't, because nothing marks it as downloaded. The easiest way to get one is to ask the coding agent you already use (Claude Code, Codex, T3 Code, Cursor…) to build and install it. Paste this into it:

```text
Install Agent PokePets for me. Clone https://github.com/Rezova-Resumes/agent-pokepets
and follow INSTALL-FOR-AGENTS.md in that repo step by step. Build it from source on this
machine; don't download a prebuilt app. Run the commands yourself and only stop to ask me
for the steps marked "User step".
```

It takes a few minutes. The agent checks for Node 22.13+ (and the Xcode command line tools on macOS), runs the tests, builds and installs the app, and connects Claude Code and Codex. You'll be asked to:

- pick your starter Pokémon when the pet appears
- on macOS, confirm the Xcode command line tools installer if they're missing
- in Codex, trust the Agent PokePets hooks once (`/hooks`)

Hook changes are backed up next to the original files first. Every step is in [INSTALL-FOR-AGENTS.md](INSTALL-FOR-AGENTS.md) if you want to read it first or run it yourself.

## Download

<!-- downloads:start · written by npm run release; edit readmeDownloads in scripts/lib/release-core.mjs -->
| System and setup | Available builds |
| --- | --- |
| [macOS 13+ · Apple silicon](#get-started-on-mac) | **[Download DMG](https://github.com/Rezova-Resumes/agent-pokepets/releases/latest/download/Agent-PokePets-mac-arm64.dmg)** |
| [Windows 10/11](#windows-1011) | **[x64 installer](https://github.com/Rezova-Resumes/agent-pokepets/releases/latest/download/Agent-PokePets-Setup-win-x64.exe) · [ARM64 installer](https://github.com/Rezova-Resumes/agent-pokepets/releases/latest/download/Agent-PokePets-Setup-win-arm64.exe)** |
| [Linux · experimental](#linux-experimental) | **[x64 tar.gz](https://github.com/Rezova-Resumes/agent-pokepets/releases/latest/download/Agent-PokePets-linux-x64.tar.gz) · [ARM64 tar.gz](https://github.com/Rezova-Resumes/agent-pokepets/releases/latest/download/Agent-PokePets-linux-arm64.tar.gz)** |

[Release notes, all files and checksums](https://github.com/Rezova-Resumes/agent-pokepets/releases/latest)
<!-- downloads:end -->

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/agent-cards.png" width="340">
    <img src="docs/screenshots/agent-demo.gif" width="760" alt="As Claude Code finishes the checkout tests, the card above the pet changes from a blue spinner to a green check marked Ready for review.">
  </picture>
</p>

**Example:** While Claude Code runs the checkout tests, the card shows a blue spinner. When it turns green, click **Fix checkout totals** to review the result. An amber **Needs you** card means the agent is waiting for input. [See all three states](docs/screenshots/agent-cards.png).

## First launch

Pick a starter, then start a task in your usual coding tool. **T3 Code** threads appear automatically. For standalone tools, [check which hooks to install](#supported-agents) first. Click your pet to see **Agents**, switch Pokémon in **Party**, or open **Settings**. Your starter earns XP as you work.

### Get started on Mac

Open the DMG, drag **Agent PokePets** to **Applications**, and launch it there. The Mac build requires Apple silicon and macOS 13 or later.

<details>
<summary>Mac says Apple could not verify the app</summary>

The Mac build is locally signed and hasn’t been notarized by Apple. Check that you downloaded it from [this project’s releases](https://github.com/Rezova-Resumes/agent-pokepets/releases). If you trust the file, try opening it once, then go to **System Settings → Privacy & Security**. Find Agent PokePets, choose **Open Anyway**, and confirm **Open**. [Apple’s illustrated instructions](https://support.apple.com/en-us/102445) show where to look.

If macOS reports malware or a damaged file, stop.

</details>

### Windows 10/11

If [Download](#download) lists an installer, choose **x64** for Intel or AMD, or **ARM64** for Windows on Arm. Check **Settings → System → About → System type** if unsure. Run the installer and choose whether to add a desktop shortcut. It installs for your account and adds a Start menu entry.

<details>
<summary>Windows or my browser warns about the download</summary>

The installer and app are unsigned. If your browser flags an uncommon download, verify the source and filename before continuing. If SmartScreen says **Windows protected your PC**, choose **More info** to check the file. Only choose **Run anyway** if you trust it. [Microsoft explains the warning](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation).

If Windows blocks the app without that option, leave your protections enabled. Smart App Control and organizational policies can prevent unsigned apps from running.

</details>

<details>
<summary>Build from source on Windows</summary>

With Git and Node.js 22.13+ installed, run these commands in PowerShell.

```powershell
git clone https://github.com/Rezova-Resumes/agent-pokepets.git
cd agent-pokepets
npm ci
npm run install-app:win
```

Open **Agent PokePets** from Start.

</details>

[Portable ZIP, updates and uninstall](docs/user-guide.md#windows-installation-options)

### Linux (experimental)

Use an X11 or XWayland desktop. If [Download](#download) lists a tarball, choose **x64** for Intel or AMD, or **ARM64** for 64-bit ARM. Extract it, open a terminal in the extracted folder and run `./"Agent PokePets"`.

<details>
<summary>Linux won’t start or reports a sandbox error</summary>

Check that GTK 3, NSS, ALSA and GBM are installed. Some systems restrict the sandbox Electron needs. If it fails, keep sandboxing enabled and [report the error](https://github.com/Rezova-Resumes/agent-pokepets/issues) with your distribution, version and desktop environment.

Standalone hooks need `/usr/bin/curl`. Quick Chat requires a supported system keyring. Updates are manual. Open at login, wake with agents and Appshots are unavailable.

</details>

<details>
<summary>Build from source on Linux</summary>

With Git and Node.js 22.13+ installed, run the following in a terminal.

```sh
git clone https://github.com/Rezova-Resumes/agent-pokepets.git
cd agent-pokepets
unset ELECTRON_RUN_AS_NODE
npm ci
npm run package:linux
"./dist/Agent PokePets-linux-x64/Agent PokePets"
```

On ARM64, use `npm run package:linux:arm64` and replace `linux-x64` with `linux-arm64` in the path.

</details>

<details>
<summary>Verify a download on any platform</summary>

Find your file’s exact name in `SHA256SUMS` on the same release. From the download folder, replace `FILENAME` with your file’s name.

- **Mac Terminal** — `shasum -a 256 "FILENAME"`
- **Windows PowerShell** — `Get-FileHash -Algorithm SHA256 "FILENAME"`
- **Linux terminal** — `sha256sum "FILENAME"`

Compare all 64 characters, ignoring capitalization. If they differ, don’t open the file.

</details>

## Supported agents

| Where you run your agent | Live cards | Setup |
| --- | --- | --- |
| T3 Code, including Kiro | Yes | Start a thread. Monitoring works without signing in. |
| Claude Code outside T3 | Yes | Install hooks in **Settings → Hooks**. |
| Codex outside T3 | Yes | Install hooks, then approve them in Codex. |
| Antigravity outside T3 | Yes | Enable the optional Antigravity hook. |
| GitHub Copilot outside T3 | Yes, in source builds | Enable GitHub Copilot in **Settings → Hooks**. Use the Copilot session target in VS Code or Copilot CLI. |
| Cursor outside T3 | Yes, in source builds | Enable Cursor in **Settings → Hooks** and start a new chat. |
| OpenCode outside T3 | Yes, in source builds | Install the OpenCode plugin in **Settings → Hooks** and restart OpenCode for live cards and token XP. |
| Kiro CLI v3 outside T3 | Yes, in source builds | Enable Kiro CLI v3 in **Settings → Hooks** for cards. Local session logs provide estimated XP automatically. |
| Junie CLI outside T3 | Yes, in source builds | Enable Junie CLI in **Settings → Hooks** for cards. Local usage logs provide token XP. |
| Devin Desktop (formerly Windsurf) and Devin CLI outside T3 | Yes, in source builds | Enable Devin and Windsurf in **Settings → Hooks** for cards. The local session store provides token XP. |
| Cline CLI and VS Code extension | Yes, in source builds | Enable Cline in **Settings → Hooks** for cards. Local Cline sessions provide token XP. |
| Pi outside T3 | Yes, in source builds | Enable the Pi extension in **Settings → Hooks** for cards. Pi's session logs provide token XP. |

Copilot CLI earns token XP from local usage logs. VS Code Copilot Chat can earn XP when its debug logs are written to disk. Cursor earns XP when its stop hook reports token counts while PokePets is running. [See how token XP works for each agent](docs/user-guide.md#what-it-reads).

To check a hook, start a task outside T3 and look for its card above your pet. If you have **Settings → Agents → Setup guide** (not in v0.2.0), **Hooks installed** changes to **Verified** when PokePets receives activity. [Troubleshoot hooks](docs/user-guide.md#install-or-remove-agent-hooks).

T3 subagents share their parent’s card by default. If the parent is interrupted or cancelled, workers still running or waiting for input get their own cards. Turn on **Settings → Agents → Subagent threads** to show separate cards. On Linux, opening T3 threads requires a registered `t3code://` handler. Terminal cards can open the project folder.

## Send a follow-up

For a standalone Claude Code session like the one in the demo, click the card and reply in your terminal.

For **T3 Code threads**, choose **Connect** under **Settings → Quick Chat** (**T3 Code sign-in** in v0.2.0). On Mac, press **Option-Space**, pick a thread and ask for a regression test. If the agent is busy, your text waits until it finishes. [Quick Chat shortcuts and options](docs/user-guide.md#quick-chat).

<img src="docs/screenshots/quick-chat.png" width="392" alt="Quick Chat draft asking for a regression test for the rounding bug.">

## FAQ

**What does it read?** The app checks local T3 thread data for status and local usage logs for XP. It downloads sprites on first use. Quick Chat sends messages and attachments to T3 when you press Send. [Review data sources and permissions](docs/user-guide.md#what-it-reads).

**What runs in the background?** The app checks T3 every two seconds and scans usage logs every 20 seconds. To stop monitoring, quit from the Poké Ball menu. If enabled, turn off **Wake with agents** to keep the app closed.

**How do I level up?** Your active Pokémon earns 1 XP per 25,000 tokens by default. Every 100 million tokens brings a wild encounter. Adjust the thresholds in Settings, or switch Pokémon in **Party** to train another one. [See evolution rules and bonuses](docs/user-guide.md#game).

**Will my version look like this?** The demo and screenshots use sample data from the development branch. Check the [release notes](https://github.com/Rezova-Resumes/agent-pokepets/releases/latest) for what’s available in your build. Appshots require macOS 14 or later.

## Guides

[User guide](docs/user-guide.md) · [Installation for coding agents](INSTALL-FOR-AGENTS.md) · [Development and releases](docs/development.md)

## Credits

Party and panel sprites come from [PokeAPI/sprites](https://github.com/PokeAPI/sprites). Desktop sprites come from the artists at [PMD SpriteCollab](https://github.com/PMDCollab/SpriteCollab) (CC BY-NC 4.0). Pokémon is © Nintendo, Game Freak and The Pokémon Company. This is a personal project. Please don’t redistribute it with the sprites.
