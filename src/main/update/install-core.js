// Staged, reversible installs of the packaged app over the one in /Applications. The previous app
// is moved into a backup folder, where `rollback` finds it again. Only the newest backup is kept:
// once an install succeeds, older backup folders are deleted.
//
//   1. validate the new app (the caller's checks: signature, identity, bundle id, no secrets)
//   2. copy it to a hidden staging folder next to the target and validate the copy (same cdhash)
//   3. pause "wake with agents" so a hook can't relaunch the old app mid-swap
//   4. quit the running app gracefully; stop, changing nothing, if it doesn't quit
//   5. back up the user's data (the caller says what)
//   6. move the previous app into the backup folder, renamed so LaunchServices won't offer it
//   7. move the staged app into place (a rename on the same volume: atomic) and validate it there
//   8. on any failure after step 6, put the previous app back
//   9. after success, delete the older backups (this install's folder is the one kept)
// Every step is recorded in the backup folder's install.json. "swapping" is written before the
// first move, so if the installer dies between the two moves, the next install finds the previous
// app in that backup and puts it back first (recoverInterrupted). One install per target at a
// time: a lock file next to the target holds the installer's pid.
//
// The OS-facing pieces (validate, describe, copy, quit, ...) are passed in, so this is unit-tested
// with plain folders.

"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { compare, parse } = require("./semver");

/** The previous app's name in a backup: not ".app", so LaunchServices doesn't open it for the bundle id. */
const PREVIOUS = "previous.app-backup";
const MANIFEST = "install.json";

class InstallError extends Error {}
const fail = (msg) => {
  throw new InstallError(msg);
};

/** A sortable, filename-safe local timestamp: 20261207-145501. */
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Where an install puts things. Staging sits next to the target so the final move is a rename. */
function plan({ target, backupRoot, id }) {
  const stagingDir = path.join(path.dirname(target), `.pokepets-install-${id}`);
  const backupDir = path.join(backupRoot, id);
  return { stagingDir, staged: path.join(stagingDir, path.basename(target)), backupDir, previous: path.join(backupDir, PREVIOUS), manifest: path.join(backupDir, MANIFEST) };
}

/**
 * Why `next` must not replace `prev`, or [] if it may. Pure.
 *   next, prev  { version, bundleId } (prev null when nothing is installed)
 */
function upgradeProblems(next, prev, { allowDowngrade = false } = {}) {
  const problems = [];
  if (!parse(next.version)) problems.push(`the new app's version "${next.version}" isn't a release version`);
  if (prev && prev.bundleId !== next.bundleId) problems.push(`the installed app is ${prev.bundleId}, the new one ${next.bundleId}`);
  if (prev && parse(prev.version) && parse(next.version) && compare(next.version, prev.version) < 0 && !allowDowngrade) {
    problems.push(`${next.version} is older than the installed ${prev.version} (use --allow-downgrade to install it anyway)`);
  }
  return problems;
}

// ---------- one install at a time ----------

const LOCK = ".pokepets-install.lock";
const lockPath = (target) => path.join(path.dirname(target), LOCK);

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM"; // alive, owned by someone else
  }
}

/** The running installer holding `target`'s lock ({ pid, at }), or null. */
function lockHolder(target) {
  try {
    const l = JSON.parse(fs.readFileSync(lockPath(target), "utf8"));
    return pidAlive(l.pid) ? l : null;
  } catch {
    return null;
  }
}

/** Takes `target`'s install lock, or fails if a live installer holds it. Returns the release function. */
function acquireLock(target, { pid = process.pid } = {}) {
  const file = lockPath(target);
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = fs.openSync(file, "wx", 0o600);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const holder = lockHolder(target);
      if (holder) fail(`Another install of ${path.basename(target)} is running (pid ${holder.pid}). Wait for it to finish, then try again.`);
      fs.rmSync(file, { force: true }); // left by an installer that died
      continue;
    }
    try {
      fs.writeSync(fd, JSON.stringify({ pid, at: new Date().toISOString() }));
    } finally {
      fs.closeSync(fd);
    }
    return () => {
      try {
        if (JSON.parse(fs.readFileSync(file, "utf8")).pid === pid) fs.rmSync(file, { force: true });
      } catch {}
    };
  }
  fail("Couldn't take the install lock.");
}

// ---------- recovery ----------

/**
 * If an earlier install died between moving the previous app out and the new one in, the target
 * is missing and that backup still says "swapping" or "previous-moved": put the previous app
 * back. Returns the backup id it recovered from, or null.
 */
