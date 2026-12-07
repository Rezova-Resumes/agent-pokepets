// End-to-end checks of shortcut recording and the agent UI in a development Electron build.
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

import { spawn } from "node:child_process";
import { createOwnership, processTable } from "./lib/owned-processes.mjs";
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
if (!fs.existsSync(ELECTRON)) {
  console.error("✖ Electron isn't downloaded yet. Run: node node_modules/electron/install.js");
  process.exit(1);
}
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-e2e-")));
const dataDir = path.join(tmp, "data");
let child = null;
let failed = 0;
const ELECTRON_BUNDLE = path.join(ROOT, "node_modules/electron/dist/Electron.app/");

// Only processes this run spawned are ever signalled; see lib/owned-processes.mjs.
const procs = createOwnership(ELECTRON_BUNDLE);
const { track, signal, reapOrphans, owned } = procs;
const verifiedOwned = procs.verified;
const stopOwned = (c) => procs.stop(c);

/** Synchronous last resort for exit, errors, the deadline and signals. */
function cleanup() {
  procs.killAllSync();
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
  // T3CODE_HOME points at an empty folder, so the test app can't see or sign in to the real
  // T3 Code. T3's own variables (a T3 terminal's MCP credentials among them) are dropped.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^T3(CODE)?_/.test(k)));
  Object.assign(env, { HOME: tmp, T3CODE_HOME: path.join(tmp, ".t3"), POKEPETS_DEBUG: "1", POKEPETS_KEEP_PANEL: "1", POKEPETS_HEADLESS: "1" });
  if (customData) env.POKEPETS_DATA_DIR = dataDir;
  else delete env.POKEPETS_DATA_DIR;
  delete env.ELECTRON_RUN_AS_NODE; // set inside T3 Code's terminals; it would make Electron run as plain Node
  child = spawn(ELECTRON, [ROOT, "--remote-debugging-port=0", `--user-data-dir=${customData ? dataDir : path.join(tmp, "Library/Application Support/Agent PokePets Dev")}`], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  procs.add(child);
  child.stderr.on("data", () => {}); // drain
  child.on("exit", (code, sig) => child && console.log(`  (electron exited: ${code ?? sig})`));
}

async function devtoolsPort(dir = dataDir) {
  const file = path.join(dir, "DevToolsActivePort");
  return until(() => fs.existsSync(file) && Number(fs.readFileSync(file, "utf8").split("\n")[0]), "DevToolsActivePort", 15_000);
}

/** A DevTools connection to a renderer page, re-found after reloads and crashes. */
class Renderer {
  constructor(port) {
    this.port = port;
    this.ws = null;
    this.id = 0;
    this.pending = new Map();
  }

  async connect(page = "panel") {
    this.close();
    const target = await until(async () => {
      const list = await withTimeout(fetch(`http://127.0.0.1:${this.port}/json/list`).then((r) => r.json()), 2000, "target list");
      return list.find((t) => t.type === "page" && t.url.endsWith(`/${page}.html`));
    }, `${page} target`);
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
    await until(() => this.eval("typeof window.pokepets === 'object' && document.readyState === 'complete'"), `${page} ready`);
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
const fieldText = (panel) => panel.eval(`document.querySelector(".keycap")?.closest(".field")?.innerText ?? ""`);
async function startRecording(panel) {
  await panel.eval(`document.querySelector(".keycap").click()`);
  return until(async () => {
    const t = await panel.eval(`document.querySelector(".keycap")?.textContent`);
    return t === "Type shortcut…" && t;
  }, "recorder armed");
}
/** Presses keys in the recorder and waits for the shortcut row to change (an error or a new combo). */
async function press(panel, init) {
  const before = await fieldText(panel);
  await panel.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...${JSON.stringify(init)} })); true`);
  return until(async () => {
    const t = await fieldText(panel);
    return t !== before && !t.includes("Type shortcut") && t;
  }, "shortcut row updated");
}

launch();
const panel = new Renderer(await devtoolsPort());
await panel.connect();
await panel.eval("window.pokepets.chooseStarter(1)");

await check("Agents rows and controls keep keyboard focus across state updates and removal", async () => {
  const result = await panel.eval(`(async () => {
    const base = await window.pokepets.state();
    const now = Date.now();
    const session = (id, status) => ({ id, status, title: id, agent: "codex", startedAt: now, updatedAt: now });
    const needsInput = session("needs-input", "waiting");
    const working = session("working", "working");
    const done = session("done", "ready");
    const agentsTab = document.querySelector('[data-tab="agents"]');
    agentsTab.click();
    const row = (id) => document.querySelector('[data-key="session:' + id + '"]');
    const clearButton = () => document.querySelector('[data-key="group:finished"] button');
    const update = (...sessions) => render({ ...base, sessions });
    try {
      update(needsInput, working, done);
      const waitingRow = row(needsInput.id);
      const doneRow = row(done.id);
      const dismiss = doneRow.querySelector(".dismiss");
      const clear = clearButton();
      waitingRow.focus();
      update(needsInput, { ...working, detail: "New progress" }, done);
      const waitingKeptFocus = row(needsInput.id) === waitingRow && document.activeElement === waitingRow;
      const progressUpdated = row(working.id).querySelector(".detail").textContent === "New progress";
      clear.focus();
      update(needsInput, working, done);
      const clearKeptFocus = clearButton() === clear && document.activeElement === clear;
      doneRow.focus();
      dismiss.focus();
      const dismissReceivedFocus = document.activeElement === dismiss;
      const alsoDone = { ...working, status: "ready" };
      update(needsInput, alsoDone, done);
      update(needsInput, done, alsoDone);
      const dismissKeptFocus = row(done.id).querySelector(".dismiss") === dismiss && document.activeElement === dismiss;
      update(needsInput, { ...done, status: "working" }, alsoDone);
      const rowAfterDismissHidden = document.activeElement === doneRow && row(done.id) === doneRow;
      update(needsInput, alsoDone);
      const rowAfterRemoval = document.activeElement === row(working.id);
      update();
      const tabAfterRemoval = document.activeElement === agentsTab;
      return { waitingKeptFocus, progressUpdated, clearKeptFocus, dismissReceivedFocus, dismissKeptFocus, rowAfterDismissHidden, rowAfterRemoval, tabAfterRemoval };
    } finally {
      render(base);
    }
  })()`);
  for (const [name, passed] of Object.entries(result)) eq(passed, true, name);
});

await check("a failed handoff keeps the finished row visible until dismissed", async () => {
  const sessionId = "missing-destination";
  const id = `claude:${sessionId}`;
  const hookDir = path.join(dataDir, "app-dir");
  const port = Number(fs.readFileSync(path.join(hookDir, "port"), "utf8"));
  const token = fs.readFileSync(path.join(hookDir, "token"), "utf8").trim();
  const response = await withTimeout(fetch(`http://127.0.0.1:${port}/hook?agent=claude`, {
    method: "POST",
    headers: { "x-pokepets-token": token },
    body: JSON.stringify({ hook_event_name: "Stop", session_id: sessionId }),
  }), 2000, "fixture hook request");
  eq(response.status, 204, "hook accepted");

  const selector = JSON.stringify(`[data-key="session:${id}"]`);
  const row = `document.querySelector(${selector})`;
  await until(() => panel.eval(`${row}?.dataset.status === "ready"`), "finished row");
  await panel.eval(`${row}.click()`);
  await until(() => panel.eval(`!document.getElementById("session-open-error").hidden &&
    document.getElementById("session-open-error").textContent === "No session destination available."`), "handoff error");
  eq(await panel.eval(`${row}?.dataset.status`), "ready", "finished row retained");
  await panel.eval(`${row}.querySelector(".dismiss").click()`);
  await until(() => panel.eval(`!${row} && document.getElementById("session-open-error").hidden`), "dismiss clears row and error");
  const missing = await panel.eval(`window.pokepets.openSession(${JSON.stringify(id)})
    .then(() => null, (err) => err.message)`);
  if (!missing?.includes("no longer available")) throw new Error(`open missing session: ${missing}`);
  eq((await panel.eval("window.pokepets.state()")).sessionOpenError, null, "missing session has no stale banner");
});

