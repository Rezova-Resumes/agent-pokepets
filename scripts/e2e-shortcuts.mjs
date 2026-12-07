// End-to-end check of shortcut recording in a real (development) Electron build.
//
//   node scripts/e2e-shortcuts.mjs
//
// Isolation: a temporary HOME and data directory, so it never touches ~/.agent-pokepets, the
// installed app's settings or its single-instance lock. The DevTools port is chosen by Electron
// (port 0) and read from the data directory.
// Reliability: every DevTools call has a timeout and the whole run has a deadline.
// Cleanup only signals processes this script started: the Electron PIDs it spawned and their
// direct children, each re-checked (parent PID and executable path) right before it is
// signalled. It never signals a process group and never matches processes by name, so it
// can't reach the shell or agent that runs it, T3 Code or the installed app.

import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON = path.join(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const DEADLINE_MS = Number(process.env.E2E_DEADLINE_MS) || 90_000; // lowered only to test cleanup
const CALL_TIMEOUT_MS = 5_000;

// Canonical path: the app resolves symlinks (/var → /private/var) before using its folders.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-e2e-")));
const dataDir = path.join(tmp, "data");
let child = null;
let failed = 0;
const ELECTRON_BUNDLE = path.join(ROOT, "node_modules/electron/dist/Electron.app/");

// ---- process ownership ----
// A process is ours only if it's recorded here with the PID, start time and executable seen
// when it was first observed as a child of a main process this run spawned (whose parent is
// this script). Every signal re-checks all three plus the parent PID, so a recycled PID or an
// unrelated process can never be signalled. No process groups, no name matching.
const owned = new Map(); // pid → { pid, start, exe, parent: pid it must still be under, or 1 once orphaned }
const mains = new Set(); // ChildProcess objects this run spawned

/** { pid, ppid, start, exe } for live processes; read-only. */
function processTable() {
  const out = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,lstart=,comm="], { encoding: "utf8" });
  return out
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s+(.*)$/.exec(l))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), start: m[3], exe: m[4] }));
}

/** Records spawned mains and any new direct children of them. Cheap; called often. */
function track(table = processTable()) {
  for (const c of mains) {
    if (!owned.has(c.pid)) {
      const p = table.find((x) => x.pid === c.pid && x.ppid === process.pid && x.exe.startsWith(ELECTRON_BUNDLE));
      if (p) owned.set(p.pid, { ...p, parent: process.pid, main: p.pid });
    }
  }
  for (const p of table) {
    const parent = owned.get(p.ppid);
    if (!owned.has(p.pid) && parent && parent.main === parent.pid && p.exe.startsWith(ELECTRON_BUNDLE) && isSame(parent, table)) {
      owned.set(p.pid, { ...p, parent: p.ppid, main: p.ppid });
    }
  }
}
const isSame = (rec, table) => table.some((x) => x.pid === rec.pid && x.start === rec.start && x.exe === rec.exe);

/** The live, still-verified processes we own: same PID, start time and executable, and a parent that is its main or 1 (orphaned). */
function verifiedOwned(filter = () => true, table = processTable()) {
  return [...owned.values()].filter((rec) => {
    if (!filter(rec)) return false;
    const now = table.find((x) => x.pid === rec.pid);
    return now && now.start === rec.start && now.exe === rec.exe && (now.ppid === rec.parent || now.ppid === 1);
  });
}

function signal(recs, sig) {
  for (const r of recs) {
    try {
      process.kill(r.pid, sig);
    } catch {}
  }
}

/** Kills owned processes that outlived their main (crash, timeout). Returns how many. */
function reapOrphans() {
  const table = processTable();
  const liveMains = new Set(verifiedOwned((r) => r.main === r.pid, table).map((r) => r.pid));
  const orphans = verifiedOwned((r) => r.main !== r.pid && !liveMains.has(r.main), table);
  signal(orphans, "SIGKILL");
  return orphans.length;
}

const tracker = setInterval(() => {
  try {
    track();
  } catch {}
}, 250);

