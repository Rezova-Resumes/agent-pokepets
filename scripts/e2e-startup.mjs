// End-to-end: the pet, the menu bar icon and Settings come up whatever the Keychain does, and a
// pet window that wasn't shown (or is gone) comes back. Runs a development Electron build.
//
//   node scripts/e2e-startup.mjs
//
// Each scenario launches the app in a throwaway profile (temporary HOME, data folder and T3 home,
// POKEPETS_HEADLESS=1) with POKEPETS_TEST_KEYCHAIN making the app's in-memory test key slow,
// refused or broken. The real Keychain is never used. Only processes this script spawned are
// ever signalled (see lib/owned-processes.mjs).

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOwnership } from "./lib/owned-processes.mjs";
import { evalWhenReady } from "./lib/devtools.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON_BUNDLE = path.join(ROOT, "node_modules/electron/dist/Electron.app/");
const ELECTRON = path.join(ELECTRON_BUNDLE, "Contents/MacOS/Electron");
const DEADLINE_MS = 150_000;
if (!fs.existsSync(ELECTRON)) {
  console.error("✖ Electron isn't downloaded yet. Run: node node_modules/electron/install.js");
  process.exit(1);
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-e2e-startup-")));
const procs = createOwnership(ELECTRON_BUNDLE);
process.on("exit", () => {
  procs.killAllSync();
  fs.rmSync(tmp, { recursive: true, force: true });
});
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => process.exit(130));
setTimeout(() => {
  console.error(`✖ deadline: run exceeded ${DEADLINE_MS / 1000}s`);
  process.exit(2);
}, DEADLINE_MS).unref();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(ok, what, detail) {
  console.log(`${ok ? "✔" : "✖"} ${what}${!ok && detail !== undefined ? `\n    ${JSON.stringify(detail)}` : ""}`);
  if (!ok) failed++;
}
async function until(fn, what, ms = 15_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(150);
  }
  throw new Error(`timed out after ${ms}ms: ${what}${last instanceof Error ? ` (${last.message})` : ""}`);
}

// Stands in for a sign-in stored by an earlier launch. The test key is made fresh each launch,
// so it can't decrypt this: exactly what a reset or refused Keychain looks like.
const STORED = Buffer.from("not-decryptable-by-this-launch");

async function launch(name, keychain) {
  const dir = path.join(tmp, name);
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(path.join(dir, "home/Library/Preferences"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "t3-auth.bin"), STORED, { mode: 0o600 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^T3(CODE)?_/.test(k) && k !== "ELECTRON_RUN_AS_NODE"));
  Object.assign(env, {
    HOME: path.join(dir, "home"),
    CFFIXED_USER_HOME: path.join(dir, "home"),
    T3CODE_HOME: path.join(dir, ".t3"),
    POKEPETS_DATA_DIR: dataDir,
    POKEPETS_DEBUG: "1",
    POKEPETS_HEADLESS: "1",
    POKEPETS_KEEP_PANEL: "1",
    POKEPETS_TEST_KEYCHAIN: keychain,
  });
  const started = Date.now();
  const child = spawn(ELECTRON, [ROOT, "--remote-debugging-port=0", `--user-data-dir=${dataDir}`], { env, stdio: ["ignore", "ignore", "pipe"] });
  procs.add(child);
  child.stderr.on("data", () => {});
  const portFile = path.join(dataDir, "DevToolsActivePort");
  const port = await until(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), "DevToolsActivePort");
  const target = async (page) =>
    until(async () => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return list.find((t) => t.type === "page" && t.url.endsWith(`/${page}.html`));
    }, `${page} page`);
  const panel = await target("panel");
  const evalPanel = (expr, timeoutMs = 10_000) => evalWhenReady(panel.webSocketDebuggerUrl, expr, { timeoutMs });
  await until(() => evalPanel("Boolean(window.pokepets)"), "panel bridge");
  return { child, dataDir, started, target, evalPanel, stop: () => procs.stop(child) };
}

const startup = (app) => app.evalPanel("window.pokepets.debugStartup()");
const storedIntact = (app) => Buffer.compare(fs.readFileSync(path.join(app.dataDir, "t3-auth.bin")), STORED) === 0;