await check("the collapsed tray shows the waiting card and flags hidden attention in amber", async () => {
  const pet = new Renderer(await devtoolsPort());
  await pet.connect("pet");
  try {
    const result = await pet.eval(`(async () => {
      const base = await window.pokepets.state();
      const now = Date.now();
      const session = (id, status) => ({ id, status, title: id, agent: "codex", startedAt: now, updatedAt: now });
      const one = session("first", "waiting");
      const two = session("second", "waiting");
      const working = session("work", "working");
      const update = (...sessions) => {
        expanded = false;
        render({ ...base, sessions, summary: summarize(sessions), settings: { ...base.settings, tray: "always", trayMax: 1 } });
        return Array.from(document.querySelectorAll(".card:not(.leave)"), (card) => card.dataset.id);
      };
      const wasExpanded = expanded;
      try {
        const single = update(one, working);
        const overflow = document.getElementById("more");
        const workingOverflow = overflow.textContent;
        const contested = update(one, two, working);
        return { single, workingOverflow, contested, attentionOverflow: overflow.innerText,
          amber: overflow.style.getPropertyValue("--tone") === "var(--amber)" && !overflow.classList.contains("hidden") };
      } finally {
        expanded = wasExpanded;
        render(base);
      }
    })()`);
    eq(result, { single: ["first"], workingOverflow: "+1 more", contested: ["first"], attentionOverflow: "+2 more · Needs you", amber: true }, "one-card tray");
  } finally {
    pet.close();
  }
});

