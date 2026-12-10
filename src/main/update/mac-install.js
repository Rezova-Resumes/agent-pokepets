"use strict";
// The macOS side of installing a build, shared by scripts/install-app.mjs (installs from this
// Mac's own release build) and the app's updater (src/main/update/applier.js). install-core.js
// does the staged swap; this file checks apps, quits and reopens the running one, pauses "Wake
// with agents" and backs up the user's data.
//
// The trust rule: a new app is accepted only if it satisfies a designated requirement the caller
// names. install-app.mjs passes this Mac's release identity; the updater passes the running app's
// own designated requirement, the same rule Squirrel.Mac uses, so it keeps working after a switch
// to a Developer ID (except for the one release that makes the switch: that one fails the check
// and has to be installed by hand).
//
// Every command goes through `run(cmd, args)`, which returns stdout and throws with `.stderr` on
// failure; tests pass a fake one.

const { execFile } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { InstallError } = require("./install-core");

/** Thrown when a build is intact but isn't signed by whoever signed the running app. */
class TrustError extends InstallError {
  constructor(message) {
    super(message);
    this.manual = true;
  }
}

const CHANNEL_FILE = "pokepets-channel.json";
const HELPER = "Contents/Resources/pokepets-helper";

/**
 * Runs a command and resolves with its trimmed stdout (with `stderr: true`, stdout then stderr);
 * rejects with .stdout and .stderr on failure.
 */
function run(cmd, args, { stderr: withStderr = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = String(stdout ?? "");
        err.stderr = String(stderr ?? "");
        reject(err);
      } else resolve(String(withStderr ? `${stdout}${stderr}` : stdout).trim());
    });
  });
}

const sha256 = (file) =>
  new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(file)
      .on("data", (d) => h.update(d))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });

async function plist(app, key, exec = run) {
  try {
    return await exec("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, path.join(app, "Contents/Info.plist")]);
  } catch {
    return null;
  }
}

/** codesign prints what -d shows on stderr. */
async function codesignInfo(target, flags, exec = run) {
  try {
    return await exec("/usr/bin/codesign", [...flags, String(target)], { stderr: true });
  } catch (err) {
    return String(err.stdout ?? "") + String(err.stderr ?? "");
  }
}

/** The designated requirement of an app, a binary, or a running process (pass its pid). */
async function designatedRequirement(target, exec = run) {
  return /designated => (.*)/.exec(await codesignInfo(target, ["-d", "-r-"], exec))?.[1] ?? null;
}

async function cdhash(app, exec = run) {
  return /CDHash=([0-9a-f]+)/.exec(await codesignInfo(app, ["-dvvv"], exec))?.[1] ?? null;
}

/** Facts about any app, signed or not. Never throws. */
async function describe(app, exec = run) {
  const [version, bundleId, hash, requirement] = await Promise.all([plist(app, "CFBundleShortVersionString", exec), plist(app, "CFBundleIdentifier", exec), cdhash(app, exec), designatedRequirement(app, exec)]);
  return { version, bundleId, cdhash: hash, requirement };
}

/**
 * Throws unless `app` is an intact Agent PokePets build that satisfies `requirement` (and its
 * helper `helperRequirement`). Returns describe(app).
 *   expect  { bundleId, appName, version?, requirement, helperRequirement }
 * A broken signature is an InstallError; a valid signature from someone else is a TrustError.
 */
async function checkApp(app, expect, exec = run) {
  const bad = (m) => {
    throw new InstallError(`${path.basename(app)}: ${m}`);
  };
  if (!expect?.requirement || !expect?.helperRequirement) bad("no signing requirement to check against");
  if (!fs.existsSync(path.join(app, "Contents/Info.plist"))) bad("not an app");
  const facts = await describe(app, exec);
  if (facts.bundleId !== expect.bundleId) bad(`bundle id ${facts.bundleId}, expected ${expect.bundleId}`);
  const name = await plist(app, "CFBundleName", exec);
  if (name !== expect.appName) bad(`name ${name}, expected ${expect.appName}`);
  if (expect.version && facts.version !== expect.version) bad(`version ${facts.version}, expected ${expect.version}`);
  if (fs.existsSync(path.join(app, "Contents/Resources", CHANNEL_FILE))) bad("it has the dev channel marker, so it would use the dev app's data");
  const helper = path.join(app, HELPER);
  if (!fs.existsSync(helper)) bad("the native helper is missing");
  try {
    await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
    await exec("/usr/bin/codesign", ["--verify", "--strict", helper]);
  } catch (err) {
    bad(`invalid signature: ${String(err.stderr || err.message).trim()}`);
  }
  // "-R=<text>" checks the code against that requirement, as Squirrel.Mac does with the running
  // app's designated requirement.
  try {
    await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", `-R=${expect.requirement}`, app]);
    await exec("/usr/bin/codesign", ["--verify", "--strict", `-R=${expect.helperRequirement}`, helper]);
  } catch {
    const err = new TrustError(`${facts.version ?? "This build"} is signed differently from the app you have. Install this update by hand.`);
    err.detail = `signed as ${facts.requirement}; needs ${expect.requirement}`;
    throw err;
  }
  if (!facts.cdhash) bad("no cdhash");
  return facts;
}

/** What a build must satisfy to replace the running app: the running app's own requirements. */
async function runningRequirements({ pid, bundle }, exec = run) {
  const requirement = await designatedRequirement(pid, exec);
  const onDisk = await designatedRequirement(bundle, exec);
  const helperRequirement = await designatedRequirement(path.join(bundle, HELPER), exec);
  if (!requirement) throw new InstallError("This copy of Agent PokePets isn't signed, so it can't check updates. Install updates by hand.");
  // The bundle on disk should still be the code that's running.
  if (onDisk !== requirement) throw new InstallError("The app on disk changed since it started. Restart Agent PokePets, then check again.");
  if (!helperRequirement) throw new InstallError("The native helper isn't signed. Install updates by hand.");
  return { requirement, helperRequirement };
}

// ---------- SHA256SUMS ----------

/** { name: sha256 } from a SHA256SUMS file ("<hex>  <name>" lines). */
function parseSums(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/i.exec(line.trim());
    if (m) out[m[2]] = m[1].toLowerCase();
  }
  return out;
}

