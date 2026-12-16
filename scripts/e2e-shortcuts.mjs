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
import { createRequire } from "node:module";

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
  ".copilot/hooks/agent-pokepets.json",
  ".cursor/hooks.json",
  ".kiro/hooks/agent-pokepets.json",
  ".config/opencode/plugins/agent-pokepets.js",
  ".junie/config.json",
  ".config/devin/config.json",
  ".pi/agent/extensions/agent-pokepets.js",
  ...["TaskStart", "TaskResume", "UserPromptSubmit", "PreToolUse", "PostToolUse", "TaskComplete", "TaskError", "TaskCancel", "SessionShutdown"].map((e) => `.cline/hooks/${e}`),
  // The installed app's settings.json and game.json aren't listed: while it runs it rewrites
  // them itself (dragging the pet, earning tokens), so a byte check would be unreliable.
].map((f) => path.join(REAL_HOME, f));
const fingerprint = () => Object.fromEntries(GUARDED.map((f) => [f, fs.existsSync(f) ? crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex") : null]));
const before = fingerprint();

function launch({ customData = true, t3Home = path.join(tmp, ".t3"), extraEnv = {} } = {}) {
  // T3CODE_HOME points at an empty folder, so the test app can't see or sign in to the real
  // T3 Code. T3's own variables (a T3 terminal's MCP credentials among them) are dropped.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^T3(CODE)?_/.test(k)));
  Object.assign(env, { HOME: tmp, T3CODE_HOME: t3Home, POKEPETS_DEBUG: "1", POKEPETS_KEEP_PANEL: "1", POKEPETS_HEADLESS: "1", ...extraEnv });
  if (customData) env.POKEPETS_DATA_DIR = dataDir;
  else delete env.POKEPETS_DATA_DIR;
  delete env.ELECTRON_RUN_AS_NODE; // set inside T3 Code's terminals; it would make Electron run as plain Node
  // A previous run's port file would point at a closed port.
  fs.rmSync(path.join(customData ? dataDir : path.join(tmp, "Library/Application Support/Agent PokePets Dev"), "DevToolsActivePort"), { force: true });
  child = spawn(ELECTRON, [ROOT, "--remote-debugging-port=0", `--user-data-dir=${customData ? dataDir : path.join(tmp, "Library/Application Support/Agent PokePets Dev")}`], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  procs.add(child);
  child.stderr.on("data", (d) => process.env.E2E_STDERR && fs.appendFileSync(process.env.E2E_STDERR, d)); // drain
  child.on("exit", (code, sig) => child && console.log(`  (electron exited: ${code ?? sig})`));
}

async function devtoolsPort(dir = dataDir) {
  const file = path.join(dir, "DevToolsActivePort");
  return until(() => fs.existsSync(file) && Number(fs.readFileSync(file, "utf8").split("\n")[0]), "DevToolsActivePort", 15_000);
}

/** A DevTools connection to a renderer page, re-found after reloads and crashes. */
class Renderer {
  constructor(port, page = "panel", bridge = "pokepets") {
    this.port = port;
    this.page = page.replace(/\.html$/, "");
    this.bridge = bridge;
    this.ws = null;
    this.id = 0;
    this.pending = new Map();
  }

  async connect(page = this.page, bridge = this.bridge) {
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
    await until(() => this.eval(`typeof window.${bridge} === 'object' && document.readyState === 'complete'`), `${page} ready`);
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

await check("the encounter banner keeps keyboard focus across state updates and hiding", async () => {
  const result = await panel.eval(`(async () => {
    const base = await window.pokepets.state();
    const wild = (speciesId, name) => ({ speciesId, name, level: 5 });
    const enc = (id, ...options) => ({ id, milestone: 1, options });
    const update = (...pendingEncounters) => render({ ...base, game: { ...base.game, pendingEncounters } });
    const banner = document.getElementById("encounter-banner");
    const agentsTab = document.querySelector('[data-tab="agents"]');
    agentsTab.click();
    const pair = () => enc("a", wild(25, "Pikachu"), wild(133, "Eevee"));
    try {
      update(pair());
      const eevee = banner.querySelector('[data-key="wild:1:133:0"]');
      eevee.focus();
      update(pair());
      const keptOnSamePush = document.activeElement === eevee;
      update(pair(), enc("b", wild(1, "Bulbasaur")));
      const sameButtonAfterRebuild = document.activeElement !== eevee && document.activeElement?.dataset.key === "wild:1:133:0" && banner.contains(document.activeElement);
      update(enc("b", wild(1, "Bulbasaur")));
      const firstButtonWhenGone = document.activeElement?.dataset.key === "catch";
      update();
      const tabAfterHide = document.activeElement === agentsTab;
      return { keptOnSamePush, sameButtonAfterRebuild, firstButtonWhenGone, tabAfterHide };
    } finally {
      render(base);
    }
  })()`);
  for (const [name, passed] of Object.entries(result)) eq(passed, true, name);
});

await check("the footer's Trainer card button keeps keyboard focus across state updates", async () => {
  const result = await panel.eval(`(async () => {
    const base = await window.pokepets.state();
    try {
      const button = document.querySelector("#footer .footer-today");
      button.focus();
      render({ ...base, usage: { ...base.usage, today: { claude: 1234 } }, health: { ...base.health, t3: !base.health.t3 } });
      const kept = document.activeElement === button && document.querySelector("#footer .footer-today") === button;
      const updated = button.textContent.includes("1K");
      const t3Updated = document.querySelector("#footer .t3-status").classList.contains("on") === !base.health.t3;
      return { kept, updated, t3Updated };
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

await check("subagent progress survives grouping, flags exceptions and clears on the same parent card", async () => {
  const pet = new Renderer(await devtoolsPort());
  await pet.connect("pet");
  try {
    const result = await pet.eval(`(async () => {
      const base = await window.pokepets.state();
      const wasExpanded = expanded;
      const now = Date.now();
      const parent = { id: "p", title: "Checkout review", agent: "claude", status: "working", startedAt: now, updatedAt: now };
      const other = { ...parent, id: "other", title: "Search", updatedAt: now + 1 };
      const show = (done, total, exception) => {
        const settings = { ...base.settings, sources: {}, showSubagents: false, tray: "always", trayMax: 3 };
        const runWorkers = Array.from({ length: total }, (_, i) => ({
          child: "child-" + i, status: i < done ? "completed" : i === done && exception === "failed" ? "failed" : "running",
        }));
        const live = runWorkers.filter((w) => w.status === "running").map((w, i) => ({
          ...parent, id: "t3:" + w.child, subagent: true, parentId: parent.id, title: "Run tests",
          status: i === 0 && exception === "waiting" ? "waiting" : "working",
        }));
        const sessions = mergeSessions({ t3: [{ ...parent, runWorkers }, other, ...live], settings });
        render({ ...base, sessions, summary: summarize(sessions), settings });
        const card = cardEls.get(expanded || exception ? "p" : "group:working");
        const badge = card.querySelector(".subagents");
        return [badge.textContent, badge.dataset.state, badge.querySelectorAll("i").length,
          badge.querySelectorAll(".done").length, card.dataset.status, card.offsetWidth, card.offsetHeight];
      };
      try {
        expanded = false;
        const group = show(2, 4);
        const line = cardEls.get("group:working").querySelector(".line").textContent;
        expanded = true;
        const half = show(2, 4);
        expanded = false;
        const waiting = show(2, 4, "waiting");
        const request = cardEls.get("p").querySelector(".line").textContent;
        const failure = show(2, 4, "failed");
        expanded = true;
        const six = show(4, 6);
        const seven = show(5, 7);
        const all = show(4, 4);
        const card = cardEls.get("p");
        updateCard(card, sessionItem({ ...parent, status: "ready" }), false);
        const badge = card.querySelector(".subagents");
        return { group, line, half, waiting, request, failure, six, seven, all, ready: [card.dataset.status, badge.hidden, badge.childElementCount] };
      } finally {
        expanded = wasExpanded;
        render(base);
      }
    })()`);
    const half = ["2/4 subagents", "", 4, 2, "working", 296, 46];
    eq(result, {
      group: half, line: "Checkout review", half,
      waiting: ["1 needs you", "waiting", 4, 2, "waiting", 296, 46], request: "Run tests",
      failure: ["1 failed", "failed", 4, 2, "working", 296, 46],
      six: ["4/6 subagents", "", 6, 4, "working", 296, 46],
      seven: ["5/7 subagents", "", 0, 0, "working", 296, 46],
      all: ["4/4 subagents", "complete", 4, 4, "working", 296, 46],
      ready: ["ready", true, 0],
    }, "progress");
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
  for (const opts of [{}, { provider: "copilot" }, { provider: "cursor" }, { provider: "kiro" }, { provider: "opencode" }, { provider: "junie" }, { provider: "devin" }, { provider: "cline" }, { provider: "pi" }]) {
    for (const method of ["installHooks", "uninstallHooks"]) {
      const err = await panel.eval(`window.pokepets.${method}(${JSON.stringify(opts)}).then(() => 'changed', (e) => e.message)`);
      if (!/installed app/.test(err)) throw new Error(`${method}: ${err}`);
    }
  }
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

// ---------- Quick Chat, against a fake T3 Code ----------

const require = createRequire(import.meta.url);
const { startFakeT3 } = require("../test/fixtures/fake-t3.js");
const fakeT3 = await startFakeT3();
{
  const st = fakeT3.state;
  const launches = new Map();
  st.tools.orchestrator_capabilities = (_a, tok) => ({
    runtimeMode: tok.access,
    providers: [
      { providerInstanceId: "claudeAgent", displayName: "Claude", models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5", options: [{ id: "effort", values: ["low", "medium", "high"], default: "medium" }] }, { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" }], constraints: [] },
      { providerInstanceId: "codex", displayName: "Codex", models: [{ id: "gpt-6.2-sol", options: [{ id: "reasoningEffort", values: ["low", "high"], default: "low" }] }], constraints: [] },
    ],
  });
  st.tools.t3_project_list = () => ({ projects: [{ id: "p1", title: "Demo", workspaceRoot: "/tmp/demo", updatedAt: "2026-12-01T00:00:00Z" }, { id: "p2", title: "Other", workspaceRoot: "/tmp/other", updatedAt: "2026-11-01T00:00:00Z" }] });
  st.tools.t3_thread_list = () => ({ threads: [{ threadId: "busy-1", title: "Busy thread", status: "running", runtimeMode: "approval-required", providerInstanceId: "codex" }] });
  st.tools.t3_thread_launch = (a) => {
    if (!launches.has(a.clientRequestId)) launches.set(a.clientRequestId, `launched-${launches.size + 1}`);
    return { threadId: launches.get(a.clientRequestId), projectId: a.projectId, runId: "r1", status: "starting" };
  };
  st.tools.t3_thread_send = (a) => ({ threadId: a.threadId, messageId: "m1", runId: "r2", status: "queued", delivery: "queued" });
  st.tools.t3_thread_send_attachments = (a) => ({ threadId: a.threadId, messageId: "m2", runId: "r3", status: "running" });
}
const qcCalls = (name) => fakeT3.state.toolCalls.filter((c) => c.name === name);
launch({ t3Home: fakeT3.home, extraEnv: { POKEPETS_E2E_BROWSER: "1", POKEPETS_KEEP_COMPOSER: "1", POKEPETS_HELPER_PATH: path.join(ROOT, "test/fixtures/fake-helper.js") } });
const port = await devtoolsPort();
const qcPanel = new Renderer(port);
await qcPanel.connect();
let composerPage = null;

const KEYS = { Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38, Digit1: 49, Digit2: 50, Digit3: 51, Comma: 188 };
async function key(page, code, { meta = false, shift = false } = {}) {
  const k = code.startsWith("Digit") ? code.slice(5) : code === "Comma" ? "," : code;
  const base = { key: k, code, windowsVirtualKeyCode: KEYS[code], nativeVirtualKeyCode: KEYS[code], modifiers: (meta ? 4 : 0) | (shift ? 8 : 0) };
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}
const qcState = () => qcPanel.eval("window.pokepets.debugQuickChat('state')");
async function openComposer() {
  await qcPanel.eval("window.pokepets.debugQuickChat('open')");
  await until(async () => (await qcState()).visible, "composer visible");
  if (!composerPage) {
    composerPage = new Renderer(port, "quickchat", "quickChat");
    await composerPage.connect();
  }
  await until(() => composerPage.eval("document.activeElement?.id === 'prompt' && !document.querySelector('#notice').textContent.includes('Loading')"), "prompt focused");
}
/** With E2E_SHOTS=<dir>, saves the composer as a PNG, for checking the design by eye. */
async function shot(name) {
  if (!process.env.E2E_SHOTS) return;
  const { data } = (await composerPage.send("Page.captureScreenshot", { format: "png" })).result;
  fs.mkdirSync(process.env.E2E_SHOTS, { recursive: true });
  fs.writeFileSync(path.join(process.env.E2E_SHOTS, `${name}.png`), Buffer.from(data, "base64"));
}
const modelText = () => composerPage.eval("document.querySelector('#model .v').textContent");
// Nothing amber in Quick Chat: no pills above the text box, no dot, no highlighted rows.
const noAmber = () => composerPage.eval("!document.querySelector('#dest, .pill, #more-dot, .dot, .row .v.changed')");
const rowValue = (key) => composerPage.eval(`[...document.querySelectorAll('#advanced .row')].find((r) => r.querySelector('.k').textContent === ${JSON.stringify(key)})?.querySelector('.v').textContent ?? null`);
const rows = () => composerPage.eval("[...document.querySelectorAll('#advanced .row')].map((r) => r.querySelector('.k').textContent + ': ' + r.querySelector('.v').textContent)");
const menuOpen = () => until(() => composerPage.eval("Boolean(document.querySelector('.menu-item.active'))"), "menu open with its items");

await check("pressing Option+Space repeatedly while it opens makes one composer", async () => {
  eq(await qcPanel.eval("window.pokepets.debugQuickChat('open-many')"), 1, "composer windows");
});

/** Types into the composer and waits until both the text box and the main process have it. */
async function typeText(text) {
  const want = (await composerPage.eval("document.querySelector('#prompt').value")) + text;
  await composerPage.send("Input.insertText", { text });
  await until(async () => (await composerPage.eval("document.querySelector('#prompt').value")) === want && (await qcState()).draft === want, `typed "${text}"`);
}
async function clearText() {
  await composerPage.eval("(() => { const p = document.querySelector('#prompt'); p.value = ''; p.dispatchEvent(new Event('input')); return true; })()");
  await until(async () => (await qcState()).draft === "", "draft cleared");
}
async function escapeComposer() {
  await key(composerPage, "Escape");
  await until(async () => !(await qcState()).visible, "composer hidden");
}

await check("Quick Chat opens with the text box focused and asks to connect when signed out", async () => {
  await openComposer();
  const notice = await composerPage.eval("document.querySelector('#notice').innerText");
  if (!/Connect T3 Code/.test(notice)) throw new Error(`notice: ${notice}`);
  eq(await composerPage.eval("document.querySelector('#send').disabled"), true, "send disabled");
  await shot("1-signed-out");
});

await check("Escape hides it and keeps the draft in memory", async () => {
  await typeText("Draft that survives");
  await escapeComposer();
  await openComposer();
  eq(await composerPage.eval("document.querySelector('#prompt').value"), "Draft that survives", "draft");
  await clearText();
  await escapeComposer();
});

await check("after connecting, it's compact: text box, model and send; no project or thread shown by default", async () => {
  await qcPanel.eval("window.pokepets.t3Connect()");
  eq((await qcPanel.eval("window.pokepets.state()")).t3Connection.access, "approval-required", "access");
  await openComposer();
  await until(async () => (await modelText()) === "Claude Opus 5.5", "model");
  eq(await composerPage.eval("document.querySelector('#prompt').placeholder"), "Ask anything…", "placeholder");
  eq(await noAmber(), true, "no pills or dot");
  eq(await composerPage.eval("document.querySelector('#advanced').classList.contains('hidden')"), true, "options collapsed");
  eq(await composerPage.eval("document.querySelector('#attach').disabled"), false, "attach button active");
  eq(await composerPage.eval("Math.round(document.querySelector('#card').getBoundingClientRect().width)"), 360, "card width");
  await shot("2-ready");
});

await check("⌘, shows project, thread, thinking and access; defaults are No project, New thread, Approval required", async () => {
  await key(composerPage, "Comma", { meta: true });
  await until(async () => (await rows()).length >= 4, "options rows");
  eq(await rows(), ["Project: No project", "Thread: New thread", "Thinking: Medium", "Access: Approval required"], "rows");
  await shot("3-expanded");
  await key(composerPage, "Comma", { meta: true });
  await until(() => composerPage.eval("document.querySelector('#advanced').classList.contains('hidden')"), "collapsed again");
});

await check("keyboard: ⌘3 opens the model picker, arrows move, Enter picks, Escape closes only the menu", async () => {
  await key(composerPage, "Digit3", { meta: true });
  await menuOpen();
  await key(composerPage, "ArrowDown");
  await new Promise((r) => setTimeout(r, 150));
  await shot("4-model-menu");
  await key(composerPage, "Enter");
  await until(async () => (await modelText()) === "Claude Haiku 5.5", "model changed");
  eq(await composerPage.eval("document.activeElement?.id"), "prompt", "focus back in the text box");
  await key(composerPage, "Digit3", { meta: true });
  await menuOpen();
  await key(composerPage, "ArrowUp");
  await key(composerPage, "Enter");
  await until(async () => (await modelText()) === "Claude Opus 5.5", "model back");
  await key(composerPage, "Digit3", { meta: true });
  await menuOpen();
  await key(composerPage, "Escape");
  await until(() => composerPage.eval("document.querySelector('#menu').classList.contains('hidden')"), "menu closed");
  eq((await qcState()).visible, true, "composer still open");
});

await check("Option+Space toggles: closes like Escape (draft kept), and opens again", async () => {
  await typeText("Toggle draft");
  await qcPanel.eval("window.pokepets.debugQuickChat('toggle')");
  await until(async () => !(await qcState()).visible, "closed by the shortcut");
  eq((await qcState()).draft, "Toggle draft", "draft kept");
  await qcPanel.eval("window.pokepets.debugQuickChat('toggle')");
  await until(async () => (await qcState()).visible, "opened by the shortcut");
  await until(async () => (await composerPage.eval("document.querySelector('#prompt').value")) === "Toggle draft", "draft shown");
  await clearText();
});

await check("Enter sends one launch to a new scratch thread, even when pressed twice; the pet shows a working card", async () => {
  await typeText("Write the release notes");
  await key(composerPage, "Enter");
  await key(composerPage, "Enter");
  await until(() => qcCalls("t3_thread_launch").length >= 1, "launch");
  await until(async () => !(await qcState()).visible, "composer closed after sending");
  eq(qcCalls("t3_thread_launch").length, 1, "launch calls");
  const a = qcCalls("t3_thread_launch")[0].arguments;
  eq([a.scratch, a.projectId, a.message, a.modelSelection.instanceId, a.modelSelection.model, a.runtimeMode, a.interactionMode], [true, undefined, "Write the release notes", "claudeAgent", "claude-opus-5-5", "approval-required", "default"], "launch arguments");
  if (!/^pokepets-qc-/.test(a.clientRequestId)) throw new Error(`request id ${a.clientRequestId}`);
  const card = (await qcPanel.eval("window.pokepets.state()")).sessions.find((x) => x.id === "t3:launched-1");
  eq([card?.status, card?.detail], ["working", "Sending…"], "card");
});

await check("another project and a running thread show in the options panel, nothing amber; the message is queued, never steered", async () => {
  await openComposer();
  await key(composerPage, "Digit1", { meta: true });
  await menuOpen();
  await key(composerPage, "ArrowDown");
  await key(composerPage, "Enter");
  await until(async () => (await rowValue("Project")) === "Demo", "project picked");
  await key(composerPage, "Digit2", { meta: true });
  await until(() => composerPage.eval("document.querySelectorAll('.menu-item').length >= 2 && Boolean(document.querySelector('.menu-item.active'))"), "thread list");
  await key(composerPage, "ArrowDown");
  await key(composerPage, "Enter");
  await until(async () => (await rowValue("Thread")) === "Busy thread", "thread picked");
  eq(await noAmber(), true, "no pills, dot or highlighted rows");
  await typeText("Also update the changelog");
  await shot("5-existing-thread");
  await key(composerPage, "Enter");
  await until(() => qcCalls("t3_thread_send").length === 1, "send");
  eq(qcCalls("t3_thread_send")[0].arguments.mode, "queue", "mode");
});

await check("a fresh Quick Chat goes back to No project and a new thread", async () => {
  await until(async () => !(await qcState()).visible, "closed after sending");
  await openComposer();
  await until(async () => (await modelText()) === "Claude Opus 5.5", "loaded");
  eq(await composerPage.eval("document.querySelector('#advanced').classList.contains('hidden')"), true, "options collapsed");
  await key(composerPage, "Comma", { meta: true });
  await until(async () => (await rowValue("Project")) === "No project", "back to No project");
  eq(await rowValue("Thread"), "New thread", "new thread");
  await key(composerPage, "Comma", { meta: true });
});

// Images: real PNGs made in the page, delivered as a paste and as a drop.
const MAKE_PNG = `async (w, h, hue) => { const c = new OffscreenCanvas(w, h); const g = c.getContext("2d"); g.fillStyle = "hsl(" + hue + ",70%,55%)"; g.fillRect(0, 0, w, h); return new File([await c.convertToBlob({ type: "image/png" })], "shot-" + hue + ".png", { type: "image/png" }); }`;
const thumbCount = () => composerPage.eval("document.querySelectorAll('.thumb').length");
async function pasteImage(hue) {
  const before = await thumbCount();
  await composerPage.eval(`(async () => { const f = await (${MAKE_PNG})(320, 200, ${hue}); const dt = new DataTransfer(); dt.items.add(f); document.querySelector('#prompt').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return true; })()`);
  await until(async () => (await thumbCount()) === before + 1, "pasted image");
}
async function dropImage(hue) {
  const before = await thumbCount();
  await composerPage.eval(`(async () => { const f = await (${MAKE_PNG})(200, 320, ${hue}); const dt = new DataTransfer(); dt.items.add(f); document.querySelector('#card').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); return true; })()`);
  await until(async () => (await thumbCount()) === before + 1, "dropped image");
}

await check("images: paste and drop add thumbnails, × removes one; nothing is uploaded yet", async () => {
  await openComposer();
  await until(async () => (await modelText()) === "Claude Opus 5.5", "loaded");
  const uploadsBefore = fakeT3.state.uploadPosts.length;
  await until(async () => (await qcPanel.eval("window.pokepets.debugQuickChat('geometry')")).composer.height > 0, "measured");
  await new Promise((r) => setTimeout(r, 200));
  const h0 = (await qcPanel.eval("window.pokepets.debugQuickChat('geometry')")).composer.height;
  await pasteImage(10);
  await dropImage(200);
  await pasteImage(120);
  eq(await thumbCount(), 3, "thumbnails");
  await until(async () => (await qcPanel.eval("window.pokepets.debugQuickChat('geometry')")).composer.height > h0, "composer grew for the thumbnails");
  // The whole card is inside the window: nothing clipped.
  eq(await composerPage.eval("(() => { const c = document.querySelector('#card').getBoundingClientRect(); return c.bottom <= innerHeight && c.top >= 0; })()"), true, "card fits its window");
  eq(await composerPage.eval("Math.round(document.querySelector('#card').getBoundingClientRect().width)"), 360, "width unchanged");
  const g = await qcPanel.eval("window.pokepets.debugQuickChat('geometry')");
  eq(g.side, "below", "still below the pet");
  await shot("6-images");
  await composerPage.eval("document.querySelectorAll('.thumb')[1].click()");
  await until(async () => (await thumbCount()) === 2, "removed");
  eq(fakeT3.state.uploadPosts.length, uploadsBefore, "no uploads before Send");
});

await check("Escape discards the images and keeps the text", async () => {
  await typeText("Draft with pictures");
  await escapeComposer();
  await openComposer();
  await until(async () => (await composerPage.eval("document.querySelector('#prompt').value")) === "Draft with pictures", "draft kept");
  eq(await thumbCount(), 0, "images discarded");
  await pasteImage(40);
  await qcPanel.eval("window.pokepets.debugQuickChat('toggle')");
  await until(async () => !(await qcState()).visible, "closed with the shortcut");
  await openComposer();
  eq(await thumbCount(), 0, "images discarded by the shortcut too");
  await clearText();
});

await check("sending a new thread with an image uploads it to T3 and launches once", async () => {
  await pasteImage(300);
  await typeText("What's in this picture?");
  const launches = qcCalls("t3_thread_launch").length;
  await key(composerPage, "Enter");
  await until(() => qcCalls("t3_thread_launch").length === launches + 1, "launch");
  await until(async () => !(await qcState()).visible, "closed after sending");
  const a = qcCalls("t3_thread_launch").at(-1).arguments;
  eq([a.scratch, a.message, a.attachments?.length, a.attachments?.[0].type, a.attachments?.[0].mimeType], [true, "What's in this picture?", 1, "image", "image/png"], "launch with the image");
  const up = fakeT3.state.uploads.get(a.attachments[0].id);
  if (!up?.bytes || up.bytes.length !== a.attachments[0].sizeBytes) throw new Error("the image bytes didn't reach T3");
  eq(fakeT3.state.uploadPosts.at(-1).auth, null, "upload carries no sign-in token");
});

await check("an image to a running thread asks first; Cancel sends nothing", async () => {
  await openComposer();
  await key(composerPage, "Digit1", { meta: true });
  await menuOpen();
  await key(composerPage, "ArrowDown");
  await key(composerPage, "Enter");
  await key(composerPage, "Digit2", { meta: true });
  await until(() => composerPage.eval("document.querySelectorAll('.menu-item').length >= 2 && Boolean(document.querySelector('.menu-item.active'))"), "thread list");
  await key(composerPage, "ArrowDown");
  await key(composerPage, "Enter");
  await until(async () => (await rowValue("Thread")) === "Busy thread", "thread picked");
  await pasteImage(60);
  await typeText("See this");
  const sends = qcCalls("t3_thread_send_attachments").length;
  const uploads = fakeT3.state.uploadPosts.length;
  await key(composerPage, "Enter");
  await until(() => composerPage.eval("!document.querySelector('#confirm').classList.contains('hidden')"), "confirmation shown");
  const text = await composerPage.eval("document.querySelector('#confirm').innerText");
  if (!/steers the agent/.test(text) || !/Send and steer/.test(text)) throw new Error(`confirmation: ${text}`);
  await shot("7-confirm-steer");
  eq(fakeT3.state.uploadPosts.length, uploads, "nothing uploaded while asking");
  await key(composerPage, "Escape");
  await until(() => composerPage.eval("document.querySelector('#confirm').classList.contains('hidden')"), "cancelled");
  eq(qcCalls("t3_thread_send_attachments").length, sends, "nothing sent");
  eq((await qcState()).visible, true, "Escape closed only the question");
  await escapeComposer();
});

// Appshots, with test/fixtures/fake-helper.js standing in for the native helper.
const appshotsState = () => qcPanel.eval("window.pokepets.debugAppshots('state')");
const thumbNames = () => composerPage.eval("[...document.querySelectorAll('.thumb')].map((t) => t.getAttribute('aria-label'))");

await check("Appshots: off by default; the helper isn't running and ⌃⌥A isn't registered", async () => {
  const s = await appshotsState();
  eq([s.view.enabled, s.view.watching, s.running], [false, false, false], "off, nothing running");
  eq(s.view.available, true, "the test helper is used");
  await qcPanel.eval("window.pokepets.setShortcut('appshot', { enabled: true })");
  const sc = (await qcPanel.eval("window.pokepets.state()")).shortcuts.find((x) => x.id === "appshot");
  eq([sc.display, sc.state, sc.needs], ["⌃⌥A", "unavailable", "appshots"], "shortcut waits for Appshots");
  eq(await qcPanel.eval("window.pokepets.debugShortcuts().then((r) => r.find((x) => x.id === 'appshot').registered)"), false, "not registered");
  eq((await appshotsState()).running, false, "still nothing running");
});

await check("Appshots: turning them on watches Command+Command and registers ⌃⌥A", async () => {
  let v = await qcPanel.eval("window.pokepets.setAppshots({ enabled: true })");
  // ChatGPT running on this Mac starts Command+Command off; turn it on for the test.
  if (!v.commandCommand) v = await qcPanel.eval("window.pokepets.setAppshots({ commandCommand: true })");
  eq([v.enabled, v.commandCommand, v.watching], [true, true, true], "on and watching");
  eq(v.permissions, { inputMonitoring: true, screenRecording: true }, "permissions");
  const sc = (await qcPanel.eval("window.pokepets.state()")).shortcuts.find((x) => x.id === "appshot");
  eq(sc.state, "active", "shortcut active");
  eq(await qcPanel.eval("window.pokepets.debugShortcuts().then((r) => r.find((x) => x.id === 'appshot').registered)"), true, "registered");
  await openSettings(qcPanel);
  const text = await until(async () => {
    const t = await qcPanel.eval("document.querySelector('#appshots')?.innerText ?? ''");
    return /Command\+Command/.test(t) && /Screen Recording/.test(t) && /Input Monitoring/.test(t) ? t : null;
  }, "Settings shows Appshots with both permissions");
  if (!/Allowed/.test(text) || /Not allowed/.test(text)) throw new Error(`Settings: ${text}`);
  if (process.env.E2E_SHOTS) {
    await qcPanel.eval("(document.querySelector('#appshots').previousElementSibling.scrollIntoView(), true)");
    const { data } = (await qcPanel.send("Page.captureScreenshot", { format: "png" })).result;
    fs.writeFileSync(path.join(process.env.E2E_SHOTS, "9-appshots-settings.png"), Buffer.from(data, "base64"));
  }
});

await check("Appshots: a shot opens Quick Chat with the window as a removable image; nothing is sent", async () => {
  const uploads = fakeT3.state.uploadPosts.length;
  const sends = () => fakeT3.state.toolCalls.filter((c) => /^t3_thread_(launch|send)/.test(c.name)).length;
  const calls = sends();
  const r = await qcPanel.eval("window.pokepets.debugAppshots('trigger')");
  eq(r.ok, true, "shot taken");
  await openComposer();
  await until(async () => (await thumbNames()).includes("Remove Fake App window.png"), "Appshot thumbnail");
  await shot("8-appshot");
  await new Promise((r) => setTimeout(r, 300));
  eq([fakeT3.state.uploadPosts.length, sends()], [uploads, calls], "nothing sent by itself");
  await composerPage.eval("document.querySelector('.thumb').click()");
  await until(async () => (await thumbCount()) === 0, "removed");
  // Command+Command adds another to the open Quick Chat.
  await qcPanel.eval("window.pokepets.debugAppshots('emit-gesture', { app: 'Notes', windowId: 7 })");
  await until(async () => (await thumbNames()).includes("Remove Notes window.png"), "gesture shot");
  eq(fakeT3.state.uploadPosts.length, uploads, "no uploads");
  eq(sends(), calls, "no launches or sends");
  // Escape drops it, like any image.
  await escapeComposer();
  await openComposer();
  eq(await thumbCount(), 0, "discarded on close");
});

await check("Appshots: a window that's gone shows an error, no image", async () => {
  await qcPanel.eval("window.pokepets.debugAppshots('emit-gesture', { app: 'Gone', windowId: 404 })");
  await until(() => composerPage.eval("document.querySelector('#error').textContent.includes(\"isn't on screen\")"), "error shown");
  eq(await thumbCount(), 0, "no image");
  await escapeComposer();
});

await check("Appshots: without Screen Recording, Settings explains adding the app with +", async () => {
  const v = await qcPanel.eval("window.pokepets.debugAppshots('fake-permissions', { screenRecording: false })");
  eq(v.permissions?.screenRecording, false, "Screen Recording off");
  await openSettings(qcPanel);
  const text = await until(async () => {
    const t = await qcPanel.eval("document.querySelector('#appshots-manual-add')?.innerText ?? ''");
    return t || null;
  }, "add-by-hand steps shown");
  if (!/Screen & System Audio Recording, click \+/.test(text) || /Input Monitoring/.test(text)) throw new Error(`steps: ${text}`);
  // Running from source there is no .app of its own to show.
  eq(await qcPanel.eval("[...document.querySelectorAll('#appshots button')].some((b) => b.textContent === 'Show in Finder')"), false, "no Finder button from source");
  if (process.env.E2E_SHOTS) {
    await qcPanel.eval("(document.querySelector('#appshots-manual-add').scrollIntoView({ block: 'center' }), true)");
    const { data } = (await qcPanel.send("Page.captureScreenshot", { format: "png" })).result;
    fs.writeFileSync(path.join(process.env.E2E_SHOTS, "10-appshots-manual-add.png"), Buffer.from(data, "base64"));
  }
  // Allowed again: the steps go away.
  const back = await qcPanel.eval("window.pokepets.debugAppshots('fake-permissions', { screenRecording: true })");
  eq(back.permissions?.screenRecording, true, "Screen Recording back");
  await until(async () => !(await qcPanel.eval("Boolean(document.querySelector('#appshots-manual-add'))")), "steps hidden");
});

await check("Appshots: turning them off stops the helper and releases ⌃⌥A", async () => {
  const v = await qcPanel.eval("window.pokepets.setAppshots({ enabled: false })");
  eq([v.enabled, v.watching], [false, false], "off");
  await until(async () => !(await appshotsState()).running, "helper stopped");
  const sc = (await qcPanel.eval("window.pokepets.state()")).shortcuts.find((x) => x.id === "appshot");
  eq(sc.state, "unavailable", "shortcut waits again");
  eq((await qcPanel.eval("window.pokepets.debugAppshots('trigger')")).reason, "off", "no shots while off");
  await qcPanel.eval("window.pokepets.setShortcut('appshot', { enabled: false })");
});

await check("placement: while open, cards above and composer below at every edge and pet size; the saved spot never changes", async () => {
  await openComposer();
  const first = await qcPanel.eval("window.pokepets.debugQuickChat('geometry')");
  const a = first.workArea;
  const overlap = (r, b) => b && r.x < b.x + b.width && b.x < r.x + r.width && r.y < b.y + b.height && b.y < r.y + r.height;
  const sides = new Map();
  for (const size of ["small", "medium", "large"]) {
    for (const fx of [0, 0.5, 1]) {
      for (const fy of [0.02, 0.5, 0.8, 1]) {
        const spot = { x: a.x + a.width * fx, y: a.y + a.height * fy };
        await qcPanel.eval(`window.pokepets.debugQuickChat('place-pet', ${JSON.stringify({ ...spot, size })})`);
        const g = await qcPanel.eval("window.pokepets.debugQuickChat('geometry')");
        const i = g.inset;
        const card = { x: g.composer.x + i, y: g.composer.y + i, width: g.composer.width - 2 * i, height: g.composer.height - 2 * i };
        const where = `${size} pet at (${Math.round(spot.x)},${Math.round(spot.y)}) → ${g.side}`;
        if (card.x < a.x || card.y < a.y || card.x + card.width > a.x + a.width || card.y + card.height > a.y + a.height) throw new Error(`${where}: outside the screen`);
        if (overlap(card, g.cards)) throw new Error(`${where}: covers the cards`);
        if (overlap(card, g.pet)) throw new Error(`${where}: covers the pet`);
        if (g.petWindow.y < a.y) throw new Error(`${where}: cards pushed off the top`);
        if (g.cards && g.cards.y + g.cards.height > g.pet.y + 1) throw new Error(`${where}: cards not above the pet`);
        sides.set(g.side, (sides.get(g.side) ?? 0) + 1);
        // The temporary spot is never saved.
        const saved = g.savedAnchor;
        if (Math.abs(saved.x - Math.min(Math.max(spot.x, a.x + g.pet.width / 2), a.x + a.width - g.pet.width / 2)) > 1) throw new Error(`${where}: saved x changed to ${saved.x}`);
      }
    }
  }
  if ([...sides.keys()].some((s) => s !== "below")) throw new Error(`not always below: ${JSON.stringify([...sides])}`);
  // The pet is at the bottom of the screen now; closing restores it and the full card area.
  const before = await qcPanel.eval("window.pokepets.debugQuickChat('geometry')");
  await escapeComposer();
  await until(async () => {
    const g = await qcPanel.eval("window.pokepets.debugQuickChat('geometry')");
    return g.layoutAnchor.y === g.savedAnchor.y && g.tray === 360;
  }, "normal layout restored");
  const after = await qcPanel.eval("window.pokepets.debugQuickChat('geometry')");
  if (after.layoutAnchor.y === before.layoutAnchor.y && before.savedAnchor.y > before.layoutAnchor.y + 1) throw new Error("pet wasn't moved back");
  await qcPanel.eval("window.pokepets.setSettings({ petSize: 'medium' })");
});

await check("Quick Chat is listed in Settings with ⌥Space, off in development builds", async () => {
  const sc = (await qcPanel.eval("window.pokepets.state()")).shortcuts.find((x) => x.id === "quickChat");
  eq([sc.display, sc.enabled], ["⌥Space", false], "shortcut");
  eq(fs.existsSync(path.join(dataDir, "t3-auth.bin")), true, "sign-in stored in the test profile only");
});

composerPage?.close();
qcPanel.close();
await stopOwned(child);
await fakeT3.close();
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

await check("npm start never checks for or installs updates", async () => {
  const u = await devPanel.eval("window.pokepets.state().then((s) => s.update)");
  eq([u.enabled, u.status, u.reason, u.current], [false, "disabled", "Off in development builds", JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version], "update state");
  eq((await devPanel.eval("window.pokepets.updateCheck()")).status, "disabled", "Check now");
  eq(await devPanel.eval("window.pokepets.updateRestart().then((v) => v.status)"), "disabled", "Restart");
  eq(fs.existsSync(path.join(devData, "updates")), false, "no updates folder");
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
