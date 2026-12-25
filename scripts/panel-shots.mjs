// Screenshots of the panel outside Settings (trainer header and banners, Agents, Party, footer),
// for UI reviews. Settings and onboarding have their own: scripts/settings-shots.mjs and
// scripts/onboarding-shots.mjs.
//
//   npm run shots:panel [-- --out dir]        (default: shots/panel/)
//
// Writes `<scene>-<theme>.png` at the real 380 × 580 panel size, 2x, for light and dark, plus
// `<scene>-<theme>-full.png` when the scene scrolls, and an `index.md` describing the run.
//
// Runs a development build headless with a temporary HOME and data directory, like
// scripts/settings-shots.mjs. The party is real: the run turns encounters up to one per million
// tokens, feeds tokens through the debug hook and catches what appears. Agent sessions, the
// sign-in error and today's usage are sample data written over the panel's state, captured
// right after rendering. The window's macOS vibrancy can't be captured, so a flat stand-in
// background is painted behind it. Animations are frozen at their first frame.

import { spawn } from "node:child_process";
import { createOwnership } from "./lib/owned-processes.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON = path.join(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const DEADLINE_MS = 120_000;
const CALL_TIMEOUT_MS = 8_000;
const WIDTH = 380;
const HEIGHT = 580;
const SCALE = 2;
const BACKDROP = { light: "rgb(236 236 238)", dark: "rgb(38 38 41)" };

const outArg = process.argv.indexOf("--out");
if (outArg > -1 && !process.argv[outArg + 1]) {
  console.error("✖ --out needs a folder");
  process.exit(1);
}
const out = path.resolve(outArg > -1 ? process.argv[outArg + 1] : path.join(ROOT, "shots/panel"));

// Only ever clear a folder this script made: empty, or holding a previous run's index.md.
const previousRun = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, "index.md"), "utf8").startsWith("# Panel screenshots");
  } catch {
    return false;
  }
};
if (fs.existsSync(out) && fs.readdirSync(out).length && !previousRun(out)) {
  console.error(`✖ ${out} isn't empty and isn't a previous screenshot folder; pick another --out`);
  process.exit(1);
}
if (!fs.existsSync(ELECTRON)) {
  console.error("✖ Electron isn't downloaded yet. Run: node node_modules/electron/install.js");
  process.exit(1);
}
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-panel-shots-")));
const dataDir = path.join(tmp, "data");
const procs = createOwnership(path.join(ROOT, "node_modules/electron/dist/Electron.app/"));
process.on("exit", () => {
  procs.killAllSync();
  fs.rmSync(tmp, { recursive: true, force: true });
});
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

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^T3(CODE)?_/.test(k)));
Object.assign(env, {
  HOME: tmp,
  T3CODE_HOME: path.join(tmp, ".t3"),
  POKEPETS_DATA_DIR: dataDir,
  POKEPETS_DEBUG: "1",
  POKEPETS_KEEP_PANEL: "1",
  POKEPETS_HEADLESS: "1",
});
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(ELECTRON, [ROOT, "--use-mock-keychain", "--remote-debugging-port=0", `--user-data-dir=${dataDir}`], { env, stdio: "ignore" });
procs.add(child);

const portFile = path.join(dataDir, "DevToolsActivePort");
const port = await until(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), "DevToolsActivePort", 15_000);
const target = await until(async () => {
  const list = await withTimeout(fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()), 2000, "target list");
  return list.find((t) => t.type === "page" && t.url.endsWith("/panel.html"));
}, "panel target");
const ws = new WebSocket(target.webSocketDebuggerUrl);
const pending = new Map();
let seq = 0;
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  pending.get(d.id)?.(d);
  pending.delete(d.id);
};
await withTimeout(new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = () => rej(new Error("websocket error"))))), 3000, "websocket open");
async function send(method, params = {}, ms = CALL_TIMEOUT_MS) {
  const n = ++seq;
  const p = new Promise((resolve) => pending.set(n, resolve));
  ws.send(JSON.stringify({ id: n, method, params }));
  const r = await withTimeout(p, ms, method).finally(() => pending.delete(n));
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}
async function evaluate(expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result?.value;
}
await until(() => evaluate("typeof window.pokepets === 'object' && document.readyState === 'complete' && !!state"), "panel ready");
// The headless window never takes focus; without this, focus rings wouldn't draw.
await send("Emulation.setFocusEmulationEnabled", { enabled: true });

