// Screenshots of the Trainer card, the Pokédex, the footer and the pet's encounter hint, for UI
// reviews.
//
//   node scripts/sheets-shots.mjs [--out dir]
//
// Runs a headless development build in a throwaway HOME and data directory, like
// scripts/settings-shots.mjs, so it never touches the installed app or your agents. A fresh
// profile has no history, so the sheets are rendered from sample data (a week of tokens, a
// streak, catches); live state pushes are paused while they're captured. Writes light and dark
// PNGs and an index.md. Default output: shots/sheets/.

import { spawn } from "node:child_process";
import { createOwnership } from "./lib/owned-processes.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON = path.join(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const DEADLINE_MS = 90_000;
const CALL_TIMEOUT_MS = 8_000;
const WIDTH = 380;
const HEIGHT = 580;
const SCALE = 2;
const BACKDROP = { light: "rgb(236 236 238)", dark: "rgb(38 38 41)" };
const DESKTOP = "linear-gradient(135deg, #5b7fa8, #8a6fa8 55%, #c78a8a)";

const outArg = process.argv.indexOf("--out");
const out = path.resolve(outArg > -1 ? process.argv[outArg + 1] : path.join(ROOT, "shots/sheets"));

if (!fs.existsSync(ELECTRON)) {
  console.error("✖ Electron isn't downloaded yet. Run: node node_modules/electron/install.js");
  process.exit(1);
}
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-sheets-")));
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
Object.assign(env, { HOME: tmp, T3CODE_HOME: path.join(tmp, ".t3"), POKEPETS_DATA_DIR: dataDir, POKEPETS_DEBUG: "1", POKEPETS_KEEP_PANEL: "1", POKEPETS_HEADLESS: "1" });
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(ELECTRON, [ROOT, "--use-mock-keychain", "--remote-debugging-port=0", `--user-data-dir=${dataDir}`], { env, stdio: "ignore" });
procs.add(child);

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
  return { send, eval: evaluate, close: () => ws.close() };
}

async function capture(win, file, clip) {
  const { data } = await win.send("Page.captureScreenshot", { format: "png", ...(clip ? { clip: { ...clip, scale: 1 }, captureBeyondViewport: true } : {}) }, 15_000);
  fs.writeFileSync(path.join(out, file), Buffer.from(data, "base64"));
  return file;
}

const portFile = path.join(dataDir, "DevToolsActivePort");
const port = await until(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), "DevToolsActivePort", 15_000);
const panel = await connect(port, "panel.html");
await panel.eval("window.pokepets.chooseStarter(4)");
await until(() => panel.eval("!document.body.classList.contains('starter-mode')"), "starter chosen");
// Enough tokens for Charmeleon at a mid level, so the header and pet look lived-in.
await panel.eval("window.pokepets.debugAddTokens(1e9).then(() => true)");
await sleep(800);

// Sample history, built in the page so dates are local to this machine.
const SAMPLE = `(() => {
  const s = structuredClone(state);
  const key = (ms) => { const d = new Date(ms); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
  const days = [...Array(14)].map((_, i) => key(Date.now() - (13 - i) * 864e5));
  const mix = [[60, 28, 4, 0], [120, 40, 14, 0], [180, 90, 20, 6], [140, 60, 0, 0], [200, 80, 0, 22], [90, 26, 0, 0], [50, 18, 0, 0]];
  s.usage.byDay = {}; s.usage.byHour = {};
  days.forEach((d, i) => {
    const [c, x, a, k] = mix[i % 7].map((n) => n * 1e6 * (i < 7 ? 0.8 : 1));
    s.usage.byDay[d] = Object.fromEntries([["claude", c], ["codex", x], ["antigravity", a], ["kiro", k]].filter(([, n]) => n));
    const h = new Array(24).fill(0); [10, 11, 14, 15, 16, 21].forEach((hr, j) => (h[hr] = (c + x) * [0.1, 0.12, 0.22, 0.25, 0.18, 0.13][j])); s.usage.byHour[d] = h;
  });
  s.usage.today = s.usage.byDay[days[13]];
  s.usage.byProvider = { claude: 1.6e9, codex: 7.1e8, antigravity: 3.8e8, kiro: 1e8 };
  s.usage.lifetime = 2.79e9;
  s.usage.since = Date.now() - 40 * 864e5;
  const b = s.game.bonus;
  b.streak = 5; b.streakToday = true; b.streakPercent = 5; b.nextStreakPercent = 5; b.runsToday = 7; b.earnedPercent = 8.5;
  b.streakDays = days.slice(7).map((day, i) => ({ day, on: i >= 2 }));
  b.runsByDay = Object.fromEntries(days.map((d, i) => [d, [9, 14, 22, 11, 25, 6, 7][i % 7]]));
  b.replies = Object.fromEntries(days.map((d) => [d, [4, 4 * 95_000]]));
  const at = (n) => Date.now() - n * 864e5;
  s.game.journey = [
    { type: "caught", speciesId: 607, name: "Litwick", at: at(1) },
    { type: "caught", speciesId: 871, name: "Pincurchin", at: at(2) },
    { type: "caught", speciesId: 222, name: "Corsola", at: at(2) },
    { type: "evolved", speciesId: 5, name: "Charmeleon", fromName: "Charmander", at: at(4) },
    { type: "caught", speciesId: 214, name: "Heracross", at: at(5) },
    { type: "starter", speciesId: 4, name: "Charmander", at: at(6) },
  ];
  s.game.caught = [...new Set([...s.game.caught, 1, 4, 5, 7, 25, 108, 114, 133, 214, 222, 320, 607, 871, 919, 932])];
  s.game.dexCaught = s.game.caught.length;
  return s;
})()`;

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const files = [];
// Pause live pushes, then render from the sample.
await panel.eval(`window.realRender = render; render = () => {}; window.sample = ${SAMPLE}; state = window.sample; window.realRender(state); true`);

