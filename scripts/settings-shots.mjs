// Screenshots of the panel's Settings tab, for UI reviews (see docs/settings-ui-spec.md).
//
//   node scripts/settings-shots.mjs [--out dir]
//
// Writes, for light and dark: one PNG per scrolled screen at the real 380 × 580 panel size
// (`light-01.png`, …), one full-length PNG of the whole tab (`light-full.png`), the same with
// every disclosure open (`light-full-open.png`, when the tab has any), and an
// `index.md` describing the run. Default output: shots/settings/.
//
// Runs a development build the same way scripts/e2e-shortcuts.mjs does: headless, a temporary
// HOME and data directory and an empty T3 home, so it never touches the installed app or the
// user's agents. Hooks therefore show as not installed and T3 Code as signed out, and the Debug
// section is visible because POKEPETS_DEBUG is set. The panel window is transparent with native
// vibrancy, which a capture can't include, so a flat stand-in background is painted behind it.

import { spawn } from "node:child_process";
import { createOwnership } from "./lib/owned-processes.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON = path.join(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const DEADLINE_MS = 60_000;
const CALL_TIMEOUT_MS = 5_000;
const WIDTH = 380;
const HEIGHT = 580;
const SCALE = 2;
const OVERLAP = 48; // px kept from the previous screen, so rows cut at an edge appear whole once
// Approximations of macOS popover vibrancy over a neutral desktop.
const BACKDROP = { light: "rgb(236 236 238)", dark: "rgb(38 38 41)" };

const outArg = process.argv.indexOf("--out");
const out = path.resolve(outArg > -1 ? process.argv[outArg + 1] : path.join(ROOT, "shots/settings"));

if (!fs.existsSync(ELECTRON)) {
  console.error("✖ Electron isn't downloaded yet. Run: node node_modules/electron/install.js");
  process.exit(1);
}
// Canonical path: the app resolves symlinks (/var → /private/var) before using its folders.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-shots-")));
const dataDir = path.join(tmp, "data");

// Only processes this run spawned are ever signalled; see lib/owned-processes.mjs.
const procs = createOwnership(path.join(ROOT, "node_modules/electron/dist/Electron.app/"));
function cleanup() {
  procs.killAllSync();
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => process.exit(130));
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

function launch() {
  // T3's own variables (a T3 terminal's MCP credentials among them) are dropped.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^T3(CODE)?_/.test(k)));
  Object.assign(env, {
    HOME: tmp,
    T3CODE_HOME: path.join(tmp, ".t3"),
    POKEPETS_DATA_DIR: dataDir,
    POKEPETS_DEBUG: "1",
    POKEPETS_KEEP_PANEL: "1",
    POKEPETS_HEADLESS: "1",
  });
  delete env.ELECTRON_RUN_AS_NODE; // set inside T3 Code's terminals; it would make Electron run as plain Node
  // A temporary HOME has no login Keychain. Keep Chromium's storage off the real Keychain.
  const child = spawn(ELECTRON, [ROOT, "--use-mock-keychain", "--remote-debugging-port=0", `--user-data-dir=${dataDir}`], { env, stdio: "ignore" });
  procs.add(child);
  return child;
}

/** A minimal DevTools connection to the panel page. */
async function connectPanel(port) {
  const target = await until(async () => {
    const list = await withTimeout(fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()), 2000, "target list");
    return list.find((t) => t.type === "page" && t.url.endsWith("/panel.html"));
  }, "panel target");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let id = 0;
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    pending.get(d.id)?.(d);
    pending.delete(d.id);
  };
  await withTimeout(new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = () => rej(new Error("websocket error"))))), 3000, "websocket open");
  const send = async (method, params = {}, ms = CALL_TIMEOUT_MS) => {
    const n = ++id;
    const p = new Promise((resolve) => pending.set(n, resolve));
    ws.send(JSON.stringify({ id: n, method, params }));
    const r = await withTimeout(p, ms, method).finally(() => pending.delete(n));
    if (r.error) throw new Error(`${method}: ${r.error.message}`);
    return r.result;
  };
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result?.value;
  };
  await until(() => evaluate("typeof window.pokepets === 'object' && document.readyState === 'complete'"), "panel ready");
  return { send, eval: evaluate, close: () => ws.close() };
}

async function capture(panel, file, clip) {
  const { data } = await panel.send("Page.captureScreenshot", { format: "png", ...(clip ? { clip: { ...clip, scale: 1 }, captureBeyondViewport: true } : {}) }, 15_000);
  fs.writeFileSync(path.join(out, file), Buffer.from(data, "base64"));
  return file;
}

const child = launch();
const portFile = path.join(dataDir, "DevToolsActivePort");
const port = await until(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), "DevToolsActivePort", 15_000);
const panel = await connectPanel(port);

