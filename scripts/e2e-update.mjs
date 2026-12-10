#!/usr/bin/env node
// End-to-end: in-app updates against a fake release folder, on copies of the packaged app in a
// temporary folder. Never touches /Applications, the installed app's data, the real backups
// folder or GitHub, and publishes nothing.
//
//   npm run package && npm run sign:release && npm run e2e:update
//   npm run e2e:update -- --build          packages and signs first
//   npm run e2e:update -- --keep           leaves the temporary folder for a look afterwards
//
// The app under test is a copy of dist/'s release-signed build in <tmp>/<scenario>/Applications,
// started in a throwaway profile (temporary HOME, data folder and T3 home, POKEPETS_HEADLESS=1,
// POKEPETS_DEBUG=1) with POKEPETS_UPDATE_FEED pointing at a release folder made from another
// copy whose version is bumped and which is signed again:
//   1. signed by someone else (ad hoc)       → "Install this update by hand", nothing swapped
//   2. a zip that doesn't match SHA256SUMS   → an error, nothing swapped
//   3. a good build → downloaded and verified; Restart waits while Quick Chat is open; then the
//      app quits, the detached applier swaps it (previous app kept in a backup) and reopens it,
//      and the new version cleans up its download
//   4. a good build, then a normal Quit → installed without reopening
// Processes are only ever signalled when their executable is inside this run's temporary folder.

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as asar from "@electron/asar";
import { evalWhenReady } from "./lib/devtools.mjs";
import { CHANNELS, designatedRequirement, loadIdentity, requirementFor, signApp } from "./lib/local-signing.mjs";
import { processTable } from "./lib/owned-processes.mjs";
import { next } from "./lib/semver.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_NAME = "Agent PokePets";
const DIST_APP = path.join(ROOT, `dist/${APP_NAME}-darwin-arm64/${APP_NAME}.app`);
const DEADLINE_MS = 600_000;
const release = CHANNELS.release;
const keep = process.argv.includes("--keep");

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
const sha256 = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const plist = (app, key) => sh("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, path.join(app, "Contents/Info.plist")]);

if (process.platform !== "darwin") {
  console.log("macOS only; skipped.");
  process.exit(0);
}
const env0 = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^T3(CODE)?_/.test(k) && k !== "ELECTRON_RUN_AS_NODE"));
if (process.argv.includes("--build")) {
  execFileSync("npm", ["run", "package"], { cwd: ROOT, stdio: "inherit", env: env0 });
  signApp(release, DIST_APP);
}
const identity = loadIdentity(release).sha1;
if (!fs.existsSync(DIST_APP) || designatedRequirement(DIST_APP) !== requirementFor(release, identity)) {
  console.error(`✖ ${path.relative(ROOT, DIST_APP)} isn't a release-signed build. Run: npm run package && npm run sign:release (or pass --build)`);
  process.exit(1);
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-e2e-update-")));
console.log(`Working in ${tmp}`);

/** Every process whose executable is inside this run's folder: only ours can be. */
const ours = () => processTable().filter((p) => p.exe.startsWith(`${tmp}/`));
function killOurs() {
  for (const p of ours()) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {}
  }
}
process.on("exit", () => {
  killOurs();
  if (!keep) fs.rmSync(tmp, { recursive: true, force: true });
});
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => process.exit(130));
setTimeout(() => {
  console.error(`✖ deadline: run exceeded ${DEADLINE_MS / 1000}s`);
  process.exit(2);
}, DEADLINE_MS).unref();

let failed = 0;
function check(ok, what, detail) {
  console.log(`${ok ? "✔" : "✖"} ${what}${!ok && detail !== undefined ? `\n    ${JSON.stringify(detail)}` : ""}`);
  if (!ok) failed++;
  return ok;
}
async function until(fn, what, ms = 30_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(250);
  }
  throw new Error(`timed out after ${ms}ms: ${what}${last instanceof Error ? ` (${last.message})` : last ? ` (${JSON.stringify(last)})` : ""}`);
}