/** Throws unless `file` is listed as `name` in `sumsText` with a matching checksum. */
async function checkSum(file, name, sumsText) {
  const want = parseSums(sumsText)[name];
  if (!want) throw new InstallError(`${name} isn't listed in SHA256SUMS`);
  const have = await sha256(file);
  if (have !== want) throw new InstallError(`${name} doesn't match SHA256SUMS (got ${have.slice(0, 12)}…, expected ${want.slice(0, 12)}…)`);
  return have;
}

/** Unpacks a release zip into `dest` (which must not exist) and returns the one app in it. */
async function unzipApp(zip, dest, exec = run) {
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  await exec("/usr/bin/ditto", ["-x", "-k", zip, dest]);
  const apps = fs.readdirSync(dest).filter((f) => f.endsWith(".app"));
  if (apps.length !== 1) throw new InstallError(`${path.basename(zip)} should hold exactly one app, not ${apps.join(", ") || "none"}`);
  return path.join(dest, apps[0]);
}

// ---------- processes ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/** Pids whose executable is exactly `exe` (the installed app's main process, nothing else). */
async function runningPids(exe, exec = run) {
  const out = await exec("/bin/ps", ["-axo", "pid=,comm="]);
  return out
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l))
    .filter((m) => m && m[2] === exe)
    .map((m) => Number(m[1]));
}

/** Asks apps to quit the way the Dock's Quit does (they save on the way out), then waits. Never force-quits. */
async function quitPids(pids, { ms = 30_000, exec = run } = {}) {
  for (const pid of pids) {
    await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", `ObjC.import("AppKit"); const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Number(pid)}); a.isNil() ? false : a.terminate;`]).catch(() => {});
  }
  return waitForExit(pids, ms);
}

async function waitForExit(pids, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pids.every((p) => !alive(p))) return true;
    await sleep(250);
  }
  return pids.every((p) => !alive(p));
}

/** The environment Finder would give the app: none of the caller's Electron, T3 or test variables. */
function finderEnv(env = process.env) {
  const user = env.USER ?? env.LOGNAME ?? "";
  return { HOME: env.HOME, USER: user, LOGNAME: user, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR: env.TMPDIR ?? "/tmp", LANG: env.LANG ?? "en_US.UTF-8" };
}