// A fresh profile opens on the starter picker, which covers every tab.
await panel.eval("window.pokepets.chooseStarter(1)");
await until(() => panel.eval("!document.body.classList.contains('starter-mode')"), "starter chosen");
await panel.eval(`document.querySelector("[data-tab=settings]").click(); true`);
await until(() => panel.eval(`!document.getElementById("tab-settings").classList.contains("hidden") && document.querySelectorAll("#tab-settings .field").length > 0`), "settings tab");

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const files = {};
for (const theme of ["light", "dark"]) {
  await panel.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
  // Set through the CSSOM: the page's CSP blocks injected <style> elements, and Electron ignores
  // Emulation.setDefaultBackgroundColorOverride in a transparent window.
  await panel.eval(`document.documentElement.style.background = ${JSON.stringify(BACKDROP[theme])}; true`);
  await panel.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: SCALE, mobile: false });
  await sleep(300);
  files[theme] = [];

  // Screen by screen, as someone scrolling the panel sees it.
  await panel.eval(`document.querySelector("main").scrollTop = 0; true`);
  for (let i = 1; ; i++) {
    await sleep(150);
    files[theme].push(await capture(panel, `${theme}-${String(i).padStart(2, "0")}.png`));
    const done = await panel.eval(`(() => {
      const m = document.querySelector("main");
      if (m.scrollTop + m.clientHeight >= m.scrollHeight - 1) return true;
      m.scrollTop += m.clientHeight - ${OVERLAP};
      return false;
    })()`);
    if (done || i >= 30) break;
  }

  // The whole tab in one image: grow the viewport until main no longer scrolls. Then again with
  // every disclosure (Advanced and the like) open, if the tab has any.
  for (const [suffix, open] of [["full", false], ["full-open", true]]) {
    const has = await panel.eval(`(() => {
      const all = [...document.querySelectorAll("#tab-settings details")];
      for (const d of all) d.open = ${open};
      return all.length > 0;
    })()`);
    if (open && !has) break;
    await panel.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: SCALE, mobile: false });
    await sleep(200);
    await panel.eval(`document.querySelector("main").scrollTop = 0; true`);
    const extra = await panel.eval(`(() => { const m = document.querySelector("main"); return m.scrollHeight - m.clientHeight; })()`);
    const fullHeight = HEIGHT + Math.max(0, extra);
    await panel.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: fullHeight, deviceScaleFactor: SCALE, mobile: false });
    await sleep(300);
    files[theme].push(await capture(panel, `${theme}-${suffix}.png`, { x: 0, y: 0, width: WIDTH, height: fullHeight }));
  }
  await panel.eval(`(() => { for (const d of document.querySelectorAll("#tab-settings details")) d.open = false; return true; })()`);
}
// States a fresh dev profile can't reach (installed app, hooks, T3 signed in, Appshots on),
// rendered from sample data by overriding the panel's state, light theme only. A state push
// from the app would replace it, so each is captured right after rendering.
const STATES = {
  "installed-partial-hooks": `s.dev = false;
    s.profile = { ...s.profile, dev: false, kind: "installed", manageHooks: true, manageLoginItem: true };
    s.health.hooks = {
      ...s.health.hooks,
      claude: { file: "/Users/you/.claude/settings.json", installed: true },
      codex: { file: "/Users/you/.codex/hooks.json", installed: false },
      antigravity: { file: "/Users/you/.gemini/config/hooks.json", installed: true, disabled: true },
    };`,
  "installed-unreadable-hooks": `s.dev = false;
    s.profile = { ...s.profile, dev: false, kind: "installed", manageHooks: true, manageLoginItem: true };
    s.health.hooks = {
      ...s.health.hooks,
      claude: { file: "/Users/you/.claude/settings.json", installed: false, error: "Unexpected token" },
      codex: { file: "/Users/you/.codex/hooks.json", installed: true },
      antigravity: { file: "/Users/you/.gemini/config/hooks.json", installed: false, conflict: true },
    };`,
  "t3-connected-appshots-denied": `s.t3Connection = { status: "connected", access: "full-access", label: "osiris-macbook-pro-with-a-very-long-environment-name", expiresAt: Date.now() + 30 * 864e5, error: "Couldn't refresh access. It will retry." };
    s.appshots = { supported: true, available: true, enabled: true, commandCommand: true, permissions: { screenRecording: false, inputMonitoring: true }, app: { name: "Agent PokePets", path: "/Applications/Agent PokePets.app" } };`,
  "advanced-max-bounds": `s.settings.encounterEvery = 1e15;
    s.settings.tokensPerXp = 1e12;
    const adv = document.querySelector("#tab-settings details.advanced");
    if (adv) adv.open = true;`,
  // A stored sign-in not read from the Keychain yet (launch never touches it), and one the
  // Keychain refused.
  "t3-locked": `s.t3Connection = { status: "locked", error: null, access: null, expiresAt: null, label: null, origin: null };`,
  "t3-keychain-unavailable": `s.t3Connection = { status: "unavailable", readIssue: "unavailable", error: "macOS didn't let Agent PokePets use its Keychain key, so your T3 Code sign-in stays locked. Try again and choose Allow when macOS asks.", access: null, expiresAt: null, label: null, origin: null };`,
  "t3-keychain-unreadable": `s.t3Connection = { status: "unavailable", readIssue: "unreadable", error: "Your T3 Code sign-in couldn't be decrypted with this Mac's Keychain. Connect again to sign in fresh.", access: null, expiresAt: null, label: null, origin: null };`,
  // In-app updates, as the installed app shows them (with Advanced open for the update toggles).
  ...Object.fromEntries(
    Object.entries({
      "up-to-date": `{ status: "idle", checkedAt: Date.now() - 3 * 36e5 }`,
      downloading: `{ status: "downloading", version: "0.3.0", progress: 0.42 }`,
      ready: `{ status: "ready", version: "0.3.0" }`,
      "ready-waiting": `{ status: "ready", version: "0.3.0", restartPending: true, waitingFor: ["your agents are idle", "Quick Chat closes"] }`,
      "by-hand": `{ status: "error", version: "0.3.0", manual: true, error: "0.3.0 is signed differently from the app you have. Install this update by hand." }`,
      "check-failed": `{ status: "idle", checkError: "Couldn't reach GitHub", manualCheck: true }`,
    }).map(([name, u]) => [
      `update-${name}`,
      `s.dev = false;
    s.profile = { ...s.profile, dev: false, kind: "installed", manageHooks: true, manageLoginItem: true };
    s.health.hooks = { ...s.health.hooks, claude: { installed: true }, codex: { installed: true }, antigravity: { installed: false } };
    s.update = { enabled: true, reason: null, current: "0.2.0", version: null, progress: 0, error: null, manual: false, lastError: null, checkedAt: null, checkError: null, manualCheck: false, restartPending: false, waitingFor: [], test: false, ...${u} };
    const adv = document.querySelector("#tab-settings details.advanced");
    if (adv) adv.open = true;`,
    ]),
  ),
};
await panel.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
await panel.eval(`document.documentElement.style.background = ${JSON.stringify(BACKDROP.light)}; true`);
files.states = [];
for (const [name, mutate] of Object.entries(STATES)) {
  await panel.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: SCALE, mobile: false });
  const extra = await panel.eval(`(() => {
    window.realState ??= structuredClone(state);
    const s = structuredClone(window.realState);
    ${mutate}
    state = s;
    renderSettings();
    const m = document.querySelector("main");
    m.scrollTop = 0;
    return m.scrollHeight - m.clientHeight;
  })()`);
  const fullHeight = HEIGHT + Math.max(0, extra);
  await panel.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: fullHeight, deviceScaleFactor: SCALE, mobile: false });
  await sleep(200);
  files.states.push(await capture(panel, `state-${name}.png`, { x: 0, y: 0, width: WIDTH, height: fullHeight }));
}
await panel.send("Emulation.clearDeviceMetricsOverride");