await check("a successful sprite retry releases an interrupted one-shot animation", async () => {
  const pet = new Renderer(await devtoolsPort());
  await pet.connect("pet");
  try {
    const result = await pet.eval(`(async () => {
      const previous = { setSpecies: actor.setSpecies, retryAt: actor.retryAt, spriteLoad, oneShot, wasSleeping };
      let attempts = 0;
      try {
        actor.setSpecies = async () => ++attempts === 1 ? null : { w: 10, h: 10 };
        actor.retryAt = 0;
        spriteLoad = null;
        oneShot = true;
        wasSleeping = false;
        await loadPetSprite(1, false);
        const preservedOnFailure = oneShot;
        await loadPetSprite(1, false);
        return { preservedOnFailure, releasedOnSuccess: !oneShot, attempts };
      } finally {
        actor.setSpecies = previous.setSpecies;
        actor.retryAt = previous.retryAt;
        spriteLoad = previous.spriteLoad;
        oneShot = previous.oneShot;
        wasSleeping = previous.wasSleeping;
      }
    })()`);
    eq(result, { preservedOnFailure: true, releasedOnSuccess: true, attempts: 2 }, "sprite retry");
  } finally {
    pet.close();
  }
});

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

await check("T3 sign-in starts signed out, is in Settings, and can't reach a T3 outside the test", async () => {
  const st = await panel.eval("window.pokepets.state()");
  eq(st.t3Connection.status, "signed-out", "status");
  eq(JSON.stringify(st).includes("token\":"), false, "no token field in state");
  const row = await panel.eval(`(async () => { document.querySelector("[data-tab=settings]").click(); await new Promise(r => setTimeout(r, 300)); return document.querySelector("#t3-connection")?.innerText ?? ""; })()`);
  if (!/Connect T3 Code/.test(row)) throw new Error(`settings row: ${row}`);
  const err = await panel.eval("window.pokepets.t3Connect().then(() => 'connected', (e) => e.message)");
  if (!/isn't running/.test(err)) throw new Error(`connect: ${err}`);
  eq((await panel.eval("window.pokepets.state()")).t3Connection.status, "error", "status after a failed connect");
  eq(fs.existsSync(path.join(dataDir, "t3-auth.bin")), false, "no credentials stored");
});

panel.close();
await stopOwned(child);
const devData = path.join(tmp, "Library/Application Support/Agent PokePets Dev");
// A stored launchAtLogin=true (from an older build) must not lead to any login-item call.
fs.mkdirSync(devData, { recursive: true });
fs.writeFileSync(path.join(devData, "settings.json"), JSON.stringify({ launchAtLogin: true, settingsVersion: 3 }));
launch({ customData: false });
const devPanel = new Renderer(await devtoolsPort(devData));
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
  await procs.stop(crashed);
});

clearTimeout(deadline);

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