// 1. A Keychain that takes its time (an unanswered prompt): nothing waits for it at launch.
{
  const app = await launch("slow", "block:4000");
  const s = await until(async () => {
    const v = await startup(app);
    return v.pet?.visible && v.tray && v.panel ? v : null;
  }, "pet, tray and panel");
  const upMs = Date.now() - app.started;
  check(Boolean(s.pet?.visible && s.tray && s.panel) && upMs < 4000, `slow Keychain: pet, menu bar icon and panel are up ${upMs} ms after launch, before the 4 s Keychain wait could end`, s);
  check(s.t3 === "locked", "slow Keychain: the stored sign-in shows as locked", s.t3);
  check(Array.isArray(s.keychainCalls) && s.keychainCalls.length === 0, "slow Keychain: launch made no Keychain call", s.keychainCalls);
  // Unlock is when the wait happens, and the sign-in survives a key that can't read it.
  const t0 = Date.now();
  await app.evalPanel("window.pokepets.t3Unlock()", 20_000);
  const after = await startup(app);
  check(Date.now() - t0 >= 3500, "slow Keychain: the wait happens on Unlock, not at launch");
  check(after.t3 === "unavailable", "slow Keychain: an unreadable sign-in shows as unavailable", after.t3);
  check(storedIntact(app), "slow Keychain: the stored sign-in file is untouched");
  check(after.pet?.visible === true, "slow Keychain: the pet is still on screen");
  await app.stop();
}

// 2. A Keychain that says no: Quick Chat explains, nothing re-prompts, the rest keeps working.
{
  const app = await launch("denied", "deny");
  await until(async () => (await startup(app)).pet?.visible, "pet visible");
  check((await startup(app)).keychainCalls.length === 0, "denied Keychain: launch made no Keychain call");
  // Opening Quick Chat is what first needs the sign-in.
  await app.evalPanel("window.pokepets.debugQuickChat('open')");
  let s = await until(async () => {
    const v = await startup(app);
    return v.t3 !== "locked" ? v : null;
  }, "Quick Chat to read the sign-in");
  check(s.t3 === "unavailable", "denied Keychain: status is unavailable", s.t3);
  const calls = s.keychainCalls.length;
  check(calls >= 1, "denied Keychain: it was asked once something needed the sign-in", s.keychainCalls);
  const qcPage = await app.target("quickchat");
  {
    const view = await evalWhenReady(qcPage.webSocketDebuggerUrl, "window.quickChat.load()", { timeoutMs: 10_000 });
    check(view.ready === false && /Keychain/.test(view.connection?.error ?? ""), "denied Keychain: Quick Chat says why", view.connection);
    check((await startup(app)).keychainCalls.length === calls, "denied Keychain: reopening Quick Chat doesn't prompt again");
  }
  check(storedIntact(app), "denied Keychain: the stored sign-in file is untouched");
  check((await startup(app)).pet?.visible === true, "denied Keychain: the pet is still on screen");
  await app.stop();
}

// 3. Unavailable Keychain, plus the pet window coming back.
{
  const app = await launch("unavailable", "unavailable");
  await until(async () => (await startup(app)).pet?.visible, "pet visible");
  await app.evalPanel("window.pokepets.t3Unlock()");
  const s = await startup(app);
  check(s.t3 === "unavailable" && storedIntact(app), "unavailable Keychain: unavailable, sign-in kept", s.t3);

  const pw = (op) => app.evalPanel(`window.pokepets.debugPetWindow(${JSON.stringify(op)})`);
  let r = await pw("hide-window"); // a window that never got shown
  check(r.visible === false, "pet window hidden behind the app's back", r);
  r = await pw("reopen");
  check(r.visible === true, "reopening the app shows it again", r);
  r = await pw("destroy-window");
  check(r.exists === false, "pet window destroyed", r);
  await pw("reopen");
  const back = await until(async () => {
    const v = await startup(app);
    return v.pet?.visible ? v : null;
  }, "recreated pet visible", 8000).catch(() => null);
  check(Boolean(back), "reopening the app recreates and shows it");

  // A pet you hid stays hidden: no fallback brings it back. Hidden right as a new pet window
  // is created, so its show timers are all still armed.
  await app.evalPanel(`(async () => {
    await window.pokepets.debugPetWindow("destroy-window");
    await window.pokepets.debugPetWindow("reopen");
    await window.pokepets.setPetVisible(false);
  })()`);
  await sleep(4000); // past every fallback timer
  const hidden = await startup(app);
  check(hidden.pet?.visible !== true && hidden.petVisibleSetting === false, "a pet you hid stays hidden, even with its show timers armed", hidden);
  // Opening the app again is asking for it: it comes back.
  await pw("reopen");
  const reshown = await until(async () => {
    const v = await startup(app);
    return v.pet?.visible && v.petVisibleSetting ? v : null;
  }, "pet back after reopen", 8000).catch(() => null);
  check(Boolean(reshown), "reopening the app brings back a pet you hid");
  await app.stop();
}

console.log(failed ? `\n✖ ${failed} check(s) failed` : "\n✔ all startup checks passed");
process.exit(failed ? 1 : 0);
