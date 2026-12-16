// End-to-end check and screenshots of the first-run setup guide.
//
//   node scripts/onboarding-shots.mjs [--out dir]
//
// Drives a development build headless (temporary HOME, data directory and T3 home, so it never
// touches the installed app, real hooks or the user's agents) through the guide with the
// keyboard, and checks along the way:
//   - a fresh profile opens on Welcome; Enter moves through it and picks a starter,
//   - the agent list reflects this computer (nothing found in the empty HOME) and a dev copy
//     offers no hook install,
//   - Settings → Agents → Setup guide reopens it and Escape returns focus,
//   - relaunching a profile that has a starter shows no guide,
//   - "Skip intro" and choosing a starter directly (what the other e2e scripts do) land on the
//     tabs without the rest of the guide.
//
// Screenshots (light and dark, 380 × 580 at 2x) go to shots/onboarding/ with an index.md. The
// "sample-data" shots override the panel's state with made-up agent statuses, so states a fresh
// profile can't reach are shown too. The panel window is transparent with native vibrancy, which
// a capture can't include, so a flat stand-in background is painted behind it.

import { spawn } from "node:child_process";
import { createOwnership } from "./lib/owned-processes.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON = path.join(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const DEADLINE_MS = 180_000;
const CALL_TIMEOUT_MS = 8_000;
const WIDTH = 380;
const HEIGHT = 580;
const SCALE = 2;
const BACKDROP = { light: "rgb(236 236 238)", dark: "rgb(38 38 41)" };
const THEMES = ["light", "dark"];

const outArg = process.argv.indexOf("--out");
const out = path.resolve(outArg > -1 ? process.argv[outArg + 1] : path.join(ROOT, "shots/onboarding"));

if (!fs.existsSync(ELECTRON)) {
  console.error("✖ Electron isn't downloaded yet. Run: node node_modules/electron/install.js");
  process.exit(1);
}
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-guide-")));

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
let checks = 0;
function check(ok, what) {
  if (!ok) throw new Error(`check failed: ${what}`);
  checks++;
  console.log(`  ✔ ${what}`);
}

function launch(name) {
  const home = path.join(tmp, name);
  const dataDir = path.join(home, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(T3(CODE)?_|CLAUDE_CONFIG_DIR$|CODEX_HOME$|COPILOT_HOME$|XDG_CONFIG_HOME$|XDG_DATA_HOME$|JUNIE_HOME$)/.test(k)));
  Object.assign(env, {
    HOME: home,
    T3CODE_HOME: path.join(home, ".t3"),
    POKEPETS_DATA_DIR: dataDir,
    POKEPETS_DEBUG: "1",
    POKEPETS_KEEP_PANEL: "1",
    POKEPETS_HEADLESS: "1",
  });
  delete env.ELECTRON_RUN_AS_NODE;
  fs.rmSync(path.join(dataDir, "DevToolsActivePort"), { force: true });
  const child = spawn(ELECTRON, [ROOT, "--use-mock-keychain", "--remote-debugging-port=0", `--user-data-dir=${dataDir}`], { env, stdio: "ignore" });
  procs.add(child);
  return { child, dataDir };
}

/** A minimal DevTools connection to one of the app's pages. */
async function connect(port, page) {
  const target = await until(async () => {
    const list = await withTimeout(fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()), 2000, "target list");
    return list.find((t) => t.type === "page" && t.url.endsWith(`/${page}`));
  }, `${page} target`, 15_000);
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
  await until(() => evaluate("typeof window.pokepets === 'object' && document.readyState === 'complete'"), `${page} ready`);
  /** A real key press, as the keyboard sends it. */
  const press = async (key) => {
    const codes = { Enter: [13, "\r"], Escape: [27, ""], Tab: [9, ""] };
    const [vk, text] = codes[key];
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: vk, text: text || undefined });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: vk });
  };
  return { send, eval: evaluate, press, close: () => ws.close() };
}

