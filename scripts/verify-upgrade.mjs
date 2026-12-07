#!/usr/bin/env node
// Upgrade rehearsal: checks that a packaged build keeps your Pokémon, XP, usage history, settings
// and hooks when it replaces the installed app. Nothing of yours is changed:
//
//   npm run package && node scripts/sign-release.mjs && node scripts/verify-upgrade.mjs [--app <path>]
//
// 1. Copies the installed app's save files (game, settings, ui, usage, sprite cache) from
//    ~/Library/Application Support/Agent PokePets into a temporary folder, read-only on the
//    originals.
// 2. Starts the packaged app on that copy (POKEPETS_DATA_DIR, headless, preferences redirected
//    with CFFIXED_USER_HOME, no T3 Code access), lets it load, migrate and save, and stops it.
// 3. Compares the copy with the originals: every Pokémon is still there with at least its XP,
//    the equipped one stays equipped, the Pokédex keeps every catch, settings keep every value,
//    and the usage history keeps its start date and every tracked file. XP and tokens may only go
//    up (the new build may credit usage from agents it newly tracks since that start date).
// 4. Rehearses the hook folder on a copy of ~/.agent-pokepets: the token and port stay, the hook
//    script is updated in place, and the commands in your agents' hook settings still point at it.
// 5. Checks that your agents' hook settings, hook folder and preferences didn't change.
//
// It reads but never writes the real data. The temporary folder is deleted at the end.

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { createOwnership } from "./lib/owned-processes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const HOME = os.homedir();
const BUNDLE_ID = "com.osirispatience.agent-pokepets";
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const APP = path.resolve(arg("--app") ?? path.join(ROOT, "dist/Agent PokePets-darwin-arm64/Agent PokePets.app"));
const FROM = path.resolve(arg("--from") ?? path.join(HOME, "Library/Application Support/Agent PokePets"));
const HOOK_DIR = path.join(HOME, ".agent-pokepets");
const SAVE_FILES = ["game.json", "settings.json", "ui.json", "usage.json"];

const sha = (f) => (fs.existsSync(f) ? crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex") : null);
const readJson = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null);
const problems = [];
const notes = [];
const ok = (msg) => console.log(`✔ ${msg}`);
const bad = (msg) => {
  problems.push(msg);
  console.log(`✖ ${msg}`);
};

// Files the installed app's agents and preferences live in; the rehearsal must leave them as they are.
const GUARDED = [
  path.join(HOOK_DIR, "hook.sh"),
  path.join(HOOK_DIR, "token"),
  path.join(HOME, ".claude/settings.json"),
  path.join(HOME, ".codex/hooks.json"),
  path.join(HOME, ".gemini/config/hooks.json"),
  path.join(HOME, `Library/Preferences/${BUNDLE_ID}.plist`),
];

if (!fs.existsSync(APP)) {
  console.error(`✖ No app at ${APP}. Run: npm run package && node scripts/sign-release.mjs`);
  process.exit(1);
}
if (!fs.existsSync(path.join(FROM, "game.json"))) {
  console.error(`✖ No save data in ${FROM}.`);
  process.exit(1);
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-upgrade-")));
const dataDir = path.join(tmp, "data");
const procs = createOwnership(`${APP}/`);
const cleanup = () => {
  procs.killAllSync();
  fs.rmSync(tmp, { recursive: true, force: true });
};
process.on("exit", cleanup);
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => process.exit(130));

const guardedBefore = GUARDED.map(sha);

// ---------- 1. copy the saves ----------
fs.mkdirSync(dataDir, { recursive: true });
const before = {};
for (const f of SAVE_FILES) {
  const src = path.join(FROM, f);
  if (!fs.existsSync(src)) continue;
  const text = fs.readFileSync(src, "utf8");
  before[f] = JSON.parse(text);
  fs.writeFileSync(path.join(dataDir, f), text);
}
if (fs.existsSync(path.join(FROM, "sprites"))) fs.cpSync(path.join(FROM, "sprites"), path.join(dataDir, "sprites"), { recursive: true });
ok(`copied ${Object.keys(before).join(", ")} to a temporary folder`);

// ---------- 2. run the new build on the copy ----------
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^T3(CODE)?_/.test(k) && k !== "ELECTRON_RUN_AS_NODE"));
Object.assign(env, {
  POKEPETS_DATA_DIR: dataDir,
  POKEPETS_HEADLESS: "1",
  T3CODE_HOME: path.join(tmp, ".t3"),
  // The build has the installed app's bundle id; keep its preferences out of the real ones.
  CFFIXED_USER_HOME: path.join(tmp, "home"),
});
fs.mkdirSync(path.join(tmp, "home/Library/Preferences"), { recursive: true });