const shoot = async (name, setup, { full = false } = {}) => {
  for (const theme of ["light", "dark"]) {
    await panel.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    await panel.eval(`document.documentElement.style.background = ${JSON.stringify(BACKDROP[theme])}; true`);
    await panel.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: SCALE, mobile: false });
    await panel.eval(setup);
    await sleep(1500); // sprites download on first use
    let height = HEIGHT;
    if (full) {
      height = Math.max(HEIGHT, await panel.eval(`document.getElementById("sheet").scrollHeight`));
      await panel.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height, deviceScaleFactor: SCALE, mobile: false });
      await sleep(900);
    }
    files.push(await capture(panel, `${theme}-${name}.png`, { x: 0, y: 0, width: WIDTH, height }));
  }
};

await shoot("agents-footer", `Sheets.close(); setTab("agents"); true`);
await shoot("trainer-week", `Sheets.show("trainer"); true`, { full: true });
await shoot("trainer-month", `Sheets.close(); Sheets.show("trainer"); document.querySelector(".sheet-seg button:nth-child(2)").click(); true`, { full: true });
await shoot("trainer-fresh", `Sheets.close(); state = structuredClone(window.realState ??= window.sample); state.game.bonus = { ...state.game.bonus, streak: 0, streakToday: false, runsToday: 0, nextStreakPercent: 1, streakDays: state.game.bonus.streakDays.map((d) => ({ ...d, on: false })), runsByDay: {}, replies: {} }; Sheets.show("trainer"); true`, { full: true });
await panel.eval(`state = window.sample; true`);
await shoot("pokedex-gen1", `Sheets.close(); setTab("party"); Sheets.show("pokedex"); true`);
await shoot("pokedex-selected", `document.querySelector('.dex-tile[data-id="5"]').click(); true`);
await shoot("pokedex-missing-selected", `document.querySelector('.dex-tile[data-id="6"]').click(); true`);
await shoot("party-dex-link", `Sheets.close(); setTab("party"); renderParty(); document.querySelector("main").scrollTop = 9999; true`);
await shoot("settings-sounds", `Sheets.close(); state = structuredClone(window.sample); state.settings.sounds = "needs-you"; setTab("settings"); renderSettings(); document.querySelector("main").scrollTop = 0; true`);

// The pet: grass rustles in the last 1M tokens before an encounter; +XP after a finished run.
const pet = await connect(port, "pet.html");
await pet.send("Emulation.setDeviceMetricsOverride", { width: 340, height: 300, deviceScaleFactor: SCALE, mobile: false });
await pet.eval(`document.documentElement.style.background = ${JSON.stringify(DESKTOP)}; document.body.style.opacity = "1"; document.documentElement.style.opacity = "1"; true`);
await pet.eval(`window.realRender = render; render = () => {}; const s = structuredClone(state); s.game.tokensToEncounter = 800000; s.game.pendingEncounters = []; s.sessions = []; s.summary = { ...s.summary, counts: {} }; window.realRender(s); true`);
await sleep(2500);
const box = await pet.eval(`(() => { const r = document.getElementById("stage").getBoundingClientRect(); return { x: 0, y: Math.max(0, r.top - 40), width: 340, height: Math.min(300, r.height + 60) }; })()`);
files.push(await capture(pet, "pet-encounter-close.png", box));
await pet.eval(`showFloat("+XP · 🔥 5", "xp"); true`);
await sleep(350);
files.push(await capture(pet, "pet-bonus-xp.png", box));

fs.writeFileSync(
  path.join(out, "index.md"),
  [`# Trainer card, Pokédex and pet screenshots`, ``, `${new Date().toISOString()}. Panel ${WIDTH} × ${HEIGHT} at ${SCALE}x (trainer shots are full length). Sample data, not a real profile.`, ``, ...files.map((f) => `- ${f}`), ``].join("\n"),
);
panel.close();
pet.close();
await procs.stop(child);
clearTimeout(deadline);
console.log(`✔ ${files.length} screenshots in ${path.relative(process.cwd(), out) || "."}`);
process.exit(0);