async function start(name) {
  const run = launch(name);
  const portFile = path.join(run.dataDir, "DevToolsActivePort");
  const port = await until(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), "DevToolsActivePort", 20_000);
  run.panel = await connect(port, "panel.html");
  run.port = port;
  await until(() => run.panel.eval("Boolean(state)"), "first state");
  return run;
}

const files = [];
async function setTheme(page, theme, { width = WIDTH, height = HEIGHT } = {}) {
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
  // Through the CSSOM: the page's CSP blocks injected <style> elements.
  await page.eval(`document.documentElement.style.background = ${JSON.stringify(BACKDROP[theme])}; true`);
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: SCALE, mobile: false });
}
/** Waits for the guide's images (sprites load asynchronously) so a capture isn't blank. */
const imagesSettled = (page) => until(() => page.eval(`[...document.querySelectorAll("#starter img")].every((i) => i.dataset.want === undefined || i.complete)`), "images", 4000).catch(() => {});
async function shoot(page, name, note, { height = HEIGHT, width = WIDTH } = {}) {
  const file = `${name}.png`;
  const { data } = await page.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width, height, scale: 1 }, captureBeyondViewport: true }, 15_000);
  fs.writeFileSync(path.join(out, file), Buffer.from(data, "base64"));
  files.push({ file, note });
}
/** Both themes of the panel as it is now. `prepare` runs again after each theme switch. */
async function shootPanel(panel, name, note, prepare) {
  for (const theme of THEMES) {
    await setTheme(panel, theme);
    if (prepare) await panel.eval(prepare);
    await imagesSettled(panel);
    await sleep(350);
    // Taller than the panel only if the step scrolls, so nothing is cut off in review.
    const extra = await panel.eval(`(() => { const o = document.getElementById("starter"); return o.classList.contains("hidden") ? 0 : o.scrollHeight - o.clientHeight; })()`);
    if (extra > 0) {
      await panel.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT + extra, deviceScaleFactor: SCALE, mobile: false });
      await sleep(250);
    }
    await shoot(panel, `${name}-${theme}`, `${note} (${theme}${extra > 0 ? `, full height: the panel scrolls ${extra}px` : ""})`, { height: HEIGHT + Math.max(0, extra) });
    const wide = await panel.eval(`(() => { const o = document.getElementById("starter"); return o.classList.contains("hidden") ? 0 : o.scrollWidth - o.clientWidth; })()`);
    check(wide <= 0, `${name} (${theme}) fits the panel's width`);
  }
}

const step = (panel) => panel.eval(`document.getElementById("starter").classList.contains("hidden") ? null : document.getElementById("starter").dataset.step`);
const focusedKey = (panel) => panel.eval("document.activeElement?.dataset?.key ?? null");
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

// ---------- 1. a fresh profile, all the way through ----------
console.log("Fresh profile:");
const first = await start("fresh");
const { panel } = first;
await until(async () => (await step(panel)) === "welcome", "welcome step");
check(await panel.eval("document.body.classList.contains('starter-mode')"), "a fresh profile opens on Welcome, over the tabs");
await until(async () => (await focusedKey(panel)) === "guide:next", "focus on Get started");
check(true, "Get started has keyboard focus");
await shootPanel(panel, "01-welcome", "Welcome");

await panel.press("Enter");
await until(async () => (await step(panel)) === "starter", "starter step");
check((await focusedKey(panel))?.startsWith("starter:"), "Enter goes to the starter picker, focus on the first starter");
await shootPanel(panel, "02-starter", "Choose your starter");
check(await panel.eval(`document.querySelector(".guide-body p").textContent.includes(state.settings.tokensPerXp.toLocaleString()) && document.querySelector(".guide-body p").textContent.includes("evolve")`), "starter picker explains the configured XP rate and evolution");
check(await panel.eval(`document.querySelector("#guide-title").textContent === "Choose your starter"`), "starter heading");
check(await panel.eval(`[...document.querySelectorAll(".starter-grid .starter-art")].every(box => box.offsetWidth === 42 && box.offsetHeight === 42)`), "equal starter artwork slots");