let state;
try {
  const child = spawn(path.join(APP, "Contents/MacOS/Agent PokePets"), ["--remote-debugging-port=0"], { env, stdio: "ignore" });
  procs.add(child);
  const portFile = path.join(dataDir, "DevToolsActivePort");
  const port = await waitFor(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), 30_000, "app start");
  const target = await waitFor(async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
    return list.find((t) => t.url.endsWith("/panel.html"));
  }, 15_000, "panel");
  const getState = () => evalIn(target.webSocketDebuggerUrl, "new Promise(r => { const go = () => window.pokepets ? window.pokepets.state().then(r) : setTimeout(go, 100); go(); })");
  state = await getState();
  if (state.profile?.kind !== "custom" || state.profile?.dataDir !== dataDir || state.profile?.manageHooks) {
    throw new Error(`the build didn't start isolated on the copy: ${JSON.stringify(state.profile)}`);
  }
  // Let the usage scan and any migration finish and save.
  await new Promise((r) => setTimeout(r, 8000));
  state = await getState();
  await procs.stop(child);
  ok(`started the build on the copy (${state.game.pets.length} Pokémon loaded, ${state.game.dexCaught} in the Pokédex), then stopped it`);
} catch (err) {
  bad(`running the build failed: ${err.message}`);
}

// ---------- 3. compare ----------
const after = Object.fromEntries(SAVE_FILES.map((f) => [f, readJson(path.join(dataDir, f))]));
const g0 = before["game.json"];
const g1 = after["game.json"];
if (g0 && g1) {
  const byUid = new Map(g1.pets.map((p) => [p.uid, p]));
  const lost = g0.pets.filter((p) => !byUid.has(p.uid));
  if (lost.length) bad(`Pokémon missing after the upgrade: ${lost.map((p) => p.uid).join(", ")}`);
  for (const p of g0.pets) {
    const q = byUid.get(p.uid);
    if (!q) continue;
    if (q.xp < p.xp) bad(`${p.uid} lost XP: ${p.xp} → ${q.xp}`);
    if (q.speciesId !== p.speciesId) notes.push(`${p.uid} is now species ${q.speciesId} (was ${p.speciesId})`);
    for (const k of ["nickname", "shiny", "origin", "caughtAt"]) if (!isDeepStrictEqual(q[k], p[k])) bad(`${p.uid} ${k} changed: ${JSON.stringify(p[k])} → ${JSON.stringify(q[k])}`);
  }
  if (g1.equippedUid !== g0.equippedUid) bad(`equipped Pokémon changed: ${g0.equippedUid} → ${g1.equippedUid}`);
  if (g1.lifetimeTokens < g0.lifetimeTokens) bad(`lifetime tokens went down: ${g0.lifetimeTokens} → ${g1.lifetimeTokens}`);
  const dexLost = (g0.dex?.caught ?? []).filter((id) => !(g1.dex?.caught ?? []).includes(id));
  if (dexLost.length) bad(`Pokédex lost: ${dexLost.join(", ")}`);
  const xp0 = g0.pets.reduce((s, p) => s + p.xp, 0);
  const xp1 = g1.pets.filter((p) => g0.pets.some((o) => o.uid === p.uid)).reduce((s, p) => s + p.xp, 0);
  if (!lost.length && g1.equippedUid === g0.equippedUid) {
    ok(`all ${g0.pets.length} Pokémon kept, equipped one unchanged; XP ${round(xp0)} → ${round(xp1)}, lifetime tokens ${g0.lifetimeTokens} → ${g1.lifetimeTokens}`);
  }
  if (xp1 > xp0) notes.push(`XP went up by ${round(xp1 - xp0)}: usage since ${new Date(before["usage.json"]?.installedAt ?? 0).toISOString()} that this build counts (e.g. newly tracked agents)`);
} else bad("game.json missing before or after");

const s0 = before["settings.json"];
const s1 = after["settings.json"];
if (s0) {
  // A throwaway profile never registers a login item, so it always turns launchAtLogin off. The
  // installed profile keeps the value and re-registers the login item at startup.
  const skip = state?.profile?.manageLoginItem === false ? ["launchAtLogin"] : [];
  const changed = Object.keys(s0).filter((k) => !skip.includes(k) && !kept(s0[k], s1?.[k]));
  if (changed.length) bad(`settings changed: ${changed.map((k) => `${k} ${JSON.stringify(s0[k])} → ${JSON.stringify(s1?.[k])}`).join("; ")}`);
  else ok(`all ${Object.keys(s0).length} settings kept${s1 ? `, ${Object.keys(s1).length - Object.keys(s0).length} new defaults added` : ""}`);
  for (const k of skip) if (s0[k] !== undefined) notes.push(`${k} (${JSON.stringify(s0[k])}) isn't checked here: throwaway profiles always turn it off; the installed app keeps it`);
}

