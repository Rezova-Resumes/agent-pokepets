#!/usr/bin/env node
// Installs the release-signed app in /Applications, staged and reversible (lib/install-core.mjs).
//
//   npm run install-app                        package, sign and install the working tree's app
//   node scripts/install-app.mjs install [--from <app|zip>] [--launch] [--allow-downgrade]
//   node scripts/install-app.mjs rollback [<backup id>] [--launch]
//   node scripts/install-app.mjs status       the installed app, whether it runs, and the backups
//
// Before replacing anything it checks the new app: bundle id and name, no dev marker, valid
// signatures, this Mac's release identity (exact designated requirement) on the app and its
// helper, and no signing material inside. A zip is checked against the SHA256SUMS next to it.
// Then it quits the running app gracefully (never force-quits), backs up the app's data folder,
// the hook folder and the agents' hook configs, keeps the previous app, and only then swaps.
// Backups go to ~/Library/Application Support/Agent PokePets Backups/<id>/ and are never deleted
// by this script. Remove old ones yourself once you're happy with an update.

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { backups, install, InstallError, rollback } from "./lib/install-core.mjs";
import { CHANNEL_FILE, CHANNELS, designatedRequirement, findSigningMaterial, loadIdentity, requirementFor, signingSecrets } from "./lib/local-signing.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = os.homedir();
const release = CHANNELS.release;
const TARGET = process.env.POKEPETS_INSTALL_TARGET || `/Applications/${release.appName}.app`;
const BACKUP_ROOT = process.env.POKEPETS_INSTALL_BACKUPS || path.join(HOME, "Library/Application Support/Agent PokePets Backups");
const DATA_DIR = path.join(HOME, "Library/Application Support", release.appName);
const HOOK_DIR = path.join(HOME, ".agent-pokepets");
const WAKE = path.join(HOOK_DIR, "wake");
const WAKE_PAUSED = path.join(HOOK_DIR, "wake.paused-by-install");
const AGENT_CONFIGS = [".claude/settings.json", ".codex/hooks.json", ".codex/config.toml", ".gemini/config/hooks.json", `Library/Preferences/${release.bundleId}.plist`];

const sh = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sha256 = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const log = (m) => console.log(`▸ ${m}`);

// ---------- checks ----------

function cdhash(app) {
  const r = spawnSync("codesign", ["-dvvv", app], { encoding: "utf8" });
  return /CDHash=([0-9a-f]+)/.exec(r.stderr)?.[1] ?? null;
}

function plist(app, key) {
  try {
    return sh("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, path.join(app, "Contents/Info.plist")]);
  } catch {
    return null;
  }
}

/** Facts about any app, signed or not. Never throws. */
function describe(app) {
  let requirement = null;
  try {
    requirement = designatedRequirement(app, sh);
  } catch {}
  return { version: plist(app, "CFBundleShortVersionString"), bundleId: plist(app, "CFBundleIdentifier"), cdhash: cdhash(app), requirement };
}

/** Throws unless `app` is a release-signed Agent PokePets that's safe to install. */
function validate(app, { scan = false } = {}) {
  const bad = (m) => {
    throw new InstallError(`${app}: ${m}`);
  };
  if (!fs.existsSync(path.join(app, "Contents/Info.plist"))) bad("not an app");
  const facts = describe(app);
  if (facts.bundleId !== release.bundleId) bad(`bundle id ${facts.bundleId}, expected ${release.bundleId}`);
  if (plist(app, "CFBundleName") !== release.appName) bad(`name ${plist(app, "CFBundleName")}, expected ${release.appName}`);
  if (fs.existsSync(path.join(app, "Contents/Resources", CHANNEL_FILE))) bad("it has the dev channel marker, so it would use the dev app's data");
  const helper = path.join(app, "Contents/Resources/pokepets-helper");
  if (!fs.existsSync(helper)) bad("the native helper is missing");
  try {
    sh("codesign", ["--verify", "--deep", "--strict", app]);
    sh("codesign", ["--verify", "--strict", helper]);
  } catch (err) {
    bad(`invalid signature: ${String(err.stderr || err.message).trim()}`);
  }
  const identity = loadIdentity(release).sha1;
  if (facts.requirement !== requirementFor(release, identity)) bad(`signed as "${facts.requirement}", not with this Mac's release identity ("${requirementFor(release, identity)}")`);
  const helperReq = designatedRequirement(helper, sh);
  if (helperReq !== requirementFor(release, identity, release.helperId)) bad(`helper signed as "${helperReq}"`);
  if (!facts.cdhash) bad("no cdhash");
  if (scan) {
    const found = findSigningMaterial(app, { secrets: [...signingSecrets(release), ...signingSecrets(CHANNELS.dev)] });
    if (found.length) bad(`contains signing material: ${found.join("; ")}`);
  }
  return facts;
}

// ---------- processes ----------

const exe = `${TARGET}/Contents/MacOS/${release.appName}`;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Pids of the installed app's main process (not the dev app, a dist build or a backup). */
function running() {
  return sh("ps", ["-axo", "pid=,comm="])
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l))
    .filter((m) => m && m[2] === exe)
    .map((m) => Number(m[1]));
}