/** Ends one launched app: SIGTERM, then SIGKILL after `graceMs`, then reaps its helpers. */
async function stopOwned(c, graceMs = 3000) {
  if (!c) return;
  track();
  const mine = (r) => r.main === c.pid;
  signal(verifiedOwned((r) => r.pid === c.pid), "SIGTERM");
  const end = Date.now() + graceMs;
  while (Date.now() < end && c.exitCode === null && c.signalCode === null) await sleep(100);
  if (c.exitCode === null && c.signalCode === null) signal(verifiedOwned(mine), "SIGKILL");
  await until(() => {
    signal(verifiedOwned(mine), "SIGKILL"); // helpers left behind are orphans now
    return verifiedOwned(mine).length === 0;
  }, "helpers exit");
  mains.delete(c);
}

/** Synchronous last resort for exit, errors, the deadline and signals. */
function cleanup() {
  clearInterval(tracker);
  try {
    track();
    signal(verifiedOwned(), "SIGKILL");
  } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGALRM"]) process.on(sig, () => process.exit(130));
const deadline = setTimeout(() => {
  console.error(`✖ deadline: run exceeded ${DEADLINE_MS / 1000}s`);
  process.exit(2);
}, DEADLINE_MS);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => (t = setTimeout(() => rej(new Error(`timed out after ${ms}ms: ${what}`)), ms)))]).finally(() => clearTimeout(t));
}
async function until(fn, what, ms = CALL_TIMEOUT_MS) {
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

// Files the installed app and the user's agents own. The run must leave them byte-identical.
const REAL_HOME = os.homedir();
const GUARDED = [
  ".agent-pokepets/hook.sh",
  ".agent-pokepets/port",
  ".agent-pokepets/token",
  ".agent-pokepets/wake",
  ".claude/settings.json",
  ".codex/hooks.json",
  // The installed app's settings.json and game.json aren't listed: while it runs it rewrites
  // them itself (dragging the pet, earning tokens), so a byte check would be unreliable.
].map((f) => path.join(REAL_HOME, f));
const fingerprint = () => Object.fromEntries(GUARDED.map((f) => [f, fs.existsSync(f) ? crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex") : null]));
const before = fingerprint();

function launch({ customData = true } = {}) {
  const env = { ...process.env, HOME: tmp, POKEPETS_DEBUG: "1", POKEPETS_KEEP_PANEL: "1" };
  if (customData) env.POKEPETS_DATA_DIR = dataDir;
  else delete env.POKEPETS_DATA_DIR;
  delete env.ELECTRON_RUN_AS_NODE; // set inside T3 Code's terminals; it would make Electron run as plain Node
  child = spawn(ELECTRON, [ROOT, "--remote-debugging-port=0", `--user-data-dir=${customData ? dataDir : path.join(tmp, "Library/Application Support/Agent PokePets Dev")}`], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  mains.add(child);
  child.stderr.on("data", () => {}); // drain
  child.on("exit", (code, sig) => child && console.log(`  (electron exited: ${code ?? sig})`));
}

async function devtoolsPort(dir = dataDir) {
  const file = path.join(dir, "DevToolsActivePort");
  return until(() => fs.existsSync(file) && Number(fs.readFileSync(file, "utf8").split("\n")[0]), "DevToolsActivePort", 15_000);
}

/** A DevTools connection to the panel page, re-found after reloads and crashes. */
class Panel {
  constructor(port) {
    this.port = port;
    this.ws = null;
    this.id = 0;
    this.pending = new Map();
  }

  async connect() {
    this.close();
    const target = await until(async () => {
      const list = await withTimeout(fetch(`http://127.0.0.1:${this.port}/json/list`).then((r) => r.json()), 2000, "target list");
      return list.find((t) => t.type === "page" && t.url.endsWith("/panel.html"));
    }, "panel target");
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      this.pending.get(d.id)?.resolve(d);
      this.pending.delete(d.id);
    };
    ws.onclose = () => {
      for (const p of this.pending.values()) p.reject(new Error("DevTools connection closed"));
      this.pending.clear();
    };
    await withTimeout(new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = () => rej(new Error("websocket error"))))), 3000, "websocket open");
    this.ws = ws;
    // Wait for the preload bridge and first state.
    await until(() => this.eval("typeof window.pokepets === 'object' && document.readyState === 'complete'"), "panel ready");
  }

  send(method, params = {}, ms = CALL_TIMEOUT_MS) {
    const id = ++this.id;
    const p = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ id, method, params }));
    return withTimeout(p, ms, method).finally(() => this.pending.delete(id));
  }

  /** Fire-and-forget, for commands that destroy the page before replying (reload, crash). */
  fire(method, params = {}) {
    this.ws.send(JSON.stringify({ id: ++this.id, method, params }));
  }

  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
    return r.result?.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
    this.ws = null;
  }
}