const u0 = before["usage.json"];
const u1 = after["usage.json"];
if (u0) {
  if (u1?.installedAt !== u0.installedAt) bad(`usage history start changed: ${u0.installedAt} → ${u1?.installedAt}`);
  const files0 = Object.keys(u0.files ?? {});
  const gone = files0.filter((f) => !(f in (u1?.files ?? {})));
  if (gone.length) bad(`usage history dropped ${gone.length} tracked files (e.g. ${gone[0]})`);
  if (u1?.installedAt === u0.installedAt && !gone.length) ok(`usage history kept: same start date, all ${files0.length} tracked files (${Object.keys(u1.files ?? {}).length} now)`);
}

const r0 = Object.keys(before["ui.json"]?.reviewed ?? {});
const r1 = after["ui.json"]?.reviewed ?? {};
const unreviewed = r0.filter((k) => !(k in r1));
if (unreviewed.length) notes.push(`${unreviewed.length} of ${r0.length} "reviewed" marks in ui.json were pruned`);
else if (r0.length) ok(`all ${r0.length} reviewed marks kept`);

// ---------- 4. hook folder and agent hooks ----------
if (fs.existsSync(HOOK_DIR)) {
  const hooks = require(path.join(ROOT, "src/main/hooks-install.js"));
  const copy = path.join(tmp, "hook-dir");
  fs.mkdirSync(copy, { mode: 0o700 });
  for (const f of ["token", "port", "hook.sh"]) if (fs.existsSync(path.join(HOOK_DIR, f))) fs.copyFileSync(path.join(HOOK_DIR, f), path.join(copy, f));
  const tokenBefore = fs.readFileSync(path.join(copy, "token"), "utf8").trim();
  const portBefore = Number(fs.readFileSync(path.join(copy, "port"), "utf8"));
  const res = hooks.ensureAppDir({ dir: copy, port: hooks.DEFAULT_PORT, writeScript: true });
  const script = fs.readFileSync(path.join(ROOT, "assets/hook.sh"), "utf8");
  if (res.token !== tokenBefore) bad("the hook token would change");
  if (res.port !== portBefore) notes.push(`hook port would be ${res.port} (was ${portBefore})`);
  if (fs.readFileSync(path.join(copy, "hook.sh"), "utf8") !== script) bad("the hook script wasn't updated");
  if (res.token === tokenBefore) ok(`hook folder: token kept, port ${res.port}, hook.sh ${sha(path.join(HOOK_DIR, "hook.sh")) === sha(path.join(copy, "hook.sh")) ? "already current" : "updated in place"}`);

  // The agents' settings call ~/.agent-pokepets/hook.sh <agent>; the new build keeps that path.
  const expected = `'${path.join(HOOK_DIR, "hook.sh").replace(/'/g, `'\\''`)}'`;
  const st = hooks.status();
  for (const [agent, info] of Object.entries(st)) {
    if (!info.installed) continue;
    const text = fs.readFileSync(info.file, "utf8");
    const ours = [...text.matchAll(/"command"\s*:\s*"([^"]*\/\.agent-pokepets\/hook\.sh[^"]*)"/g)].map((m) => JSON.parse(`"${m[1]}"`));
    const stale = ours.filter((c) => !c.startsWith(`${expected} `));
    if (stale.length) bad(`${agent}: ${stale.length} hook commands don't use ${expected}`);
    else ok(`${agent} hooks (${ours.length} commands) still point at ${expected}; not rewritten by updating`);
  }
}

// ---------- 5. nothing real changed ----------
const guardedAfter = GUARDED.map(sha);
const touched = GUARDED.filter((_, i) => guardedAfter[i] !== guardedBefore[i]);
if (touched.length) bad(`real files changed during the rehearsal: ${touched.join(", ")}`);
else ok("your agents' hook settings, hook folder and preferences are unchanged");

for (const n of notes) console.log(`ℹ ${n}`);
console.log(problems.length ? `\n${problems.length} problem(s)` : "\nupgrade keeps your data");
process.exitCode = problems.length ? 1 : 0;

// ---------- helpers ----------
/** Whether every value in `a` is still in `b`; objects may gain keys (new defaults). */
function kept(a, b) {
  const plain = (x) => x && typeof x === "object" && !Array.isArray(x);
  if (plain(a) && plain(b)) return Object.keys(a).every((k) => kept(a[k], b[k]));
  return isDeepStrictEqual(a, b);
}

function round(n) {
  return Math.round(n * 10) / 10;
}

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function evalIn(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => (ws.close(), reject(new Error("DevTools evaluate timed out"))), 10_000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id !== 1) return;
      clearTimeout(t);
      ws.close();
      d.result?.exceptionDetails ? reject(new Error(d.result.exceptionDetails.text)) : resolve(d.result.result.value);
    };
    ws.onerror = () => (clearTimeout(t), reject(new Error("DevTools connection failed")));
  });
}