// What this run must leave alone.
const INSTALLED = `/Applications/${APP_NAME}.app`;
const REAL_BACKUPS = path.join(os.homedir(), "Library/Application Support/Agent PokePets Backups");
const guard = () => ({
  installed: fs.existsSync(INSTALLED) ? `${plist(INSTALLED, "CFBundleShortVersionString")} ${fs.statSync(path.join(INSTALLED, "Contents/Info.plist")).mtimeMs}` : null,
  backups: fs.existsSync(REAL_BACKUPS) ? fs.readdirSync(REAL_BACKUPS).sort().join(",") : null,
});
const before = guard();

// ---------- builds and the fake feed ----------

const CURRENT = plist(DIST_APP, "CFBundleShortVersionString");
const NEW = next(CURRENT, "patch");

/** A copy of the packaged app claiming to be `version`, signed with the release identity or ad hoc. */
async function makeBuild(dir, version, sign) {
  fs.mkdirSync(dir, { recursive: true });
  const app = path.join(dir, `${APP_NAME}.app`);
  sh("ditto", [DIST_APP, app]);
  for (const key of ["CFBundleShortVersionString", "CFBundleVersion"]) sh("/usr/libexec/PlistBuddy", ["-c", `Set :${key} ${version}`, path.join(app, "Contents/Info.plist")]);
  const archive = path.join(app, "Contents/Resources/app.asar");
  const x = path.join(dir, "asar");
  asar.extractAll(archive, x);
  const pkg = JSON.parse(fs.readFileSync(path.join(x, "package.json"), "utf8"));
  fs.writeFileSync(path.join(x, "package.json"), JSON.stringify({ ...pkg, version }, null, 2));
  await asar.createPackage(x, archive);
  fs.rmSync(x, { recursive: true });
  asar.uncacheAll();
  const hash = crypto.createHash("sha256").update(asar.getRawHeader(archive).headerString).digest("hex");
  sh("/usr/libexec/PlistBuddy", ["-c", `Set :ElectronAsarIntegrity:Resources/app.asar:hash ${hash}`, path.join(app, "Contents/Info.plist")]);
  if (sign === "release") signApp(release, app, { identity });
  else {
    sh("codesign", ["--force", "--sign", "-", path.join(app, "Contents/Resources/pokepets-helper")]);
    sh("codesign", ["--force", "--deep", "--sign", "-", app]);
  }
  return app;
}

/** Lays out <feed>/releases.json and <feed>/v<version>/ with the zip and SHA256SUMS. */
function publish(feed, app, version, { corrupt = false } = {}) {
  const tag = `v${version}`;
  const dir = path.join(feed, tag);
  fs.mkdirSync(dir, { recursive: true });
  const name = `Agent-PokePets-${version}-arm64.zip`;
  sh("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, path.join(dir, name)]);
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), `${corrupt ? "0".repeat(64) : sha256(path.join(dir, name))}  ${name}\n`);
  const asset = (n) => ({ name: n, size: fs.statSync(path.join(dir, n)).size });
  const releases = [{ tag_name: tag, draft: false, prerelease: false, html_url: `https://github.com/Rezova-Resumes/agent-pokepets/releases/tag/${tag}`, assets: [asset(name), asset("SHA256SUMS")] }];
  fs.writeFileSync(path.join(feed, "releases.json"), JSON.stringify(releases, null, 2));
  return feed;
}

// ---------- the app ----------

async function connect(dataDir) {
  const portFile = path.join(dataDir, "DevToolsActivePort");
  const port = await until(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), "app start", 60_000);
  const target = await until(async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
    return list.find((t) => t.url.endsWith("/panel.html"));
  }, "panel");
  const ev = (expr) => evalWhenReady(target.webSocketDebuggerUrl, `new Promise((r, j) => { const go = () => window.pokepets ? Promise.resolve(${expr}).then(r, j) : setTimeout(go, 100); go(); })`);
  return { ev, view: () => ev('window.pokepets.debugUpdate("view")') };
}

