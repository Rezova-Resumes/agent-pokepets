# Agent PokePets user guide

[Back to the README](../README.md) · [Controls](#use) · [Progression](#game) · [Quick Chat](#quick-chat) · [Hooks](#install-or-remove-agent-hooks)

This guide describes the current source. The [latest release](https://github.com/Rezova-Resumes/agent-pokepets/releases/latest) may have fewer features.

## What it reads

| Source | How | Click opens |
| --- | --- | --- |
| T3 Code threads (any agent T3 runs) | T3's state database, read-only, every 2 s | The exact thread (`t3code://threads/<env>/<thread>`) |
| Claude Code outside T3 | Hooks in `~/.claude/settings.json` | The terminal app it runs in |
| Codex outside T3 | Hooks in `~/.codex/hooks.json` (approve them once in Codex's hook settings) | The exact Codex Desktop thread, or the terminal app for CLI sessions |
| Antigravity outside T3 | Opt-in hooks in `~/.gemini/config/hooks.json` | Antigravity, or the terminal app for CLI sessions when detected |
| Tokens | `~/.claude/projects`, `~/.codex/sessions`, Antigravity (`~/.gemini/antigravity/brain`, `~/.gemini/antigravity-cli/brain`, `~/.t3/userdata/providers/antigravity`), and Kiro (`~/.kiro/sessions`) transcripts | |

Token totals follow T3 Code’s usage page and include fresh input + cache reads + cache writes + output, with Claude's repeated content blocks and Codex's repeated or forked events removed. Only usage after the first launch counts. Kiro reports context usage as a percentage, so Agent PokePets estimates tokens from the model’s context window.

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
- Ready cards clear automatically when Codex Desktop or T3 records that you have seen that specific reply. On Windows and Linux, PokePets relies on T3’s read mark because it cannot tell whether T3 was in the foreground. Claude Code outside T3 keeps its Ready card until you open or dismiss it, or continue the conversation.
- On macOS, if PokePets first detects a read receipt while Codex Desktop is in the background, the Ready card stays until you bring Codex forward. Codex reports neither the read time nor the open thread, so PokePets checks focus when it polls and may clear the card even if you return to a different thread.
- A T3 parent card shows how many subagents have finished in the current run. Up to six workers get one segment each. Amber means a worker needs you, red means one failed, and green means all finished. The parent keeps spinning until its own work finishes. If the total is unknown, the card shows the active count. Turn on **Settings → Agents → Subagent threads** for separate cards.
- On macOS, **Settings → Agents → T3 browser** lets you count Safari, Chrome or Firefox alongside T3 desktop. It’s off by default. Any tab in the selected browser can clear a Ready card for a thread T3 marks read while the browser is in front. PokePets only checks which app is in front and needs no extra permissions.
- Near the top of the screen the cards flip below the pet.
- The panel's footer shows today at a glance: your streak (from day 2), finished runs out of 20 and today's tokens. Hover it for the breakdown.
- Click the header's Pokémon, or the footer, for the **Trainer card**: today's streak and runs, tokens per day by agent (week, month or all time), runs finished, how fast you answer agents that need you, your busiest hours, and a journey of catches and evolutions. Daily token totals go back 45 days; runs, reply times and busiest hours count from this version on.
- Party → **Pokédex** shows every species by generation. Ones you haven't caught are silhouettes; click one for details, or **Show in party** for one you have.
- Click the pet for the agent list, party and settings. Drag it anywhere; it walks in the direction you carry it and lands with a bounce. Control-Option-P (macOS) or Ctrl+Alt+P (Windows) hides or shows it. Change the shortcut in Settings → Shortcuts.
- Click the menu-bar (macOS) or system-tray (Windows) Poké Ball for the same panel; right-click for the menu.
- Control-Option-Shift-Q (macOS) or Ctrl+Alt+Shift+Q (Windows) quits the app, the same as **Quit** in that menu. Change or turn it off in Settings → Shortcuts.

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
- Change or turn off the shortcut in Settings → Shortcuts (Keyboard shortcuts in v0.2.0). Development builds start with it off.
- `npm run screens:quickchat` renders it in light and dark mode with long names, checks the layout and saves screenshots to `dist/quickchat-screens`.

### Appshots

An Appshot is a picture of one app window, added to Quick Chat as an image. It's off until you turn it on in Settings → Quick Chat → Appshots (macOS 14 or later).

- Take one by pressing both Command keys together (Command+Command), or with Control-Option-A. If Quick Chat is closed, it captures the front window of the app in front; if Quick Chat is open, it captures the app you were in before opening it. Only that one window is captured, never the whole screen.
- It shows up in Quick Chat like a pasted image: a placeholder while capturing, then a thumbnail you can click to remove. Nothing is sent until you press Send, and closing Quick Chat discards it. It's kept in memory only, never written to disk or logged.
- Turning Appshots on asks macOS for Screen Recording. Command+Command also needs Input Monitoring, asked for when you turn it on; the helper watches only modifier keys. Settings shows whether each is allowed, with a button to the right System Settings pane. macOS may need the app to be quit and reopened after you allow one.
- ChatGPT also uses Command+Command. If it's running the first time you turn Appshots on, Command+Command starts off and Control-Option-A is the way to take one; you can turn it on later.
- Turning Appshots off stops the native helper and releases Control-Option-A.

## T3 Code sign-in

In **Settings → Quick Chat** (**T3 Code sign-in** in v0.2.0), choose **Connect** to open T3 Code's approval page in your browser. There you pick what Agent PokePets may do, from Read only to Full access; Approval required is the safest level that can still start threads. T3 enforces that level on every thread the app starts, so the app can't raise it. The sign-in lasts 30 days. Disconnect ends it on T3's side too.

- The app only connects to T3 at the address in `~/.t3/userdata/server-runtime.json` (or `$T3CODE_HOME`), only over http on 127.0.0.1, localhost or [::1], and only if T3's sign-in metadata matches that address. The sign-in uses PKCE, a random state and T3's issuer check, on a one-time listener on 127.0.0.1.
- The main process stores your encrypted sign-in in `t3-auth.bin` inside your profile. Mac builds use the login Keychain. Linux requires a supported system keyring. Installed and development builds use separate sign-ins. macOS may ask once for Keychain access after you install a new build.
- `npm run verify:keychain` checks this against the real Keychain: dev and packaged test profiles each get their own key and can't decrypt each other's data. It never starts the installed profile and removes the Keychain items it creates.
- Nothing polls T3 for this. Projects, threads and models are fetched when needed and cached for 10 minutes.

## Install or remove agent hooks

Start a task outside T3 in the agent you want to check. Look for a new card above your pet. T3 reads its own thread list, so a T3 card won’t verify a standalone hook.

In builds with **Settings → Agents → Setup guide**, **Hooks installed** means the hook is configured. **Verified** means PokePets received activity from that agent during this launch. The check starts over when you reopen PokePets or reinstall the hooks.

Install hooks from Settings or with `npm run hooks:install`. Both keep existing AgentPet hooks. To explicitly replace AgentPet's hooks, run `npm run hooks:install -- --remove-agentpet`. Remove Agent PokePets hooks with `npm run hooks:uninstall`. Every change backs up the file next to it as `*.pokepets-backup-<time>`.

If you installed Codex hooks before Failed cards supported usage limits, run `npm run hooks:install` again to add the new hook. Review and trust it in Codex if prompted.

Enable Antigravity in **Settings → Hooks → Antigravity → Install**, or run `npm run hooks:install -- --antigravity`. To remove it, use the same Settings row or run `npm run hooks:uninstall -- --antigravity`. The [Antigravity hooks](https://antigravity.google/docs/hooks/) report work, explicit agent questions, and how a turn ended. Completed cards stay until opened, dismissed, or expired. The hooks don't report other approval dialogs, whether a conversation was read, or token totals.

## Windows installation options

The installed app updates itself from **Settings → App → Updates**. Running the installer again replaces the app and keeps your Pokémon and settings.

**Uninstall** from **Settings → Apps** (**Installed apps** on Windows 11, **Apps & features** on Windows 10): choose Agent PokePets, then **Uninstall**. It removes the app, its Start menu and desktop shortcuts, and the previous version kept for rollback. Your Pokémon, settings and agent hooks stay in your user profile. To remove the hooks too, use **Settings → Hooks** in the app before uninstalling.

### Portable ZIP

When a release includes Windows ZIPs, look for `Agent-PokePets-<version>-win32-x64.zip` and `…-win32-arm64.zip`. Extract the entire ZIP to a writable folder and open **Agent PokePets.exe**. Keep the other files beside it. SmartScreen may warn when you first open it.

For in-app updates, place the extracted folder in `%LOCALAPPDATA%\Programs` and rename it to `Agent PokePets`. The executable should be directly inside `%LOCALAPPDATA%\Programs\Agent PokePets`. Other locations require manual updates.

Move the inner folder that contains the executable, including all the files beside it. Windows Explorer may have put it inside another folder with a similar name.

## More screenshots

<img src="screenshots/party.png" width="310" alt="Party showing Charmeleon with a wild encounter waiting."> <img src="screenshots/pokedex.png" width="310" alt="Pokédex showing caught Pokémon and silhouettes of missing species.">