async function check(name, fn) {
  try {
    await fn();
    console.log(`✔ ${name}`);
  } catch (err) {
    failed++;
    console.log(`✖ ${name}\n    ${err.message}`);
  }
}
const eq = (a, b, what) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
};

const registered = (panel) => panel.eval("window.pokepets.debugShortcuts().then((r) => r[0].registered)");
const shortcut = (panel) => panel.eval("window.pokepets.state().then((s) => s.shortcuts[0])");
const openSettings = (panel) => panel.eval(`(async () => { document.querySelector("[data-tab=settings]").click(); await new Promise(r => setTimeout(r, 300)); return Boolean(document.querySelector(".keycap")); })()`);
const startRecording = (panel) => panel.eval(`(async () => { document.querySelector(".keycap").click(); await new Promise(r => setTimeout(r, 200)); return document.querySelector(".keycap").textContent; })()`);
const press = (panel, init) =>
  panel.eval(`(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...${JSON.stringify(init)} })); await new Promise(r => setTimeout(r, 400)); return document.querySelector(".keycap").closest(".field").innerText; })()`);

launch();
const panel = new Panel(await devtoolsPort());
await panel.connect();
await panel.eval("window.pokepets.chooseStarter(1)");

await check("development build starts with shortcuts off", async () => {
  const s = await shortcut(panel);
  eq([s.enabled, s.state], [false, "off"], "togglePet");
  eq(await registered(panel), false, "registered");
});

await check("enabling registers ⌃⌥P", async () => {
  await panel.eval("window.pokepets.setShortcut('togglePet', { enabled: true })");
  eq(await registered(panel), true, "registered");
});

await check("recording releases the shortcut; Escape restores it", async () => {
  await until(() => openSettings(panel), "settings tab");
  eq(await startRecording(panel), "Type shortcut…", "keycap");
  await until(async () => (await registered(panel)) === false, "released while recording");
  await press(panel, { key: "Escape", code: "Escape" });
  await until(() => registered(panel), "restored after Escape");
});

await check("recording ⌃⌥K applies it", async () => {
  await startRecording(panel);
  await press(panel, { key: "˚", code: "KeyK", ctrlKey: true, altKey: true });
  eq((await shortcut(panel)).accelerator, "Control+Alt+K", "accelerator");
  await until(() => registered(panel), "⌃⌥K registered");
});

for (const [combo, keys, msg] of [
  ["⌘,", { key: ",", code: "Comma", metaKey: true }, "standard app shortcut"],
  ["⌘=", { key: "=", code: "Equal", metaKey: true }, "standard app shortcut"],
  ["⌃A", { key: "a", code: "KeyA", ctrlKey: true }, "text editing"],
  ["⌃⌥Space", { key: " ", code: "Space", ctrlKey: true, altKey: true }, "input sources"],
]) {
  await check(`recording ${combo} is refused and leaves ⌃⌥K active`, async () => {
    await startRecording(panel);
    const text = await press(panel, keys);
    if (!text.includes(msg)) throw new Error(`message: ${JSON.stringify(text)}`);
    eq((await shortcut(panel)).accelerator, "Control+Alt+K", "accelerator");
    await until(() => registered(panel), "still registered");
  });
}

await check("reloading the panel mid-recording restores the shortcut", async () => {
  await startRecording(panel);
  await until(async () => (await registered(panel)) === false, "released");
  panel.fire("Page.reload");
  await sleep(500);
  await panel.connect();
  await until(() => registered(panel), "restored after reload");
});

await check("a crashed panel restores the shortcut and reloads", async () => {
  await until(() => openSettings(panel), "settings tab");
  await startRecording(panel);
  await until(async () => (await registered(panel)) === false, "released");
  panel.fire("Page.crash");
  await sleep(800);
  await panel.connect(); // only succeeds if the app reloaded the panel
  await until(() => registered(panel), "restored after crash");
});