const sha = await new Promise((resolve) => {
  const git = spawn("git", ["-C", ROOT, "rev-parse", "--short", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] });
  let s = "";
  git.stdout.on("data", (d) => (s += d));
  git.on("close", () => resolve(s.trim() || "unknown"));
});
const dirty = await new Promise((resolve) => {
  const git = spawn("git", ["-C", ROOT, "status", "--porcelain", "--", "src"], { stdio: ["ignore", "pipe", "ignore"] });
  let s = "";
  git.stdout.on("data", (d) => (s += d));
  git.on("close", () => resolve(Boolean(s.trim())));
});
fs.writeFileSync(
  path.join(out, "index.md"),
  [
    `# Settings tab screenshots`,
    ``,
    `Commit ${sha}${dirty ? " plus uncommitted changes in src/" : ""}, ${new Date().toISOString()}.`,
    `Panel size ${WIDTH} × ${HEIGHT} at ${SCALE}x. Numbered files are successive scrolled screens (${OVERLAP}px overlap); *-full.png is the whole tab.`,
    ``,
    `Fresh throwaway profile: hooks not installed, T3 Code signed out, Debug section shown (POKEPETS_DEBUG).`,
    `The background is a flat stand-in for macOS popover vibrancy.`,
    ``,
    ...["light", "dark"].flatMap((t) => [`## ${t}`, ``, ...files[t].map((f) => `- ${f}`), ``]),
    `## Sample states (light, rendered from fake data)`,
    ``,
    ...files.states.map((f) => `- ${f}`),
    ``,
  ].join("\n"),
);

panel.close();
await procs.stop(child);
clearTimeout(deadline);
console.log(`✔ ${files.light.length + files.dark.length + files.states.length} screenshots in ${path.relative(process.cwd(), out) || "."}`);
process.exit(0);
