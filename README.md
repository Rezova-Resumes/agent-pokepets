# Agent PokePets

See which coding agent needs you without cycling through terminals. Your desktop Pokémon hops when a run needs input or finishes. Click its card to jump back into the thread or app.

**[Download the latest release](https://github.com/Rezova-Resumes/agent-pokepets/releases/latest)** · [Mac](#get-started-on-mac) · [Windows](#windows-1011) · [Linux](#linux-experimental) · [First launch](#first-launch)

<!-- downloads:start · written by npm run release; edit readmeDownloads in scripts/lib/release-core.mjs -->
**Download:** [Mac · Apple silicon (v0.2.0)](https://github.com/Rezova-Resumes/agent-pokepets/releases/download/v0.2.0/Agent-PokePets-0.2.0-arm64.dmg)

All files and checksums: [latest release](https://github.com/Rezova-Resumes/agent-pokepets/releases/latest). The latest release has no [Windows](#windows-1011) or [Linux](#linux-experimental) download yet. Use the source install in that section.
<!-- downloads:end -->

Mac builds need Apple silicon and macOS 13+. Windows builds need Windows 10 or 11.

<p align="center">
  <img src="docs/screenshots/agent-cards.png" width="340" alt="Three cards above the desktop pet. Cart styles are ready for review, search tests are running, and checkout totals need approval.">
</p>

**Which thread do you open first?** Click the amber checkout card to review the approval request in your agent. Leave the search tests running and come back to the green review card when you're ready.

## First launch

If your computer shows a warning, check that you downloaded Agent PokePets from [this project's GitHub releases](https://github.com/Rezova-Resumes/agent-pokepets/releases). Only continue if you trust the download. If your system reports malware or a damaged file, stop.

**Mac — “Apple could not verify…”** The app is locally signed and Apple hasn’t notarized it. After trying to open it from Applications, go to **System Settings → Privacy & Security**. Find Agent PokePets under Security, click **Open Anyway**, then confirm **Open**. [See Apple’s screenshot](https://support.apple.com/en-us/102445).

**Windows — “Windows protected your PC”** The Windows installer and app are unsigned. If SmartScreen shows this message, select **More info**, check the filename, then choose **Run anyway** if available. Your browser may also warn that the file isn’t commonly downloaded; keep it only if it came from this project’s releases. If Windows blocks the app without a **Run anyway** option, for example because Smart App Control is on, leave your security settings enabled. Smart App Control has no per-app exception, so Agent PokePets can’t run on that PC yet. [Why Windows shows this warning](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation).

<details>
<summary>Check the download against SHA256SUMS</summary>

Find your file’s exact name in `SHA256SUMS` on the same release. In the download folder, replace `FILENAME` below with the name of the file you downloaded.

- **Mac Terminal** — `shasum -a 256 "FILENAME"`
- **Windows PowerShell** — `Get-FileHash -Algorithm SHA256 "FILENAME"`
- **Linux terminal** — `sha256sum "FILENAME"`

Compare all 64 characters, ignoring capitalization. If they differ, don’t open the file.

</details>

## Get started on Mac

1. Open the DMG and drag **Agent PokePets** into **Applications**. If macOS can’t verify it, see [First launch](#first-launch).
2. Launch the app and pick a starter. Drag your pet anywhere on the desktop. Click it to open **Agents**, **Party**, or **Settings**.
3. Start a run in **T3 Code**. Its threads appear automatically. For standalone **Claude Code**, **Codex**, or **Antigravity**, install the matching hook in **Settings → Hooks**. Approve Codex hooks in Codex too.

## Windows 10/11

1. Download the Windows installer from the links at the top: **x64** for Intel or AMD, **ARM64** for Windows on Arm. **Settings → System → About → System type** shows which one you have. If no Windows link is listed, the latest release doesn’t have a Windows build yet; install from source below.
2. Run `Agent-PokePets-Setup-win-….exe`. It’s unsigned, so Windows may warn first; see [First launch](#first-launch). It installs for your Windows account only, without administrator rights, into `%LOCALAPPDATA%\Programs\Agent PokePets`, and adds Agent PokePets to the Start menu.
3. On the last page, leave **Open Agent PokePets now** checked. Check **Add a desktop shortcut** if you want one. Pick a starter and connect your agents as on Mac.

The installed app updates itself from **Settings → App → Updates**. Running the installer again replaces the app and keeps your Pokémon and settings.

**Uninstall** from **Settings → Apps** (**Installed apps** on Windows 11, **Apps & features** on Windows 10): choose Agent PokePets, then **Uninstall**. It removes the app, its Start menu and desktop shortcuts, and the previous version kept for rollback. Your Pokémon, settings and agent hooks stay in your user profile. To remove the hooks too, use **Settings → Hooks** in the app before uninstalling.

<details>
<summary>Prefer no installer? Use the portable ZIP</summary>

The same release has `Agent-PokePets-<version>-win32-x64.zip` and `…-win32-arm64.zip`. Extract the entire ZIP to a writable folder and open **Agent PokePets.exe**. Keep the other files beside it. SmartScreen may warn when you first open it.

For in-app updates, place the extracted folder in `%LOCALAPPDATA%\Programs` and rename it to `Agent PokePets`. The executable should be directly inside `%LOCALAPPDATA%\Programs\Agent PokePets`. Other locations require manual updates.

</details>

<details>
<summary>No Windows build in the latest release? Install from source with Git and Node.js 22.13+</summary>

In PowerShell, run

```powershell
git clone https://github.com/Rezova-Resumes/agent-pokepets.git
cd agent-pokepets
npm ci
npm run install-app:win
```

Open **Agent PokePets** from Start, choose a starter, and connect your agents as above. An agent can also follow the [source installation guide](INSTALL-FOR-AGENTS.md).

</details>

## Linux (experimental)

Use an X11 or XWayland desktop with GTK 3, NSS, ALSA and GBM. Standalone agent hooks need `/usr/bin/curl`. Quick Chat needs a working system keyring.

1. Download the Linux tarball from the links at the top: **x64** for Intel or AMD, **ARM64** for 64-bit ARM. If no Linux link is listed, build from a checkout as shown below.
2. Extract the archive and open **Agent PokePets** inside the extracted folder. From a terminal in that folder, run `./"Agent PokePets"`.
3. Pick a starter. T3 links use your desktop’s registered URL handler. For terminal sessions, the card opens the project folder when available.

Updates are manual. Open at login, wake with agents, and Appshots are unavailable.

<details>
<summary>No Linux archive yet? Build from a checkout with Linux support</summary>

With Node.js 22.13+ installed, run these commands in the project folder.

```sh
npm ci
npm run package:linux
"./dist/Agent PokePets-linux-x64/Agent PokePets"
```

On ARM64, use `npm run package:linux:arm64` and replace `linux-x64` with `linux-arm64` in the path.

</details>

## Send a follow-up from your desktop

Connect **Settings → T3 Code sign-in** for Quick Chat. On Mac, press **Option-Space** (check **Settings → Keyboard shortcuts** if it’s already taken), choose the checkout thread, and ask for a regression test. If the agent is busy, T3 queues your message.

<img src="docs/screenshots/quick-chat.png" width="392" alt="Quick Chat draft asking for a regression test for the rounding bug.">

## Grow your party

The Pokémon on your desktop earns XP from agent tokens. Switch companions in **Party** to train a different one. By default, every 100 million tokens brings a wild encounter. You can change that threshold in **Settings**.

<img src="docs/screenshots/party.png" width="310" alt="Party showing Charmeleon and a wild encounter waiting to be caught."> <img src="docs/screenshots/pokedex.png" width="310" alt="Pokédex showing caught Pokémon and silhouettes of missing species.">

Screenshots use sample data from `main`, which can include features newer than the latest release.

## Privacy and access

Agent PokePets reads local T3 thread data for status and local usage logs for XP. Kiro threads in T3 Code get status cards. Standalone Kiro sessions contribute XP only. Monitoring T3 works without signing in. Quick Chat requires permission to send messages through T3. The app downloads sprites on first use.

<details>
<summary><strong>Agent integrations, controls, game mechanics, and permissions on main</strong></summary>

## What it reads

| Source | How | Click opens |
| --- | --- | --- |
| T3 Code threads (any agent T3 runs) | T3's state database, read-only, every 2 s | The exact thread (`t3code://threads/<env>/<thread>`) |
| Claude Code outside T3 | Hooks in `~/.claude/settings.json` | The terminal app it runs in |
| Codex outside T3 | Hooks in `~/.codex/hooks.json` (approve them once in Codex's hook settings) | The exact Codex Desktop thread, or the terminal app for CLI sessions |
| Antigravity outside T3 | Opt-in hooks in `~/.gemini/config/hooks.json` | Antigravity, or the terminal app for CLI sessions when detected |
| Tokens | `~/.claude/projects`, `~/.codex/sessions`, Antigravity (`~/.gemini/antigravity/brain`, `~/.gemini/antigravity-cli/brain`, `~/.t3/userdata/providers/antigravity`), and Kiro (`~/.kiro/sessions`) transcripts | |

Tokens are counted the way T3 Code's usage page counts them: fresh input + cache reads + cache writes + output, with Claude's repeated content blocks and Codex's repeated or forked events removed. Only usage after the first launch counts.

## Game

- Pick a starter. The pet on your desktop earns 1 XP per 25,000 tokens. Level = ∛XP, so Lv 16 ≈ 102M tokens and Lv 36 ≈ 1.17B.
- Bonus XP: every run that finishes (its card turns green) adds 0.5% of the current level, for up to 20 runs a day. The first finished run of each day also adds 1% per day of your streak, up to 7%; a day without one starts the streak over. Bonuses are shares of a level, so they count the same at Lv 60 as at Lv 10, and they never bring encounters (only tokens do). Subagent cards and failed runs don't count.
- In the last 1M tokens before a wild encounter, grass rustles beside the pet.
- A wild encounter is saved every 100M tokens, from all nine generations (the 974 with PMD sprites). Click **Catch** on its card to watch the catch, or **Choose** if you have multiple Pokémon to pick from. 1 in 20 is shiny.
- Trainer stars: each Pokémon is worth 1 star, its first evolution +1 and its second evolution +2. At 50 stars legendary and mythical Pokémon can appear, at 100 shinies become 1 in 16, and at 200 you pick 1 of 2 wild Pokémon.
- The desktop pet uses Pokémon Mystery Dungeon sprites and acts out what your agents are doing: idles and glances around while they work, hops when one needs you or finishes, winces when a run fails, naps a minute after everything stops, looks at your cursor, and walks the way you drag it.
- Level evolutions happen at their game level. Stone, trade and friendship evolutions use fixed levels (28, 34, 22). Branches like Eevee wait for you to pick. An Everstone stops evolution.
- Thresholds are adjustable in Settings.

## Use

- Thread cards stack above the pet, like ChatGPT pets: working (spinner), needs you (amber), ready for review (green check). Click a card to open the thread; hover a finished one for × to dismiss. Hover the pet to see up to 6.
- Ready cards clear automatically when Codex Desktop or T3 records that you have seen that specific reply. On Windows, PokePets relies on T3’s read mark because it cannot tell whether T3 was in the foreground. Claude Code outside T3 keeps its Ready card until you open or dismiss it, or continue the conversation.
- Under the timestamp, a parent card shows how many subagents have finished in the current T3 run. Up to six workers get a segment each. Amber means a worker needs you, red means one failed, and green means all finished. The parent keeps spinning until its own work finishes. When the total is unknown, the card shows the active count. The **Show subagent threads** setting also shows linked T3 workers as individual threads.
- Near the top of the screen the cards flip below the pet.
- The panel's footer shows today at a glance: your streak (from day 2), finished runs out of 20 and today's tokens. Hover it for the breakdown.
- Click the header's Pokémon, or the footer, for the **Trainer card**: today's streak and runs, tokens per day by agent (week, month or all time), runs finished, how fast you answer agents that need you, your busiest hours, and a journey of catches and evolutions. Daily token totals go back 45 days; runs, reply times and busiest hours count from this version on.
- Party → **Pokédex** shows every species by generation. Ones you haven't caught are silhouettes; click one for details, or **Show in party** for one you have.
- Click the pet for the agent list, party and settings. Drag it anywhere; it walks in the direction you carry it and lands with a bounce. Control-Option-P (macOS) or Ctrl+Alt+P (Windows) hides or shows it. Change the shortcut in Settings → Keyboard shortcuts.
- Click the menu-bar (macOS) or system-tray (Windows) Poké Ball for the same panel; right-click for the menu.
- Control-Option-Shift-Q (macOS) or Ctrl+Alt+Shift+Q (Windows) quits the app, the same as **Quit** in that menu. Change or turn it off in Settings → Keyboard shortcuts.

## Sounds

Settings → Pet → Sounds plays your desktop Pokémon's cry: **Needs you** when an agent needs your input, **All** also when you catch or evolve a Pokémon. It's off by default, and several agents needing you at once is one cry. Volume sits under it. Cries come from the [PokeAPI cries](https://github.com/PokeAPI/cries) repo, downloaded the first time each one plays and cached in the profile's `cries` folder.

## Quick Chat

Press Option-Space (Control-Option-Q if ChatGPT, Codex or Raycast was running when you first got this version) to open a small composer attached to the pet. Press it again, or Escape, to close it; your draft stays in memory (never on disk) and focus goes back to the app you were in. It needs the T3 Code sign-in below.

- It opens under the pet, centered on it, with the thread cards above the pet. If the screen is short there, the pet moves up a little (or the card stack gets shorter) until Quick Chat closes; that temporary spot is never saved, and dragging the pet meanwhile sets a new one. Only on a very small display does it go beside the pet.
- Type and press Return to send; Shift-Return adds a line. The model picker sits next to Send; your model and thinking effort are remembered.
- A fresh Quick Chat goes to a new thread in No project (T3's scratch folder) with Approval required. The options button (⌘,) shows the project, thread, thinking effort, runtime mode and other model options. ⌘1–5 open the pickers directly; arrows, typing to filter, Return and Escape work inside them.
- Anything that isn't the default (another project, an existing thread, a higher mode) shows as an amber pill above the text box, with × to undo it, and a dot on the options button.
- Only modes your T3 sign-in allows are offered. A message to an existing thread is always queued: a running agent is never steered or interrupted. Threads that run with more access than your sign-in has are shown but can't be picked.
- Each send happens once. While one is in flight Send is disabled. If T3's answer is lost, sending the same message again reuses its request id, so T3 doesn't start a second agent.
- Images: paste, drop, or click + (⌘O). PNG, JPEG, GIF and WebP, up to 8 per message and 10 MB each; larger screenshots are shrunk to fit. Thumbnails appear above the controls; click one or press Delete to remove it. Images are uploaded to T3 only when you press Send, and closing Quick Chat discards them (your text stays).
- Images to an existing thread ask first: T3 sends them right away, which steers the agent if it's running, and that send can't be retried safely. New threads with images are as retry-safe as text.
- The new thread shows up as a working card on the pet straight away.
- Change or turn off the shortcut in Settings → Keyboard shortcuts. Development builds start with it off.
- `npm run screens:quickchat` renders it in light and dark mode with long names, checks the layout and saves screenshots to `dist/quickchat-screens`.

### Appshots

An Appshot is a picture of one app window, added to Quick Chat as an image. It's off until you turn it on in Settings → Appshots (macOS 14 or later).

- Take one by pressing both Command keys together (Command+Command), or with Control-Option-A. If Quick Chat is closed, it captures the front window of the app in front; if Quick Chat is open, it captures the app you were in before opening it. Only that one window is captured, never the whole screen.
- It shows up in Quick Chat like a pasted image: a placeholder while capturing, then a thumbnail you can click to remove. Nothing is sent until you press Send, and closing Quick Chat discards it. It's kept in memory only, never written to disk or logged.
- Turning Appshots on asks macOS for Screen Recording. Command+Command also needs Input Monitoring, asked for when you turn it on; the helper watches only modifier keys. Settings shows whether each is allowed, with a button to the right System Settings pane. macOS may need the app to be quit and reopened after you allow one.
- ChatGPT also uses Command+Command. If it's running the first time you turn Appshots on, Command+Command starts off and Control-Option-A is the way to take one; you can turn it on later.
- Turning Appshots off stops the native helper and releases Control-Option-A.

## T3 Code sign-in

Settings → T3 Code sign-in → Connect opens T3 Code's approval page in your browser. There you pick what Agent PokePets may do, from Read only to Full access; Approval required is the safest level that can still start threads. T3 enforces that level on every thread the app starts, so the app can't raise it. The sign-in lasts 30 days. Disconnect ends it on T3's side too.

- The app only connects to T3 at the address in `~/.t3/userdata/server-runtime.json` (or `$T3CODE_HOME`), only over http on 127.0.0.1, localhost or [::1], and only if T3's sign-in metadata matches that address. The sign-in uses PKCE, a random state and T3's issuer check, on a one-time listener on 127.0.0.1.
- The token stays in the main process. It's stored encrypted in the profile's data folder as `t3-auth.bin`, with the key in the login Keychain under the profile's app name, so the installed app and dev builds sign in separately. macOS may ask once for Keychain access after you install a new build.
- `npm run verify:keychain` checks this against the real Keychain: dev and packaged test profiles each get their own key and can't decrypt each other's data. It never starts the installed profile and removes the Keychain items it creates.
- Nothing polls T3 for this. Projects, threads and models are fetched when needed and cached for 10 minutes.

</details>

<details>
<summary><strong>Development, signing, updates, and releases</strong></summary>

## Develop

```sh
npm install
npm test
npm run e2e                                # launches a throwaway dev build; needs a desktop session
npm run shots:sheets                       # Trainer card, Pokédex, footer, Sounds and the pet's encounter hint, light and dark, from sample data
npm start                                  # "Agent PokePets Dev": its own data, hook dir and port
POKEPETS_DATA_DIR=/tmp/pp POKEPETS_DEBUG=1 npm start   # throwaway data, adds "Add tokens" buttons
POKEPETS_HEADLESS=1 ...                    # invisible, click-through windows that never take focus (for agents and scripts)
npm run install-app                        # package, sign and install in /Applications, staged; keeps the old app (see Signing)
npm run install-app:win                    # Windows: installs to %LOCALAPPDATA%\Programs\Agent PokePets
```

Development builds never share state with the installed app:

| | Installed app | `npm start` | `POKEPETS_DATA_DIR=<dir>` |
| --- | --- | --- | --- |
| Saves, settings, usage | `Application Support/Agent PokePets` | `Application Support/Agent PokePets Dev` | `<dir>` |
| Hook dir, port | `~/.agent-pokepets`, 47621 | `~/.agent-pokepets-dev`, 47622 | `<dir>/app-dir`, random |
| Claude/Codex hooks, login item | Managed | Never touched | Never touched |

The app name also keys Electron's Keychain storage, so credentials added later stay separate. The hook script always reports to the installed app, so only it installs hooks; terminal sessions show up in dev builds only through T3. A dev build refuses to start if `POKEPETS_DATA_DIR` points at the installed app's data.

Global shortcuts start off in `npm start` builds and are saved separately from the installed app's. If you turn one on while the installed app uses the same combo, both respond to it; Settings warns about this, so pick a different combo for the dev build.

### Native helper

`native/helper/main.swift` is a small Swift program, `pokepets-helper`, for the few things Electron can't do: report and (only when you turn a feature on) request the Input Monitoring and Screen Recording permissions, notice Command+Command with a listen-only tap on modifier keys, and capture one window to memory. The app starts it only while a feature needs it and talks to it with JSON lines on stdin/stdout (`src/main/native.js`); it exits when the app does. It has no dependencies; building it needs the Xcode command line tools (`xcode-select --install`). `npm run package` builds it into `dist/helper/` and puts it in the app's `Contents/Resources`.

macOS ties those permissions to an app's code signature. An ad hoc signature changes with every build, so permissions granted to one build don't carry over to the next. So both the released app and a separate dev app for testing are signed with local self-signed certificates (see [Signing](#signing)). For testing permission features, use the dev app:

```sh
npm run package:dev                        # dist/Agent PokePets Dev-darwin-arm64/Agent PokePets Dev.app
npm run probe:dev-permissions              # what it can do, launched as macOS would launch it
npm run probe:dev-permissions -- --request # also shows macOS's permission prompts
npm run probe:dev-permissions -- --live    # then press both Command keys over a window: a real Appshot, never sent
```

On macOS 14, asking for Screen Recording shows a prompt but doesn't add the app to System Settings → Privacy & Security → Screen & System Audio Recording, so add it there with **+** (Settings → Appshots says so and has a **Show in Finder** button). Permissions follow the signing identity, not the build: in testing, both Input Monitoring and Screen Recording stayed on across rebuilds and restarts of the dev app.

It has its own bundle id (`com.osirispatience.agent-pokepets.dev`), name, data (`Application Support/Agent PokePets Dev App`), hook dir (`~/.agent-pokepets-devapp`), port 47623, Keychain item and permissions, and like `npm start` it never touches hooks or the login item. `scripts/sign-dev.mjs` signs it with the dev identity and refuses anything but the dev app.

### Signing

Two local self-signed code-signing identities, one per app, each in its own keychain (never the login keychain, never trusted system-wide, private key created non-exportable). Each signs only its own bundle id, with its own certificate, and the result is checked against its exact designated requirement, which is what macOS ties permissions to.

Identities are per Mac and live only on it: nothing about them is in the repository. Each folder holds the keychain, its random password, the certificate and `identity.json`, which records the certificate's SHA-1; all readable only by you.

| | Release (installed app) | Dev app |
|---|---|---|
| Identity | "Agent PokePets Release (Local)" | "Agent PokePets Local" |
| Folder | `~/Library/Application Support/Agent PokePets Release Signing/` | `~/Library/Application Support/Agent PokePets Dev Signing/` |
| Bundle id | `com.osirispatience.agent-pokepets` | `com.osirispatience.agent-pokepets.dev` |
| Signed by | `npm run release -- prepare`, `npm run install-app`, `scripts/sign-release.mjs` | `npm run package:dev` (`scripts/sign-dev.mjs`) |

```sh
npm run setup:signing -- release           # once per Mac (or dev): create this Mac's identity
npm run setup:signing -- release --show    # what this Mac signs with
npm run setup:signing -- release --adopt   # record an identity made before identity.json existed
```

Signing adds the keychain to the search list for a few seconds and puts the exact previous list back. Passwords reach `security` on stdin, never its command line, and are redacted from errors. Release builds check the app, the zip and the dmg for keychains, keys and the keychain password before anything is committed. Don't export, upload or commit the keys; delete an identity by deleting its folder (and then grant permissions again after the next build).

### Installing a build

`npm run install-app` (or `node scripts/install-app.mjs install --from dist/release/<v>/Agent-PokePets-<v>-arm64.zip`) installs a release-signed build in `/Applications` without deleting anything:

1. checks the build: bundle id, no dev marker, valid signatures with this Mac's release identity, no signing material; a zip must match the `SHA256SUMS` beside it
2. copies it to a hidden staging folder in `/Applications` and checks the copy
3. pauses "Wake with agents" and quits the running app gracefully (never force-quits; if it doesn't quit, nothing changes)
4. backs up the app's data folder, `~/.agent-pokepets` and the agents' hook configs, and checks every copy
5. moves the old app into the backup and the new one into place, checks it, and reopens it if it was running; if anything fails, even writing its log on a full disk, the old app goes back

One install runs at a time: a lock file next to the app (`.pokepets-install.lock`, holding the installer's pid) stops a second one, and the app doesn't start an install-on-Quit while `npm run install-app` holds it. "swapping" is recorded before the first move, so if an installer is killed between the two moves, the next install puts the previous app back first.

The in-app updater runs these same steps (`src/main/update/install-core.js` and `mac-install.js`; see [Updates](#updates)), checking the new build against the running app's signature instead of this Mac's identity.

Backups are in `~/Library/Application Support/Agent PokePets Backups/<time>/`. Only the newest is kept: after an install succeeds, older backups are deleted (a failed install deletes nothing). On Windows the same goes for `%LOCALAPPDATA%\Programs\Agent PokePets Backups`. `npm run install-app:status` lists them; `npm run install-app:rollback [-- <time>]` puts the previous app back (data is left alone; its copy is in the backup's `data/`).

The first release signed this way replaces an ad-hoc-signed install, so grant Input Monitoring and Screen Recording once more; later releases signed with the same identity keep them. On macOS 14, add the app with **+** in Screen & System Audio Recording if it isn't listed.

## Updates

The installed Mac and Windows apps can update from GitHub releases. Linux requires manual updates. `npm start`, the dev app and any `POKEPETS_DATA_DIR` profile never check or install updates (Settings → App → Updates says "Off in development builds").

- It checks GitHub's Releases API 30 seconds after launch and then every 6 hours, with no sign-in, no user data and a generic User-Agent. Offline or rate-limited checks fail quietly and try again later. Stable releases only, unless **Settings → Advanced → Beta updates** is on (then prereleases too). Turning it off drops a beta that's already downloaded, and a beta is never installed while it's off.
- A newer release is downloaded in the background into the profile's data folder (`Application Support/Agent PokePets/updates/`), checked against the release's `SHA256SUMS`, unpacked and verified. Settings → App → Updates then shows **Update to x.y.z is ready · Restart**, and the menu-bar menu gets **Update to x.y.z…**.
- Nothing restarts on its own. **Restart** waits until no agent card is working or waiting and Quick Chat is closed ("Restarts when your agents are idle"), with **Cancel**. A normal Quit also installs a ready update, without reopening (not when macOS is logging out or shutting down); turn that off with **Settings → Advanced → Update when quitting**. No notifications.
- The swap runs after the app has quit, in a detached process that waits for its pid to exit. On macOS it's the app's own binary with `ELECTRON_RUN_AS_NODE=1` running `src/main/update/applier.js`, which uses the same staged install as `npm run install-app` (see [Installing a build](#installing-a-build)): verify, stage next to the app, pause "Wake with agents", back up the data and hook configs, swap, roll back on failure, reopen. The result is in `updates/last-apply.json` (shown in Settings if it failed) and the swap's log in `updates/apply.log`. Backups go to `Agent PokePets Backups/` like a manual install, and only the newest is kept.
- On Windows it's `apply-win.ps1` (PowerShell, because Windows won't move the app's folder while its own binary runs). It checks the kept zip against the hash verified from `SHA256SUMS`, unpacks it into a fresh folder and runs `scripts/install-win.ps1 -From` that folder, so files that sat unpacked since the download are never what gets installed. It only updates an app installed in `%LOCALAPPDATA%\Programs\Agent PokePets`.

**What makes a download trusted.** On macOS a build is installed only if it satisfies the **running app's own designated requirement** (`codesign --verify --deep --strict -R=<requirement>`, the rule Squirrel.Mac uses; the requirement is read from the running process), its native helper satisfies the running helper's, it matches `SHA256SUMS`, and it has the same bundle id, name and the release's version. Today that means "signed with the same local release identity as the app you have". Windows builds aren't signed yet, so there the only check is `SHA256SUMS`, fetched over https from the same GitHub release as the zip; that's weaker: anyone who can publish a release on the repo can ship a Windows update.

**Switching to an Apple Developer ID.** Apps signed with today's local identity only accept updates signed with that same identity, so the first Developer ID release fails the check. Settings then says "x.y.z is signed differently from the app you have. Install this update by hand." with a **Download** button to the release page; it's never bypassed. Install that one release by hand by dragging it from the dmg into Applications (`scripts/install-app.mjs` won't take it, since it requires this Mac's local identity), and grant Input Monitoring and Screen Recording again. From then on every Developer ID release satisfies the new app's requirement (`anchor apple generic` plus the team id), so updates work again. The same applies today to a build you signed yourself with `npm run install-app`: each Mac's local identity is its own, so GitHub releases (signed on the release Mac) show up as "install by hand" there. A refused version is downloaded once, not at every check.

**Releases the updater needs.** It looks for `Agent-PokePets-<v>-arm64.zip` (macOS, Apple silicon) or `Agent-PokePets-<v>-win32-<x64|arm64>.zip` plus `SHA256SUMS` in a published, non-draft release whose tag is `v<version>`; prereleases must be `-beta.N` versions and stable releases mustn't be. `npm run release` builds the signed macOS ZIP and DMG, unsigned Windows ZIPs and installers, and experimental Linux tarballs on the Mac. Windows and Linux builds are packaged with the same allowlist and checks (app.asar is exactly the tracked files at the release version, no dev marker, no signing material). Install the first Mac or Windows version with the updater by hand. Later versions can update in place.

**Testing it** without a real release, on a copy of the app in a temporary folder:

```sh
npm run package && npm run sign:release
npm run e2e:update      # a build signed by someone else, a bad checksum, a good update with Restart and with Quit
```

It runs the release-signed copy in a throwaway profile with `POKEPETS_DEBUG=1` and `POKEPETS_UPDATE_FEED=<folder>`, a fake feed laid out as `<folder>/releases.json` (GitHub's JSON) plus `<folder>/v<version>/<files>`. The feed variable is honored only by a packaged build in a `POKEPETS_DATA_DIR` profile with `POKEPETS_DEBUG=1`; the installed profile ignores it, and a test profile refuses to update an app in `/Applications` or `~/Applications`. The script checks that `/Applications` and the real backups folder are unchanged.

## Release

On macOS, run `npm run downloads` for local Windows and Linux previews (`npm run downloads -- --windows` or `-- --linux` for one platform). It builds x64 and ARM64 archives, extracts and verifies each one, builds a Windows installer around each verified ZIP, and writes `SHA256SUMS` in a fresh `dist/downloads-*` folder. These carry the current package version and a `-local` filename marker. The command creates no tags or releases. Use the versioned release process below for public builds. Packaging checks that `app.asar` matches tracked files, so new files must be committed (or at least staged) first.

The Windows installer (`scripts/windows-installer/`) is built with NSIS 3.13. `scripts/lib/nsis.mjs` downloads a pinned bundle (native `makensis` for macOS and Linux) into `dist/tools/` on first use and checks its SHA-256 before unpacking. Nothing is installed system-wide. The installer embeds the release ZIP uncompressed. The build checks that the installer holds those bytes, and the installer checks their SHA-256 again before installing them with `scripts/install-win.ps1`, the same step in-app updates use.

People download the DMG, the Windows installers and the Linux tarballs by hand, so those files have names without a version (`Agent-PokePets-mac-arm64.dmg`, `Agent-PokePets-Setup-win-<x64|arm64>.exe`, `Agent-PokePets-linux-<x64|arm64>.tar.gz`). README links to them through `releases/latest/download/`, so the links follow each stable release. The ZIPs for in-app updates keep their versioned names. A stable `prepare` rewrites the download block at the top of this README, between the `downloads:start` and `downloads:end` comments, to list only the files that release has. The release commit includes that change. Betas leave README alone because they don’t become the latest release.

```sh
npm run release -- prepare patch --dry-run   # full build and checks, nothing committed or published
npm run release -- prepare minor             # on a clean, up-to-date main: bump, test, build, tag locally
npm run release -- prepare minor --beta      # 0.2.0-beta.1; again with "patch --beta" for beta.2
npm run release -- publish 0.2.0             # asks you to type the version, then publishes
npm run release -- abort 0.2.0               # drops an unpublished prepared release
npm run package && npm run sign:release && npm run verify:upgrade   # rehearse an upgrade on a copy of your data
```

`prepare` runs `npm ci`, the unit and e2e tests, builds the native helper from source, and packages the app with only its runtime files (`package.json`, `src/`, `data/`, `assets/hook.sh`; see `scripts/lib/package-policy.mjs`) plus the helper. It signs it with the release identity and checks the version, bundle id, the exact signature (designated requirement) of the app and its helper, and that the helper is the one just built. It also checks that `app.asar` holds exactly the tracked, allowed files, unchanged and with nothing that looks like a credential. It then starts the app in a throwaway profile, builds the Mac ZIP and DMG, Windows ZIPs and installers and experimental Linux tarballs for x64 and ARM64, and writes `SHA256SUMS` and release notes to `dist/release/<v>/`. For stable versions it updates README’s download links. Finally it commits `Release v<v>` (version files, plus README when its links changed) and tags it, both locally only. If it fails or you press Ctrl-C before the commit, it undoes its changes; after that, or if it was killed, run `abort`.

`publish` re-checks the files against their checksums, that the repo is public (the in-app updater reads releases without signing in), and asks you to type the version. It pushes the release commit and tag in one atomic push and creates a **draft** release. Then it uploads the files, downloads them again to compare checksums, and only then publishes the draft (as a prerelease for betas). If anything fails, such as the network, run `publish` again: it skips what's already done, replaces half-uploaded or mismatched files, and never makes a second release.

`abort` removes only what `prepare` made: the annotated tag (checked by its message and commit), the release commit when it only changes the version and sits directly on `origin/main` on no other branch, the version bump, and `dist/release/<v>`. Anything else makes it stop without changing anything.

Releases keep the bundle id and app name, so saves and settings carry over when the new app replaces the old one in Applications. `npm run verify:upgrade` checks that on a copy of your data: it runs the packaged build on copies of your save files and checks every Pokémon, XP, the Pokédex, settings, usage history and the hook folder survive, without touching the originals. The app is signed with a local self-signed certificate and not notarized, so macOS may ask you to confirm the first launch in System Settings → Privacy & Security.

</details>

<details>
<summary><strong>Install or remove agent hooks</strong></summary>

Install hooks from Settings or with `npm run hooks:install`. Both keep existing AgentPet hooks. To explicitly replace AgentPet's hooks, run `npm run hooks:install -- --remove-agentpet`. Remove Agent PokePets hooks with `npm run hooks:uninstall`. Every change backs up the file next to it as `*.pokepets-backup-<time>`.

If you installed Codex hooks before Failed cards supported usage limits, run `npm run hooks:install` again to add the new hook. Review and trust it in Codex if prompted.

Enable Antigravity in **Settings → Hooks → Antigravity → Install**, or run `npm run hooks:install -- --antigravity`. To remove it, use the same Settings row or run `npm run hooks:uninstall -- --antigravity`. The [Antigravity hooks](https://antigravity.google/docs/hooks/) report work, explicit agent questions, and how a turn ended. Completed cards stay until opened, dismissed, or expired. The hooks don't report other approval dialogs, whether a conversation was read, or token totals.

</details>

## Credits

Party/panel sprites come from [PokeAPI/sprites](https://github.com/PokeAPI/sprites); desktop pet sprites come from [PMD SpriteCollab](https://github.com/PMDCollab/SpriteCollab) (CC BY-NC 4.0, credit to its artists). Both are downloaded on first use. Pokémon is © Nintendo, Game Freak and The Pokémon Company. This is a personal project; don't redistribute it with the sprites.