function recoverInterrupted({ target, backupRoot, log = () => {} }) {
  if (fs.existsSync(target)) return null;
  // "rolled-back"/"failed" too: their undo may have been what couldn't finish.
  const b = backups(backupRoot).find((x) => ["swapping", "previous-moved", "rolled-back", "failed"].includes(x.state));
  if (!b?.hasPrevious) return null;
  fs.renameSync(path.join(b.dir, PREVIOUS), target);
  try {
    const m = JSON.parse(fs.readFileSync(path.join(b.dir, MANIFEST), "utf8"));
    m.state = "recovered";
    m.steps.push({ state: "recovered", at: new Date().toISOString() });
    writeManifest(path.join(b.dir, MANIFEST), m);
  } catch {}
  log(`An earlier install (${b.id}) didn't finish; put the previous app back first`);
  return b.id;
}

function nearestExisting(p) {
  while (!fs.existsSync(p)) p = path.dirname(p);
  return p;
}

function writeManifest(file, m) {
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(m, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/**
 * Installs `source` at `target`. Returns { id, backupDir, previous, installed, quit }.
 * deps: validate(app) → { version, bundleId, cdhash, ... } or throws
 *       describe(app) → { version, bundleId, cdhash, requirement } of the installed app, never throws
 *       copy(src, dst), running() → pids, quit(pids) → true once they've exited
 *       backupData(dir) → summary, pauseWake() → resume function, log(msg)
 */
async function install({ source, target, backupRoot, id = stamp(), allowDowngrade = false, ...deps }) {
  const log = deps.log ?? (() => {});
  const release = acquireLock(target);
  try {
    recoverInterrupted({ target, backupRoot, log });
    return await installLocked({ source, target, backupRoot, id, allowDowngrade, log, ...deps });
  } finally {
    release();
  }
}

async function installLocked({ source, target, backupRoot, id, allowDowngrade, log, ...deps }) {
  const p = plan({ target, backupRoot, id });

  log(`Validating ${source}`);
  const next = await deps.validate(source);
  const prev = fs.existsSync(target) ? await deps.describe(target) : null;
  const problems = upgradeProblems(next, prev, { allowDowngrade });
  if (problems.length) fail(`Not installing: ${problems.join("; ")}.`);
  if (fs.statSync(path.dirname(target)).dev !== fs.statSync(nearestExisting(backupRoot)).dev) {
    fail(`${backupRoot} is on a different volume from ${path.dirname(target)}, so the previous app couldn't be moved there in one step.`);
  }
  if (fs.existsSync(p.backupDir) || fs.existsSync(p.stagingDir)) fail(`An install ${id} already exists.`);

  fs.mkdirSync(p.backupDir, { recursive: true, mode: 0o700 });
  const manifest = { id, state: "started", startedAt: new Date().toISOString(), source, target, previous: prev, next, steps: [] };
  const record = (state, extra = {}) => {
    Object.assign(manifest, extra, { state });
    manifest.steps.push({ state, at: new Date().toISOString() });
    writeManifest(p.manifest, manifest);
  };
  record("started");

  let resumeWake = null;
  let moved = false;
  try {
    log(`Staging a copy in ${p.stagingDir}`);
    fs.mkdirSync(p.stagingDir, { mode: 0o700 });
    await deps.copy(source, p.staged);
    const staged = await deps.validate(p.staged);
    if (staged.cdhash !== next.cdhash) fail(`The staged copy differs from ${source} (cdhash ${staged.cdhash} vs ${next.cdhash}).`);
    record("staged");

    resumeWake = deps.pauseWake?.() ?? null;
    const pids = (await deps.running?.()) ?? [];
    if (pids.length) {
      log(`Quitting the running app (pid ${pids.join(", ")})`);
      if (!(await deps.quit(pids))) fail("The installed app didn't quit, so nothing was changed. Quit it from its menu and try again.");
    }
    record("quit", { quit: pids });

    if (deps.backupData) {
      log("Backing up your data");
      record("data-backed-up", { data: await deps.backupData(path.join(p.backupDir, "data")) });
    }

    // Durable before either move: an installer that dies between them is undone by the next one.
    record("swapping");
    let placed = false;
    try {
      if (prev) {
        log(`Moving the previous app (${prev.version}) to ${p.previous}`);
        fs.renameSync(target, p.previous);
        moved = true;
        record("previous-moved");
      }
      fs.renameSync(p.staged, target);
      placed = true;
      const installed = await deps.validate(target);
      if (installed.cdhash !== next.cdhash) fail(`The installed app differs from the staged one (cdhash ${installed.cdhash} vs ${next.cdhash}).`);
      record("installed", { installed, installedAt: new Date().toISOString() });
      log(`Installed ${installed.version} at ${target}`);
      const pruned = pruneBackups(backupRoot, { keep: id, log });
      return { id, backupDir: p.backupDir, previous: prev, installed, quit: pids, pruned };
    } catch (err) {
      // Put the previous app back, even if writing the manifest is what failed (a full disk).
      // The rejected one stays beside the backup to look at.
      try {
        if (placed && fs.existsSync(target)) fs.renameSync(target, path.join(p.backupDir, "rejected.app-backup"));
        if (moved && !fs.existsSync(target)) fs.renameSync(p.previous, target);
      } catch (undo) {
        err.message += ` Putting the previous app back failed too (${undo.message}); it's in ${p.previous}.`;
      }
      try {
        record("rolled-back", { error: err.message });
      } catch {}
      throw err;
    }
  } catch (err) {
    try {
      if (manifest.state !== "rolled-back") record("failed", { error: err.message });
    } catch {}
    throw err;
  } finally {
    // Only our own staging copy is removed; it's a duplicate of `source`.
    fs.rmSync(p.stagingDir, { recursive: true, force: true });
    resumeWake?.();
  }
}

/** Names of the install backup folders under `backupRoot`, newest first: real folders (never symlinks) with an install.json. */
function backupNames(backupRoot) {
  let names;
  try {
    names = fs.readdirSync(backupRoot);
  } catch {
    return [];
  }
  return names
    .filter((d) => {
      try {
        return fs.lstatSync(path.join(backupRoot, d)).isDirectory() && fs.lstatSync(path.join(backupRoot, d, MANIFEST)).isFile();
      } catch {
        return false;
      }
    })
    .sort()
    .reverse();
}

/** Every install backup under `backupRoot`, newest first. Unreadable manifests are skipped. */
function backups(backupRoot) {
  return backupNames(backupRoot)
    .filter((d) => {
      try {
        JSON.parse(fs.readFileSync(path.join(backupRoot, d, MANIFEST), "utf8"));
        return true;
      } catch {
        return false;
      }
    })
    .map((d) => ({ dir: path.join(backupRoot, d), hasPrevious: fs.existsSync(path.join(backupRoot, d, PREVIOUS)), ...JSON.parse(fs.readFileSync(path.join(backupRoot, d, MANIFEST), "utf8")) }));
}

/**
 * Deletes every install backup under `backupRoot` except `keep` (default: the newest). Only real
 * folders with an install.json are touched, never symlinks or anything else in the folder. A
 * folder that can't be deleted is logged and skipped. Returns the ids removed.
 */
function pruneBackups(backupRoot, { keep, log = () => {} } = {}) {
  const ours = backupNames(backupRoot);
  const kept = keep ?? ours[0];
  const removed = [];
  for (const d of ours) {
    if (d === kept) continue;
    try {
      fs.rmSync(path.join(backupRoot, d), { recursive: true, force: true }); // doesn't follow symlinks inside
      removed.push(d);
      log(`Removed old backup ${d}`);
    } catch (err) {
      log(`Couldn't remove old backup ${d}: ${err.message}`);
    }
  }
  return removed;
}

/**
 * Puts the app from an install backup (the newest that has one, or `id`) back at `target`. The
 * app it replaces is moved into that backup folder, not deleted. Data isn't touched: the data
 * backup stays in the folder to restore by hand if wanted.
 */
async function rollback({ target, backupRoot, id, ...deps }) {
  const release = acquireLock(target);
  try {
    return await rollbackLocked({ target, backupRoot, id, ...deps });
  } finally {
    release();
  }
}

async function rollbackLocked({ target, backupRoot, id, ...deps }) {
  const log = deps.log ?? (() => {});
  const all = backups(backupRoot);
  const b = id ? all.find((x) => x.id === id) : all.find((x) => x.hasPrevious);
  if (!b) fail(id ? `No install backup ${id} in ${backupRoot}.` : `No install backup with a previous app in ${backupRoot}.`);
  if (!b.hasPrevious) fail(`Backup ${b.id} has no previous app (${b.state}).`);
  const restored = await deps.describe(path.join(b.dir, PREVIOUS));
  const resumeWake = deps.pauseWake?.() ?? null;
  try {
    const pids = (await deps.running?.()) ?? [];
    if (pids.length && !(await deps.quit(pids))) fail("The installed app didn't quit, so nothing was changed.");
    let replaced = null;
    if (fs.existsSync(target)) {
      const current = await deps.describe(target);
      replaced = path.join(b.dir, `replaced-${current.version ?? "unknown"}-${stamp()}.app-backup`);
      log(`Moving ${current.version} to ${replaced}`);
      fs.renameSync(target, replaced);
    }
    fs.renameSync(path.join(b.dir, PREVIOUS), target);
    const m = JSON.parse(fs.readFileSync(path.join(b.dir, MANIFEST), "utf8"));
    m.state = "rolled-back";
    m.steps.push({ state: "rolled-back", at: new Date().toISOString(), replaced });
    writeManifest(path.join(b.dir, MANIFEST), m);
    log(`Restored ${restored.version} at ${target}`);
    return { id: b.id, restored, replaced };
  } finally {
    resumeWake?.();
  }
}

module.exports = { PREVIOUS, MANIFEST, LOCK, InstallError, stamp, plan, upgradeProblems, install, backups, pruneBackups, recoverInterrupted, lockHolder, acquireLock, rollback };