async function setTheme(theme) {
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
  await evaluate(`document.documentElement.style.background = ${JSON.stringify(BACKDROP[theme])}; true`);
}
async function viewport(height = HEIGHT) {
  await send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height, deviceScaleFactor: SCALE, mobile: false });
}
// Sprites load asynchronously over IPC; wait until every visible <img> with a source is decoded.
const imagesReady = `(async () => {
  const imgs = [...document.querySelectorAll("img")].filter((i) => i.getAttribute("src") && i.offsetParent);
  await Promise.all(imgs.map((i) => i.decode().catch(() => {})));
  return true;
})()`;

async function capture(file, height) {
  await evaluate(imagesReady);
  // Freeze animations (the Working dot breathes) at their start, so before and after match.
  await evaluate(`document.getAnimations().forEach((a) => { a.pause(); a.currentTime = 0; }); true`);
  await sleep(250);
  const clip = height ? { clip: { x: 0, y: 0, width: WIDTH, height, scale: 1 }, captureBeyondViewport: true } : {};
  const { data } = await send("Page.captureScreenshot", { format: "png", ...clip }, 15_000);
  fs.writeFileSync(path.join(out, file), Buffer.from(data, "base64"));
  return file;
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const files = [];

/** Captures the current screen and, if the panel scrolls, the whole length too. */
async function shoot(name, theme) {
  await viewport();
  await evaluate(`document.querySelector("main").scrollTop = 0; true`);
  files.push(await capture(`${name}-${theme}.png`));
  const extra = await evaluate(`(() => { const m = document.querySelector("main"); return m.scrollHeight - m.clientHeight; })()`);
  if (extra > 1) {
    await viewport(HEIGHT + extra);
    await sleep(200);
    files.push(await capture(`${name}-${theme}-full.png`, HEIGHT + extra));
    await viewport();
  }
}

// ---- a real party ----
await evaluate(`window.pokepets.chooseStarter(state.game.starters[0].id)`);
await until(() => evaluate("!document.body.classList.contains('starter-mode')"), "starter chosen");
await evaluate(`window.pokepets.setSettings({ encounterEvery: 1e6 })`);
for (let i = 0; i < 8; i++) {
  await evaluate(`window.pokepets.debugAddTokens(1e6)`);
  const enc = await until(() => evaluate(`state.game.pendingEncounters[0] ?? null`), "encounter");
  await evaluate(`window.pokepets.chooseEncounter(${JSON.stringify(enc.id)}, ${JSON.stringify(enc.options[0].speciesId)})`);
  await until(() => evaluate(`!state.game.pendingEncounters.some((e) => e.id === ${JSON.stringify(enc.id)})`), "caught");
}
// Some XP on the partner so the bar isn't empty, and one wild Pokémon left waiting.
await evaluate(`window.pokepets.debugAddTokens(1e6)`);
await until(() => evaluate(`state.game.pendingEncounters.length > 0`), "pending encounter");
await sleep(300);

// Sample data laid over the real state. `s` is a copy of the state the app last pushed.
const now = Date.now();
const SESSIONS = [
  { id: "t3:a", source: "t3", agent: "claude", status: "waiting", title: "Migrate billing webhooks to the new queue", project: "payments", detail: "Wants to run: npm run migrate -- --env staging", startedAt: now - 9 * 60e3, updatedAt: now - 60e3 },
  { id: "t3:b", source: "t3", agent: "codex", status: "working", title: "Fix flaky checkout e2e test on Safari and Firefox runners in CI", project: "storefront", detail: "Editing tests/e2e/checkout.spec.ts", startedAt: now - 14 * 60e3, updatedAt: now - 20e3, subagentCount: 1 },
  { id: "t3:c", source: "t3", agent: "claude", status: "working", parentId: "t3:b", subagent: true, title: "Reproduce the Safari failure", project: "storefront", detail: "Running playwright --project=webkit", startedAt: now - 6 * 60e3, updatedAt: now - 10e3 },
  { id: "hook:d", source: "claude", agent: "claude", status: "working", host: "Ghostty", title: "Write release notes for 0.3", project: "agent-pokepets", startedAt: now - 3 * 60e3, updatedAt: now - 5e3 },
  { id: "t3:e", source: "t3", agent: "codex", status: "ready", title: "Add dark mode to the settings page", project: "dashboard", detail: "Done. Added tokens for both themes and updated 14 components.", startedAt: now - 50 * 60e3, updatedAt: now - 12 * 60e3 },
  { id: "hook:f", source: "antigravity", agent: "antigravity", status: "error", host: "Terminal", title: "Upgrade to React 20", project: "dashboard", detail: "Stopped: usage limit reached. Resets at 4 PM.", startedAt: now - 90 * 60e3, updatedAt: now - 40 * 60e3 },
  { id: "hook:g", source: "codex", agent: "codex", status: "idle", host: "iTerm", title: "Explore the search indexer", project: "search", startedAt: now - 120 * 60e3, updatedAt: now - 30 * 60e3 },
  { id: "hook:h", source: "fx", agent: "fx", status: "idle", host: "Terminal", title: "Tidy the changelog", project: "docs", startedAt: now - 100 * 60e3, updatedAt: now - 25 * 60e3 },
  { id: "hook:i", source: "cline", agent: "cline", status: "idle", host: "VS Code", title: "Rename the billing module", project: "payments", startedAt: now - 100 * 60e3, updatedAt: now - 28 * 60e3 },
];
// The real pending encounter offers 1–3 choices depending on the random party's stars; scenes that
// need one fix it here.
const ONE_WILD = `s.game.pendingEncounters = [{ id: "one", options: [{ speciesId: 25, name: "Pikachu", level: 8 }] }]; s.game.rareEncounter = false;`;
const SCENES = {
  "agents-empty": { tab: "agents", mutate: `s.sessions = []; s.summary.counts = { waiting: 0, working: 0, ready: 0, error: 0, idle: 0 }; s.game.pendingEncounters = []; s.usage.today = {};` },
  "agents-busy": {
    tab: "agents",
    mutate: `s.sessions = ${JSON.stringify(SESSIONS)};
      s.summary.counts = { waiting: 1, working: 2, ready: 1, error: 1, idle: 3 };
      s.game.pendingEncounters = [];
      s.usage.today = { claude: 1_840_000, codex: 920_000, antigravity: 110_000 };
      s.health.t3 = true;`,
  },
  "agents-open-error": {
    tab: "agents",
    mutate: `s.sessions = ${JSON.stringify(SESSIONS.slice(0, 2))};
      s.summary.counts = { waiting: 1, working: 1, ready: 0, error: 0, idle: 0 };
      s.sessionOpenError = { id: "t3:a", message: "Couldn't open this thread. T3 Code isn't running." };
      s.game.pendingEncounters = [];`,
  },
  "banner-encounter": { tab: "agents", mutate: `s.sessions = ${JSON.stringify(SESSIONS.slice(1, 4))}; s.summary.counts = { waiting: 0, working: 2, ready: 0, error: 0, idle: 0 }; ${ONE_WILD}` },
  "banner-encounter-rare": { tab: "agents", mutate: `s.sessions = []; s.summary.counts = { waiting: 0, working: 0, ready: 0, error: 0, idle: 0 };
      s.game.pendingEncounters = [{ id: "rare", options: [{ speciesId: 249, name: "Lugia", level: 45, shiny: true }] }, { id: "rare-2", options: [] }]; s.game.rareEncounter = true;` },
  "banner-encounter-notice": { tab: "agents", mutate: `s.sessions = []; s.summary.counts = { waiting: 0, working: 0, ready: 0, error: 0, idle: 0 }; ${ONE_WILD}`,
    after: `encounterNotice = { id: "one", message: "Already collected. Try the updated encounter." }; renderEncounterBanner();` },
  "banner-encounter-pair": { tab: "agents", mutate: `s.sessions = ${JSON.stringify(SESSIONS.slice(1, 4))}; s.summary.counts = { waiting: 0, working: 2, ready: 0, error: 0, idle: 0 };
      s.game.pendingEncounters = [{ id: "pair", options: [{ speciesId: 25, name: "Pikachu", level: 12 }, { speciesId: 447, name: "Riolu", level: 14 }] }];` },
  "banner-encounter-choice": {
    tab: "agents",
    mutate: `s.sessions = ${JSON.stringify(SESSIONS.slice(1, 4))}; s.summary.counts = { waiting: 0, working: 2, ready: 0, error: 0, idle: 0 };
      s.game.pendingEncounters = [{ id: "sample", options: [{ speciesId: 25, name: "Pikachu", level: 12 }, { speciesId: 133, name: "Eevee", level: 9, shiny: true }, { speciesId: 447, name: "Riolu", level: 14 }] }, { id: "sample-2", options: [] }];`,
  },
  // The notice shown when a catch didn't go through.
  "banner-notice": { tab: "agents", mutate: `s.sessions = ${JSON.stringify(SESSIONS.slice(1, 4))}; s.summary.counts = { waiting: 0, working: 2, ready: 0, error: 0, idle: 0 };
      s.game.pendingEncounters = [{ id: "pair", options: [{ speciesId: 25, name: "Pikachu", level: 12 }, { speciesId: 447, name: "Riolu", level: 14 }] }];`,
    after: `encounterNotice = { id: "pair", message: "Already collected. Try the updated encounter." }; renderEncounterBanner();` },
  "banner-evolve": {
    tab: "agents",
    mutate: `s.sessions = ${JSON.stringify(SESSIONS.slice(1, 4))}; s.summary.counts = { waiting: 0, working: 2, ready: 0, error: 0, idle: 0 };
      s.game.pendingEncounters = [];
      const p = s.game.pets.find((p) => p.uid === s.game.equippedUid);
      Object.assign(p, { speciesId: 290, formId: 290, species: "Nincada", name: "Nincada", level: 20, awaitingChoice: true, everstone: false, evolveLater: false, evolvesAt: 20, evolutionProgress: 1, tokensToEvolution: 0,
        nextEvolution: [{ id: 291, name: "Ninjask" }, { id: 292, name: "Shedinja" }] }); p.options = p.nextEvolution;`,
  },
  "banner-evolve-eevee": { tab: "party", mutate: `s.game.pendingEncounters = [];
      const p = s.game.pets.find((p) => p.uid === s.game.equippedUid);
      Object.assign(p, { speciesId: 133, formId: 133, species: "Eevee", name: "Eevee", level: 30, awaitingChoice: true, everstone: false, evolveLater: false, evolvesAt: 22, evolutionProgress: 1, tokensToEvolution: 0,
        nextEvolution: [[134, "Vaporeon"], [135, "Jolteon"], [136, "Flareon"], [196, "Espeon"], [197, "Umbreon"], [470, "Leafeon"], [471, "Glaceon"], [700, "Sylveon"]].map(([id, name]) => ({ id, name })) }); p.options = p.nextEvolution;` },
  party: { tab: "party", mutate: `s.game.pendingEncounters = [];` },
  "party-details": { tab: "party", mutate: `s.game.pendingEncounters = [];`, after: `document.getElementById("party-details").open = true; renderParty();` },
  "party-other-selected": { tab: "party", mutate: `s.game.pendingEncounters = [];`, after: `document.querySelectorAll("#party-grid .mon")[2]?.click();` },
  "party-no-match": { tab: "party", mutate: `s.game.pendingEncounters = [];`, after: `const q = document.getElementById("party-query"); q.value = "zzz"; q.dispatchEvent(new Event("input"));` },
  // Keyboard focus, to check the rings: a session row, then the banner's Catch button.
  "focus-session": { tab: "agents", focus: `document.querySelector('[data-key="session:t3:a"]')`, mutate: `s.sessions = ${JSON.stringify(SESSIONS.slice(0, 2))}; s.summary.counts = { waiting: 1, working: 1, ready: 0, error: 0, idle: 0 }; s.game.pendingEncounters = [];` },
  "focus-banner": { tab: "agents", focus: `document.querySelector('#encounter-banner button')`, mutate: `s.sessions = ${JSON.stringify(SESSIONS.slice(0, 2))}; s.summary.counts = { waiting: 1, working: 1, ready: 0, error: 0, idle: 0 }; ${ONE_WILD}` },
  "focus-tab": { tab: "agents", focus: `document.querySelector('#tabs [data-tab="party"]')`, mutate: `s.sessions = ${JSON.stringify(SESSIONS.slice(4, 6))}; s.summary.counts = { waiting: 0, working: 0, ready: 1, error: 1, idle: 0 }; s.game.pendingEncounters = [];` },
  "focus-clear-all": { tab: "agents", focus: `document.querySelector('[data-key="group:finished"] button')`, mutate: `s.sessions = ${JSON.stringify(SESSIONS.slice(4, 6))}; s.summary.counts = { waiting: 0, working: 0, ready: 1, error: 1, idle: 0 }; s.game.pendingEncounters = [];` },
  "party-no-favorites": { tab: "party", mutate: `s.game.pendingEncounters = []; for (const p of s.game.pets) p.favorite = false;`, after: `document.getElementById("party-favorites").click();` },
};

for (const theme of ["light", "dark"]) {
  await setTheme(theme);
  for (const [name, scene] of Object.entries(SCENES)) {
    await viewport();
    await evaluate(`(() => {
      window.realState ??= structuredClone(state);
      const s = structuredClone(window.realState);
      ${scene.mutate}
      selectedUid = null; favoritesOnly = false;
      document.getElementById("party-query").value = "";
      document.getElementById("party-details").open = false;
      partyGridKey = partyDetailKey = partyPerksKey = null;
      encounterNotice = null;
      state = s;
      setTab(${JSON.stringify(scene.tab)});
      { ${scene.after ?? ""} }
      return true;
    })()`);
    if (scene.focus) await evaluate(`(${scene.focus}).focus({ focusVisible: true }); true`);
    await sleep(200);
    await shoot(name, theme);
    await evaluate(`document.activeElement?.blur(); true`);
  }
}
// The pet's anniversary card etc. are out of scope; the pet window has its own captures.

fs.writeFileSync(
  path.join(out, "index.md"),
  [
    `# Panel screenshots`,
    ``,
    `${new Date().toISOString()}. Panel ${WIDTH} × ${HEIGHT} at ${SCALE}x, light and dark. *-full.png is the whole scrolled length.`,
    `Fresh throwaway profile with a real party caught through debug tokens; sessions, usage and errors are sample data.`,
    `The background is a flat stand-in for macOS popover vibrancy.`,
    ``,
    ...files.map((f) => `- ${f}`),
    ``,
  ].join("\n"),
);
ws.close();
await procs.stop(child);
clearTimeout(deadline);
console.log(`✔ ${files.length} screenshots in ${path.relative(process.cwd(), out) || "."}`);
process.exit(0);