let quitHappened = false;
/** Asks the app to quit the way the Dock's Quit does (it saves on the way out), then waits. Never force-quits. */
async function quit(pids, ms = 30_000) {
  for (const pid of pids) {
    spawnSync("osascript", ["-l", "JavaScript", "-e", `ObjC.import("AppKit"); const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Number(pid)}); a.isNil() ? false : a.terminate;`], { encoding: "utf8" });
  }
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pids.every((p) => !alive(p))) {
      quitHappened = true;
      return true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

/** Opens the app as Finder would, without this terminal's environment (Electron, T3 or test variables). */
function launch() {
  const env = { HOME, USER: os.userInfo().username, LOGNAME: os.userInfo().username, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: process.env.LANG ?? "en_US.UTF-8" };
  const r = spawnSync("/usr/bin/open", [TARGET], { env, encoding: "utf8" });
  if (r.status !== 0) throw new InstallError(`open failed: ${r.stderr.trim()}`);
}

async function waitForLaunch(ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const pids = running();
    if (pids.length) return pids;
    await new Promise((r) => setTimeout(r, 250));
  }
  return [];
}

// ---------- wake with agents ----------

/** Hides the wake flag so an agent hook can't relaunch the app mid-swap. Returns the undo. */
function pauseWake() {
  if (!fs.existsSync(WAKE)) return null;
  fs.renameSync(WAKE, WAKE_PAUSED);
  return () => {
    if (!fs.existsSync(WAKE_PAUSED)) return;
    if (fs.existsSync(WAKE)) fs.rmSync(WAKE_PAUSED); // the new app already wrote its own
    else fs.renameSync(WAKE_PAUSED, WAKE);
  };
}

