# Development and releases

[Back to the README](../README.md) · [Build](#develop) · [Signing](#signing) · [Updates](#updates) · [Release](#release)

Run the commands below from the repository root. For system requirements and installation from source, see the [installation guide](../INSTALL-FOR-AGENTS.md).

## Develop

```sh
npm install
npm test
npm run e2e                                # launches a throwaway dev build; needs a desktop session
node scripts/onboarding-shots.mjs          # check the setup guide and capture light and dark screenshots
npm run shots:sheets                       # Trainer card, Pokédex, footer, Sounds and the pet's encounter hint, light and dark, from sample data
npm start                                  # "Agent PokePets Dev": its own data, hook dir and port
POKEPETS_DATA_DIR=/tmp/pp POKEPETS_DEBUG=1 npm start   # throwaway data, adds "Add tokens" buttons
POKEPETS_HEADLESS=1 ...                    # invisible, click-through windows that never take focus (for agents and scripts)
npm run install-app                        # package, sign and install in /Applications, staged; keeps the old app (see Signing)
npm run install-app:win                    # Windows: installs to %LOCALAPPDATA%\Programs\Agent PokePets
```

Development builds keep their state separate. This table shows the macOS paths.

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

On macOS 14, asking for Screen Recording shows a prompt but doesn't add the app to System Settings → Privacy & Security → Screen & System Audio Recording, so add it there with **+** (Settings → Quick Chat → Appshots has a **Show in Finder** button). Permissions follow the signing identity, not the build: in testing, both Input Monitoring and Screen Recording stayed on across rebuilds and restarts of the dev app.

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

People download the DMG, the Windows installers and the Linux tarballs by hand, so those files have names without a version (`Agent-PokePets-mac-arm64.dmg`, `Agent-PokePets-Setup-win-<x64|arm64>.exe`, `Agent-PokePets-linux-<x64|arm64>.tar.gz`). README links to them through `releases/latest/download/`, so the links follow each stable release. The ZIPs for in-app updates keep their versioned names. A stable `prepare` rewrites the download block in the [README](../README.md#download), between the `downloads:start` and `downloads:end` comments, to list only the files that release has. The release commit includes that change. Betas leave README alone because they don’t become the latest release.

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

`abort` removes only what `prepare` made: the annotated tag (checked by its message and commit), the release commit when it changes only the version and any generated README links and sits directly on `origin/main` on no other branch, the version bump, and `dist/release/<v>`. Anything else makes it stop without changing anything.

Releases keep the bundle id and app name, so saves and settings carry over when the new app replaces the old one in Applications. `npm run verify:upgrade` checks that on a copy of your data: it runs the packaged build on copies of your save files and checks every Pokémon, XP, the Pokédex, settings, usage history and the hook folder survive, without touching the originals. The app is signed with a local self-signed certificate and not notarized, so macOS may ask you to confirm the first launch in System Settings → Privacy & Security.