const evoText = () => panel.eval(`document.querySelector(".starter-evo").innerText.replace(/\\s+/g, " ")`);
check(/Bulbasaur Your starter → Ivysaur Lv\. 16 → Venusaur Lv\. 32/.test(await evoText()), "the evolution preview starts on the focused first starter");
check(await panel.eval(`(() => { const f = document.querySelector(".starter-foot").getBoundingClientRect(), o = document.getElementById("starter").getBoundingClientRect(); return Math.abs(f.bottom - o.bottom) < 2; })()`), "the evolution preview is pinned to the bottom of the panel");
await panel.eval(`document.querySelector('[data-key="starter:133"]').focus(); true`);
check(/Eevee can evolve 8 ways/.test(await evoText()) && /Ready at Lv\. 22 or 28/.test(await evoText()), "focusing Eevee shows its branches");
await shootPanel(panel, "02b-starter-eevee", "Choose your starter, Eevee focused");
await panel.eval(`document.querySelector('[data-key="starter:1"]').focus(); true`);

// Tab to the second starter and pick it with Enter.
await panel.press("Tab");
const chosen = await focusedKey(panel);
check(chosen?.startsWith("starter:"), "Tab moves between starters");
check(/Charmander Your starter → Charmeleon Lv\. 16 → Charizard Lv\. 36/.test(await evoText()), "Tab updates the evolution preview");
await panel.press("Enter");
await until(async () => (await step(panel)) === "agents", "agents step");
check(await panel.eval("document.body.classList.contains('guide-mode') && !document.body.classList.contains('starter-mode')"), "picking a starter with Enter continues to Connect your agents");
check(await panel.eval(`state.game.pets.length === 1 && state.game.pets[0].speciesId === ${Number(chosen.split(":")[1])}`), "the starter Enter picked is the one saved");

const agentRows = await panel.eval(`[...document.querySelectorAll(".guide-agent")].map((r) => [r.dataset.agent, r.querySelector(".guide-status").textContent])`);
check(JSON.stringify(agentRows.map(([a]) => a)) === JSON.stringify(["t3", "claude", "codex", "antigravity", "copilot", "cursor", "opencode", "kiro", "junie", "devin", "cline", "pi"]), "lists T3 Code, Claude Code, Codex, Antigravity, GitHub Copilot, Cursor, OpenCode, Kiro, Junie, Devin, Cline and Pi");
check(agentRows.every(([, label]) => label === "Not found"), "an empty HOME shows every agent as Not found");
check(await panel.eval(`!document.querySelector('[data-key="guide:install"]')`), "a dev copy offers no hook install");
await shootPanel(panel, "03-agents-fresh", "Connect your agents, fresh throwaway profile: nothing installed, dev copy");