/** Starts a copy of the current release-signed build in its own throwaway profile. */
async function launch(name, feed) {
  const dir = path.join(tmp, name);
  const app = path.join(dir, "Applications", `${APP_NAME}.app`);
  fs.mkdirSync(path.dirname(app), { recursive: true });
  sh("ditto", [DIST_APP, app]);
  const home = path.join(dir, "home");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(path.join(home, "Library/Preferences"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const env = {
    ...env0,
    HOME: home,
    CFFIXED_USER_HOME: home,
    T3CODE_HOME: path.join(dir, ".t3"),
    POKEPETS_DATA_DIR: dataDir,
    POKEPETS_DEBUG: "1",
    POKEPETS_HEADLESS: "1",
    POKEPETS_UPDATE_FEED: feed,
  };
  const out = fs.openSync(path.join(dir, "app.log"), "a");
  const child = spawn(path.join(app, "Contents/MacOS", APP_NAME), ["--remote-debugging-port=0"], { env, stdio: ["ignore", out, out] });
  fs.closeSync(out);
  const exited = new Promise((r) => child.on("exit", r));
  return { dir, app, dataDir, child, exited, ...(await connect(dataDir)) };
}

const settled = (v) => ["ready", "error"].includes(v.status) && v;

// ---------- scenarios ----------

async function signedBySomeoneElse() {
  console.log("\n— a build signed by someone else");
  const feed = publish(path.join(tmp, "feed-adhoc"), await makeBuild(path.join(tmp, "build-adhoc"), NEW, "adhoc"), NEW);
  const a = await launch("adhoc", feed);
  const v = await until(async () => settled(await a.view()), "the check to finish", 120_000);
  check(v.status === "error" && v.manual === true, "refused, as an update to install by hand", v);
  check(/Install this update by hand/.test(v.error ?? ""), `says so: "${v.error}"`);
  check(v.enabled && v.test, "the test feed is in use");
  check(!fs.existsSync(path.join(a.dataDir, "updates", NEW)), "the refused download is removed");
  check(plist(a.app, "CFBundleShortVersionString") === CURRENT, "the app wasn't touched");
  await a.ev('window.pokepets.debugUpdate("quit")');
  await a.exited;
}

async function checksumMismatch() {
  console.log("\n— a zip that doesn't match SHA256SUMS");
  const feed = publish(path.join(tmp, "feed-corrupt"), await makeBuild(path.join(tmp, "build-corrupt"), NEW, "release"), NEW, { corrupt: true });
  const a = await launch("corrupt", feed);
  const v = await until(async () => settled(await a.view()), "the check to finish", 120_000);
  check(v.status === "error" && !v.manual && /doesn't match SHA256SUMS/.test(v.error ?? ""), "refused: doesn't match SHA256SUMS", v);
  check(plist(a.app, "CFBundleShortVersionString") === CURRENT, "the app wasn't touched");
  await a.ev('window.pokepets.debugUpdate("quit")');
  await a.exited;
}

async function goodUpdate() {
  console.log("\n— a good update");
  const feed = publish(path.join(tmp, "feed-good"), await makeBuild(path.join(tmp, "build-good"), NEW, "release"), NEW);
  const a = await launch("good", feed);
  const startedAt = Date.now();
  let v = await until(async () => settled(await a.view()), "the download to finish", 180_000);
  if (!check(v.status === "ready" && v.version === NEW, `${NEW} downloaded and verified in ${Math.round((Date.now() - startedAt) / 1000)}s`, v)) return;
  check(v.staged?.app?.startsWith(path.join(a.dataDir, "updates", NEW)), "staged in the profile's data folder", v.staged);
  check(!fs.existsSync(path.join(a.dataDir, "updates", NEW, `Agent-PokePets-${NEW}-arm64.zip`)), "the zip is gone once unpacked and checked");

  // Never restart while Quick Chat is open.
  await a.ev('window.pokepets.debugQuickChat("open")');
  await until(async () => (await a.ev('window.pokepets.debugQuickChat("state")')).visible, "Quick Chat to open", 10_000);
  v = await a.ev('window.pokepets.debugUpdate("restart")');
  check(v.status === "ready" && v.restartPending && v.waitingFor.includes("Quick Chat closes"), "Restart waits while Quick Chat is open", v);
  await sleep(4000);
  check(a.child.exitCode === null, "still running 4 s later");

  const portFile = path.join(a.dataDir, "DevToolsActivePort");
  fs.rmSync(portFile, { force: true });
  await a.ev('window.pokepets.debugQuickChat("toggle")');
  const code = await Promise.race([a.exited, sleep(20_000).then(() => "timeout")]);
  check(code !== "timeout", "quits once Quick Chat closes", code);

  // The applier swaps the app and reopens it in the same throwaway profile.
  const b = await connect(a.dataDir).catch((err) => {
    console.log(fs.readFileSync(path.join(a.dataDir, "updates", "apply.log"), "utf8"));
    throw err;
  });
  const after = await until(async () => {
    const x = await b.view();
    return x.status !== "checking" && x;
  }, "the new app to settle");
  check(after.appVersion === NEW && after.current === NEW, `reopened as ${NEW}`, after);
  check(after.status === "idle", "and it's up to date", after);
  check(plist(a.app, "CFBundleShortVersionString") === NEW, `${path.relative(tmp, a.app)} is ${NEW}`);
  check(designatedRequirement(a.app) === requirementFor(release, identity), "signed as before");
  const result = JSON.parse(fs.readFileSync(path.join(a.dataDir, "updates", "last-apply.seen.json"), "utf8"));
  check(result.ok === true && result.version === NEW, "the applier reported success", result);
  const backup = result.backupDir ?? "";
  check(backup.startsWith(path.join(a.dataDir, "install-backups")), "the backup is in the test profile", backup);
  check(fs.existsSync(path.join(backup, "previous.app-backup")) && plist(path.join(backup, "previous.app-backup"), "CFBundleShortVersionString") === CURRENT, `the previous app (${CURRENT}) is kept`);
  const manifest = JSON.parse(fs.readFileSync(path.join(backup, "install.json"), "utf8"));
  check(manifest.state === "installed", "install.json says installed", manifest.state);
  check(fs.existsSync(path.join(backup, "data", "app-data", "settings.json")) && !fs.existsSync(path.join(backup, "data", "app-data", "updates")), "data backed up, without the downloads");
  check(!fs.existsSync(path.join(a.dataDir, "updates", NEW)), "the new version removed the download");
  await b.ev('window.pokepets.debugUpdate("quit")');
  await until(() => !ours().some((p) => p.exe === path.join(a.app, "Contents/MacOS", APP_NAME)), "the new app to quit", 15_000);
}

async function installOnQuit() {
  console.log("\n— installed on Quit");
  const feed = publish(path.join(tmp, "feed-quit"), await makeBuild(path.join(tmp, "build-quit"), NEW, "release"), NEW);
  const a = await launch("quit", feed);
  const v = await until(async () => settled(await a.view()), "the download to finish", 180_000);
  if (!check(v.status === "ready", `${NEW} ready`, v)) return;
  await a.ev('window.pokepets.debugUpdate("quit")');
  await a.exited;
  const result = await until(() => {
    const f = path.join(a.dataDir, "updates", "last-apply.json");
    return fs.existsSync(f) && JSON.parse(fs.readFileSync(f, "utf8"));
  }, "the applier to finish", 120_000);
  check(result.ok === true, "a normal Quit installed it", result);
  check(plist(a.app, "CFBundleShortVersionString") === NEW, `${path.relative(tmp, a.app)} is ${NEW}`);
  await sleep(3000);
  check(!ours().some((p) => p.exe === path.join(a.app, "Contents/MacOS", APP_NAME)), "and didn't reopen it");
}

try {
  console.log(`Updating ${CURRENT} → ${NEW} (fake releases; nothing is published)`);
  await signedBySomeoneElse();
  await checksumMismatch();
  await goodUpdate();
  await installOnQuit();
} catch (err) {
  check(false, err.message);
}
const now = guard();
check(JSON.stringify(now) === JSON.stringify(before), "/Applications and the real backups folder are unchanged", { before, now });
console.log(failed ? `\n✖ ${failed} check(s) failed${keep ? ` (kept ${tmp})` : ""}` : "\n✔ all update checks passed");
process.exit(failed ? 1 : 0);