await check("hiding the panel mid-recording restores the shortcut", async () => {
  await until(() => openSettings(panel), "settings tab");
  await startRecording(panel);
  await until(async () => (await registered(panel)) === false, "released");
  await panel.eval("window.pokepets.hidePanel()");
  await until(() => registered(panel), "restored after hide");
});

await check("a suspend the panel never ends times out after 15 s", async () => {
  await panel.eval("window.pokepets.recordShortcut(true)"); // main process only; no recorder in the page
  eq(await registered(panel), false, "released");
  await until(() => registered(panel), "restored by timeout", 17_000);
});

await check("a throwaway run keeps its hook dir inside its data dir and refuses hook changes", async () => {
  const p = await panel.eval("window.pokepets.state().then((s) => s.profile)");
  eq([p.dataDir, p.appDir, p.manageHooks, p.manageLoginItem], [dataDir, path.join(dataDir, "app-dir"), false, false], "profile");
  const port = Number(fs.readFileSync(path.join(dataDir, "app-dir/port"), "utf8"));
  if (!(port > 0) || port === 47621) throw new Error(`port ${port}`);
  const err = await panel.eval("window.pokepets.installHooks({}).then(() => 'installed', (e) => e.message)");
  if (!/installed app/.test(err)) throw new Error(`install-hooks: ${err}`);
});

panel.close();
await stopOwned(child);
const devData = path.join(tmp, "Library/Application Support/Agent PokePets Dev");
// A stored launchAtLogin=true (from an older build) must not lead to any login-item call.
fs.mkdirSync(devData, { recursive: true });
fs.writeFileSync(path.join(devData, "settings.json"), JSON.stringify({ launchAtLogin: true, settingsVersion: 3 }));
launch({ customData: false });
const devPanel = new Panel(await devtoolsPort(devData));
await devPanel.connect();

await check("npm start defaults: separate name, data dir, hook dir and port", async () => {
  const p = await devPanel.eval("window.pokepets.state().then((s) => s.profile)");
  eq([p.appName, p.dataDir, p.appDir, p.port], ["Agent PokePets Dev", devData, path.join(tmp, ".agent-pokepets-dev"), 47622], "profile");
  eq(fs.readdirSync(path.join(tmp, ".agent-pokepets-dev")).sort(), ["port", "token", "wake"], "dev hook dir (no hook.sh)");
  eq(fs.existsSync(path.join(tmp, ".agent-pokepets")), false, "production hook dir under the test HOME");
  const login = await devPanel.eval("window.pokepets.setSettings({ launchAtLogin: true }).then((s) => s.launchAtLogin)");
  eq(login, false, "launchAtLogin");
});

await check("a stored launchAtLogin=true never reaches the macOS login-item API in development", async () => {
  eq(await devPanel.eval("window.pokepets.debugLoginItemCalls()"), 0, "calls after start and setSettings");
  await devPanel.eval("window.pokepets.setSettings({ launchAtLogin: false })");
  eq(await devPanel.eval("window.pokepets.debugLoginItemCalls()"), 0, "calls after turning it off");
  eq(JSON.parse(fs.readFileSync(path.join(devData, "settings.json"), "utf8")).launchAtLogin, false, "stored value");
});
devPanel.close();
await stopOwned(child);

await check("the installed app's files and the agents' hook files are unchanged", async () => {
  const after = fingerprint();
  const changed = GUARDED.filter((f) => before[f] !== after[f]);
  if (changed.length) throw new Error(`changed: ${changed.join(", ")}`);
});

await check("a crashed main process leaves no orphaned helpers", async () => {
  launch(); // throwaway data dir again
  const crashed = child;
  await until(() => {
    track();
    return verifiedOwned((r) => r.main === crashed.pid && r.pid !== crashed.pid).length >= 2;
  }, "helpers started", 10_000);
  const helpers = verifiedOwned((r) => r.main === crashed.pid && r.pid !== crashed.pid).map((r) => r.pid);
  signal(verifiedOwned((r) => r.pid === crashed.pid), "SIGKILL"); // simulate a crash of main only
  await until(() => crashed.signalCode !== null, "main exit");
  await until(() => {
    reapOrphans();
    const live = processTable();
    return helpers.every((pid) => !live.some((p) => p.pid === pid && owned.get(pid)?.start === p.start));
  }, "orphans reaped");
  mains.delete(crashed);
});

clearTimeout(deadline);
clearInterval(tracker);
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