// The same step with made-up statuses an empty HOME can't produce: the installed app, T3 Code
// running, Claude Code hooked up, Codex missing hooks, Antigravity awaiting activity, Kiro tokens.
const SAMPLE_AGENTS = `(() => {
  window.realState ??= structuredClone(state);
  const s = structuredClone(window.realState);
  s.dev = false;
  s.profile = { ...s.profile, dev: false, kind: "prod", manageHooks: true, manageLoginItem: true };
  s.health.t3 = true;
  s.health.agents = { t3: true, claude: true, codex: true, antigravity: true, copilot: true, cursor: true, opencode: true, kiro: true, junie: true, devin: true, cline: true, pi: true };
  s.health.hooks = { claude: { installed: true }, codex: { installed: false }, antigravity: { installed: true }, copilot: { installed: false }, cursor: { installed: true }, opencode: { installed: false }, kiro: { installed: false }, junie: { installed: false }, devin: { installed: false }, cline: { installed: false }, pi: { installed: false } };
  s.health.verifiedHooks = ["claude", "cursor"];
  s.usage.byProvider = { claude: 4200000, kiro: 310000 };
  s.t3Connection = { status: "connected", access: "approval-required" };
  state = s;
  guideKey = null;
  renderGuide();
  return true;
})()`;
const RESTORE = `(() => { if (window.realState) state = window.realState; window.realState = undefined; guideKey = null; render(); return true; })()`;
await shootPanel(panel, "04-agents-sample-data", "Connect your agents with sample data: installed app, T3 Code connected, Codex hook missing (Install offered)", SAMPLE_AGENTS);
const sampleRows = await panel.eval(`[...document.querySelectorAll(".guide-agent")].map((r) => r.dataset.tone + ":" + r.querySelector(".guide-status").textContent)`);
check(sampleRows.join() === "ok:Connected,ok:Verified,warn:Not connected,muted:Hooks installed,muted:Optional,ok:Verified,muted:Optional,ok:Estimated XP,muted:Optional,muted:Optional,muted:Optional,muted:Optional", `sample data statuses read ${sampleRows.join(", ")}`);
check(await panel.eval(`Boolean(document.querySelector('[data-key="guide:install"]')) && document.activeElement?.dataset.key !== "guide:install-antigravity"`), "the installed app gets an explicit Install hooks button");
check(await panel.eval(`[...document.querySelectorAll('[data-key^="guide:install-"]')].map(b => b.dataset.key).join() === "guide:install-copilot,guide:install-opencode,guide:install-kiro,guide:install-junie,guide:install-devin,guide:install-cline,guide:install-pi"`), "offers missing optional hooks even when Kiro already earns XP");
await panel.eval(RESTORE);
await until(async () => (await panel.eval(`!document.querySelector('[data-key="guide:install"]')`)), "real state back");

await until(async () => (await focusedKey(panel)) === "guide:done", "focus on Done");
check(await panel.eval(`document.querySelector(".guide-dots").getAttribute("aria-label") === "Step 3 of 3"`), "Agents is the final step");
await panel.press("Enter");
await until(async () => (await step(panel)) === null, "guide closed");
check(await panel.eval(`!document.body.classList.contains('guide-mode') && !document.getElementById("tab-agents").classList.contains("hidden")`), "Done lands on the Agents tab");

// ---------- reopening it from Settings ----------
await panel.eval(`document.querySelector("[data-tab=settings]").click(); true`);
await until(() => panel.eval(`Boolean(document.querySelector('[data-key="guide:open"]'))`), "Setup guide row");
check(await panel.eval(`(() => {
  const real = state;
  try {
    state = structuredClone(real);
    state.profile.manageHooks = true;
    state.health.hooks.copilot = { installed: false };
    state.health.hooks.cursor = { installed: true };
    state.health.hooks.kiro = { installed: false };
    state.health.hooks.opencode = { installed: true };
    state.health.hooks.junie = { installed: false };
    state.health.hooks.devin = { installed: true };
    state.health.hooks.cline = { installed: false };
    state.health.hooks.pi = { installed: true };
    renderSettings();
    return document.querySelector('[data-key="hook:copilot"]')?.getAttribute("aria-label") === "Install GitHub Copilot hooks"
      && document.querySelector('[data-key="hook:cursor"]')?.getAttribute("aria-label") === "Remove Cursor hooks"
      && document.querySelector('[data-key="hook:kiro"]')?.textContent === "Install"
      && document.querySelector('[data-key="hook:opencode"]')?.textContent === "Remove"
      && document.querySelector('[data-key="hook:junie"]')?.textContent === "Install"
      && document.querySelector('[data-key="hook:devin"]')?.textContent === "Remove"
      && document.querySelector('[data-key="hook:cline"]')?.textContent === "Install"
      && document.querySelector('[data-key="hook:pi"]')?.textContent === "Remove";
  } finally {
    state = real;
    renderSettings();
  }
})()`), "Settings offers independent optional hook controls for sample data");
await shootPanel(panel, "05-settings-entry", "Settings → Agents → Setup guide", `(() => { const b = document.querySelector('[data-key="guide:open"]'); b.scrollIntoView({ block: "center" }); return true; })()`);
await panel.eval(`document.querySelector('[data-key="guide:open"]').focus(); true`);
await panel.press("Enter");
await until(async () => (await step(panel)) === "agents", "guide reopened");
check(await panel.eval(`!document.querySelector(".guide-dots") && document.querySelector('[data-key="guide:skip"]').textContent === "Close"`), "reopened from Settings: Agents only, with Close");
await panel.press("Escape");
await until(async () => (await step(panel)) === null, "closed with Escape");
check((await focusedKey(panel)) === "guide:open", "Escape closes it and focus returns to Setup guide");
panel.close();
await procs.stop(first.child);