// ---------- data backup ----------

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** Copies the app's data folder, the hook folder and the agents' hook configs, and checks every copy. */
function backupData(dest) {
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  const items = [
    [DATA_DIR, "app-data"],
    [HOOK_DIR, "hook-dir"],
    ...AGENT_CONFIGS.map((f) => [path.join(HOME, f), path.join("home", f)]),
  ];
  const copied = [];
  for (const [src, rel] of items) {
    if (!fs.existsSync(src)) continue;
    const to = path.join(dest, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    sh("ditto", [src, to]);
    copied.push({ from: src, to: rel });
  }
  // The wake flag is hidden during the install; the backup has it under its real name.
  const paused = path.join(dest, "hook-dir", path.basename(WAKE_PAUSED));
  if (fs.existsSync(paused)) fs.renameSync(paused, path.join(dest, "hook-dir", "wake"));
  const sums = [];
  for (const [src, rel] of items) {
    if (!fs.existsSync(src)) continue;
    const files = fs.statSync(src).isDirectory() ? walk(src).map((f) => [f, path.join(rel, path.relative(src, f))]) : [[src, rel]];
    for (const [from, r] of files) {
      if (from === WAKE_PAUSED) continue;
      const copy = path.join(dest, r);
      if (!fs.existsSync(copy)) throw new InstallError(`backup is missing ${r}`);
      const h = sha256(copy);
      if (h !== sha256(from)) throw new InstallError(`backup of ${r} differs from the original`);
      sums.push(`${h}  ${r}`);
    }
  }
  fs.writeFileSync(path.join(dest, "SHA256SUMS"), `${sums.join("\n")}\n`, { mode: 0o600 });
  const game = path.join(dest, "app-data/game.json");
  const summary = { items: copied, files: sums.length };
  if (fs.existsSync(game)) {
    const g = JSON.parse(fs.readFileSync(game, "utf8"));
    summary.game = { pets: (g.pets ?? []).length, xp: (g.pets ?? []).map((p) => Math.round(p.xp * 100) / 100), equippedUid: g.equippedUid, lifetimeTokens: g.lifetimeTokens };
  }
  return summary;
}

// ---------- sources ----------

/** Unpacks a release zip after checking it against the SHA256SUMS beside it. Returns { app, cleanup }. */
function fromZip(zip) {
  const sums = path.join(path.dirname(zip), "SHA256SUMS");
  if (fs.existsSync(sums)) {
    const line = fs.readFileSync(sums, "utf8").split("\n").find((l) => l.endsWith(`  ${path.basename(zip)}`));
    if (!line) throw new InstallError(`${path.basename(zip)} isn't listed in ${sums}`);
    if (line.split("  ")[0] !== sha256(zip)) throw new InstallError(`${path.basename(zip)} doesn't match ${sums}`);
    log(`${path.basename(zip)} matches SHA256SUMS`);
  } else {
    log(`No SHA256SUMS next to ${zip}; relying on the signature checks`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-install-"));
  sh("ditto", ["-x", "-k", zip, tmp]);
  const apps = fs.readdirSync(tmp).filter((f) => f.endsWith(".app"));
  if (apps.length !== 1) throw new InstallError(`${zip} should hold exactly one app, not ${apps.join(", ") || "none"}`);
  return { app: path.join(tmp, apps[0]), cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

// ---------- main ----------

const [cmd = "status", ...rest] = process.argv.slice(2);
const opt = (name) => {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
};
const deps = { describe, running, quit, pauseWake, log };

try {
  if (process.platform !== "darwin") throw new InstallError("macOS only.");
  if (cmd === "install") {
    const from = path.resolve(opt("--from") ?? path.join(ROOT, `dist/${release.appName}-darwin-arm64/${release.appName}.app`));
    const src = from.endsWith(".zip") ? fromZip(from) : { app: from, cleanup: () => {} };
    let result;
    try {
      validate(src.app, { scan: true });
      result = await install({
        ...deps,
        source: src.app,
        target: TARGET,
        backupRoot: BACKUP_ROOT,
        allowDowngrade: rest.includes("--allow-downgrade"),
        validate: (app) => validate(app),
        copy: (a, b) => sh("ditto", [a, b]),
        backupData,
      });
    } catch (err) {
      // Whatever happened, don't leave the app quit: start whichever app is in place.
      if (quitHappened && fs.existsSync(TARGET)) {
        log("Starting the app that's in place again");
        launch();
      }
      throw err;
    } finally {
      src.cleanup();
    }
    console.log(`\n✔ ${result.previous ? `${result.previous.version} → ` : ""}${result.installed.version} installed at ${TARGET}`);
    console.log(`  signed: ${result.installed.requirement}`);
    console.log(`  backup: ${result.backupDir}${result.previous ? " (previous app and data)" : ""}`);
    console.log(`  undo:   node scripts/install-app.mjs rollback ${result.id}`);
    if (rest.includes("--launch") || result.quit.length) {
      launch();
      const pids = await waitForLaunch();
      console.log(pids.length ? `  running: pid ${pids.join(", ")}` : "  ⚠ it didn't start within 20 s; open it from Applications");
    }
  } else if (cmd === "rollback") {
    const id = rest[0] && !rest[0].startsWith("--") ? rest[0] : undefined;
    const r = await rollback({ ...deps, target: TARGET, backupRoot: BACKUP_ROOT, id });
    console.log(`\n✔ Restored ${r.restored.version} from backup ${r.id}${r.replaced ? `; the replaced app is in ${r.replaced}` : ""}`);
    if (rest.includes("--launch")) launch();
  } else if (cmd === "status") {
    const d = fs.existsSync(TARGET) ? describe(TARGET) : null;
    console.log(d ? `${TARGET}: ${d.version}, ${d.requirement ?? "unsigned"}` : `${TARGET}: not installed`);
    console.log(`  running: ${running().join(", ") || "no"}`);
    for (const b of backups(BACKUP_ROOT)) console.log(`  backup ${b.id}: ${b.state}, ${b.previous?.version ?? "-"} → ${b.next?.version ?? "-"}${b.hasPrevious ? ", previous app kept" : ""}`);
  } else {
    throw new InstallError("Usage: install-app.mjs install [--from <app|zip>] [--launch] [--allow-downgrade] | rollback [<id>] [--launch] | status");
  }
} catch (err) {
  console.error(`\n✖ ${err.message}`);
  process.exit(1);
}