/** Opens the app as Finder would. */
function openApp(target, { env = finderEnv() } = {}) {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/open", [target], { env, encoding: "utf8" }, (err, _o, stderr) => (err ? reject(new InstallError(`open failed: ${String(stderr).trim()}`)) : resolve()));
  });
}

// ---------- wake with agents ----------

/** Hides the wake flag so an agent hook can't relaunch the app mid-swap. Returns the undo, or null. */
function pauseWake(hookDir, suffix = "paused-by-install") {
  const wake = path.join(hookDir, "wake");
  const paused = path.join(hookDir, `wake.${suffix}`);
  if (!fs.existsSync(wake)) return null;
  fs.renameSync(wake, paused);
  return () => {
    if (!fs.existsSync(paused)) return;
    if (fs.existsSync(wake)) fs.rmSync(paused); // the new app already wrote its own
    else fs.renameSync(paused, wake);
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

/**
 * Copies the app's data folder, the hook folder and the agents' hook configs into `dest`, and
 * checks every copy. Returns a summary for install.json.
 *   dataDir, hookDir    the profile's folders
 *   home, agentConfigs  files under home to keep too (only the installed app manages them)
 *   exclude             top-level names in dataDir to leave out (the updater's own downloads)
 *   wakePausedName      the hook dir's paused wake flag, restored to "wake" in the copy
 */
async function backupData(dest, { dataDir, hookDir, home, agentConfigs = [], exclude = [], wakePausedName = "wake.paused-by-install", exec = run }) {
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  const items = [];
  if (fs.existsSync(dataDir)) {
    for (const name of fs.readdirSync(dataDir)) if (!exclude.includes(name)) items.push([path.join(dataDir, name), path.join("app-data", name)]);
  }
  items.push([hookDir, "hook-dir"], ...agentConfigs.map((f) => [path.join(home, f), path.join("home", f)]));
  const copied = [];
  for (const [src, rel] of items) {
    if (!fs.existsSync(src)) continue;
    const st = fs.lstatSync(src);
    if (!st.isFile() && !st.isDirectory()) continue; // sockets, symlinks: nothing to keep
    const to = path.join(dest, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    await exec("/usr/bin/ditto", [src, to]);
    copied.push({ from: src, to: rel });
  }
  // The wake flag is hidden during the install; the backup has it under its real name.
  const paused = path.join(dest, "hook-dir", wakePausedName);
  if (fs.existsSync(paused)) fs.renameSync(paused, path.join(dest, "hook-dir", "wake"));
  const sums = [];
  for (const { from: src, to: rel } of copied) {
    const files = fs.statSync(src).isDirectory() ? walk(src).map((f) => [f, path.join(rel, path.relative(src, f))]) : [[src, rel]];
    for (const [from, r] of files) {
      if (path.basename(from) === wakePausedName) continue;
      const copy = path.join(dest, r);
      if (!fs.existsSync(copy)) throw new InstallError(`backup is missing ${r}`);
      const h = await sha256(copy);
      if (h !== (await sha256(from))) throw new InstallError(`backup of ${r} differs from the original`);
      sums.push(`${h}  ${r}`);
    }
  }
  fs.writeFileSync(path.join(dest, "SHA256SUMS"), `${sums.join("\n")}\n`, { mode: 0o600 });
  const game = path.join(dest, "app-data/game.json");
  const summary = { items: copied, files: sums.length };
  if (fs.existsSync(game)) {
    try {
      const g = JSON.parse(fs.readFileSync(game, "utf8"));
      summary.game = { pets: (g.pets ?? []).length, xp: (g.pets ?? []).map((p) => Math.round(p.xp * 100) / 100), equippedUid: g.equippedUid, lifetimeTokens: g.lifetimeTokens };
    } catch {}
  }
  return summary;
}

module.exports = {
  TrustError,
  CHANNEL_FILE,
  HELPER,
  run,
  sha256,
  plist,
  designatedRequirement,
  cdhash,
  describe,
  checkApp,
  runningRequirements,
  parseSums,
  checkSum,
  unzipApp,
  alive,
  runningPids,
  quitPids,
  waitForExit,
  finderEnv,
  openApp,
  pauseWake,
  backupData,
};