// ---------- 2. an existing profile ----------
console.log("Existing profile (relaunch with a starter):");
fs.rmSync(path.join(first.dataDir, "SingletonLock"), { force: true });
{
  const again = await (async () => {
    // Reuse the same HOME and data directory.
    const run = launch("fresh");
    const portFile = path.join(run.dataDir, "DevToolsActivePort");
    const port = await until(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), "DevToolsActivePort", 20_000);
    run.panel = await connect(port, "panel.html");
    await until(() => run.panel.eval("Boolean(state)"), "first state");
    return run;
  })();
  await sleep(600);
  check((await step(again.panel)) === null && (await again.panel.eval(`!document.body.classList.contains('guide-mode') && !document.body.classList.contains('starter-mode')`)), "a profile that has a starter opens straight to the tabs");
  again.panel.close();
  await procs.stop(again.child);
}

// ---------- 3. skipping ----------
console.log("Skip intro, and choosing a starter directly:");
{
  const skip = await start("skip");
  const p = skip.panel;
  await until(async () => (await step(p)) === "welcome", "welcome step");
  await p.eval(`document.querySelector('[data-key="guide:skip"]').click(); true`);
  await until(async () => (await step(p)) === "starter", "starter picker");
  check(await p.eval(`!document.querySelector(".guide-dots") && !document.querySelector('[data-key="guide:back"]')`), "Skip intro shows only the starter picker");
  await shootPanel(p, "06-skip-starter", "After Skip intro: the starter picker on its own");
  await p.eval(`document.querySelector('[data-key^="starter:"]').click(); true`);
  await until(async () => (await step(p)) === null, "tabs after skip");
  check(await p.eval(`!document.body.classList.contains('guide-mode')`), "after Skip intro, picking a starter lands on the tabs");
  p.close();
  await procs.stop(skip.child);

  const direct = await start("direct");
  const d = direct.panel;
  await until(async () => (await step(d)) === "welcome", "welcome step");
  await d.eval("window.pokepets.chooseStarter(1)");
  await until(() => d.eval("!document.body.classList.contains('starter-mode')"), "starter chosen");
  await sleep(300);
  check((await step(d)) === null, "choosing a starter directly (as the other e2e scripts do) skips the guide");
  d.close();
  await procs.stop(direct.child);
}

const sha = await new Promise((resolve) => {
  const git = spawn("git", ["-C", ROOT, "rev-parse", "--short", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] });
  let s = "";
  git.stdout.on("data", (d) => (s += d));
  git.on("close", () => resolve(s.trim() || "unknown"));
});
fs.writeFileSync(
  path.join(out, "index.md"),
  [
    "# Setup guide screenshots",
    "",
    `Commit ${sha} plus uncommitted changes, ${new Date().toISOString()}. ${checks} checks passed.`,
    `Panel ${WIDTH} × ${HEIGHT} at ${SCALE}x, development build, throwaway HOME and data directory (no real hooks, T3 or agents).`,
    "The background is a flat stand-in for macOS popover vibrancy. *sample-data* shots use made-up agent statuses.",
    "",
    ...files.map((f) => `- ${f.file}: ${f.note}`),
    "",
  ].join("\n"),
);
clearTimeout(deadline);
console.log(`✔ ${checks} checks, ${files.length} screenshots in ${path.relative(process.cwd(), out) || "."}`);
process.exit(0);
