// Checks, with the real macOS Keychain, that the T3 sign-in encryption keys are separate per
// profile. Not part of npm test because it uses the login Keychain.
//
//   npm run package && node scripts/verify-keychain.mjs
//
// It starts throwaway profiles (temporary data folders, never the default ones), encrypts a marker
// in each and tries to decrypt it in the others. HOME stays real: macOS finds the login Keychain
// through it, and a temporary HOME makes it ask to create a new keychain. Preferences are
// redirected with CFFIXED_USER_HOME instead. It never starts the installed profile, checks that the
// installed app's Keychain item ("Agent PokePets Safe Storage") is left exactly as it was, and
// deletes only the Keychain items it created itself.

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOwnership } from "./lib/owned-processes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEV_BUNDLE = path.join(ROOT, "node_modules/electron/dist/Electron.app/");
const PKG_BUNDLE = path.join(ROOT, "dist/Agent PokePets-darwin-arm64/Agent PokePets.app/");
const ITEMS = { prod: "Agent PokePets Safe Storage", dev: "Agent PokePets Dev Safe Storage", test: "Agent PokePets Test Safe Storage" };

if (!fs.existsSync(PKG_BUNDLE)) {
  console.error("✖ Package the app first: npm run package");
  process.exit(1);
}

/** The item's attributes (no secret), or null. Never prompts: no -w. */
function item(service) {
  try {
    const out = execFileSync("security", ["find-generic-password", "-s", service], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const attr = (k) => /"([^"]+)"<blob>="([^"]*)"/g.exec(out.split("\n").find((l) => l.includes(`"${k}"`)) ?? "")?.[2] ?? null;
    const date = (k) => /"(\w+)"<timedate>=0x[0-9A-F]+\s+"([^"]+)"/.exec(out.split("\n").find((l) => l.includes(`"${k}"`)) ?? "")?.[2] ?? null;
    return { account: attr("acct"), created: date("cdat"), modified: date("mdat") };
  } catch {
    return null;
  }
}

const before = Object.fromEntries(Object.entries(ITEMS).map(([k, s]) => [k, item(s)]));
const HOME = os.homedir();
const GUARDED = [
  ".agent-pokepets/hook.sh",
  ".agent-pokepets/port",
  ".agent-pokepets/token",
  ".claude/settings.json",
  ".codex/hooks.json",
  "Library/Application Support/Agent PokePets/game.json",
  "Library/Application Support/Agent PokePets/usage.json",
  "Library/Preferences/com.osirispatience.agent-pokepets.plist",
].map((f) => path.join(HOME, f));
const listing = (d) => (fs.existsSync(d) ? fs.readdirSync(d).sort().join(",") : null);
const fingerprint = () =>
  JSON.stringify([
    ...GUARDED.map((f) => (fs.existsSync(f) ? execFileSync("shasum", ["-a", "256", f], { encoding: "utf8" }).split(" ")[0] : null)),
    listing(path.join(HOME, "Library/Application Support/Agent PokePets")),
    listing(path.join(HOME, "Library/Application Support/Agent PokePets Dev")),
    fs.existsSync(path.join(HOME, ".agent-pokepets-dev")),
  ]);
const filesBefore = fingerprint();
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pp-keychain-")));
fs.mkdirSync(path.join(tmp, "prefs-home/Library/Preferences"), { recursive: true });
const owners = [];
let failed = 0;

async function launch(name, { bundle, exe, args = [], env }) {
  const procs = createOwnership(bundle);
  owners.push(procs);
  const dataDir = env.POKEPETS_DATA_DIR;
  if (!dataDir?.startsWith(tmp)) throw new Error("profiles must use a throwaway data folder");
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^T3(CODE)?_/.test(k) && k !== "ELECTRON_RUN_AS_NODE"));
  fs.rmSync(path.join(dataDir, "DevToolsActivePort"), { force: true });
  const child = spawn(exe, [...args, "--remote-debugging-port=0"], {
    // CFFIXED_USER_HOME sends macOS preferences (NSUserDefaults) to the temp folder, so the
    // packaged build can't write the installed app's preferences plist.
    env: { ...base, CFFIXED_USER_HOME: path.join(tmp, "prefs-home"), T3CODE_HOME: path.join(tmp, "no-t3"), POKEPETS_DEBUG: "1", ...env },
    stdio: "ignore",
  });
  procs.add(child);
  const portFile = path.join(dataDir, "DevToolsActivePort");
  const port = await waitFor(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), 20_000, `${name} start`);
  const target = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.url.endsWith("/panel.html")), 10_000, `${name} panel`);
  const call = (expr) => evalIn(target.webSocketDebuggerUrl, `new Promise(r => { const go = () => window.pokepets ? Promise.resolve(${expr}).then(r) : setTimeout(go, 100); go(); })`);
  const profile = (await call("window.pokepets.state()")).profile;
  return { name, profile, call, stop: () => procs.stop(child) };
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
  throw new Error(`timed out: ${what}`);
}

function evalIn(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => (ws.close(), reject(new Error("evaluate timed out (a Keychain prompt may be open)"))), 20_000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id !== 1) return;
      clearTimeout(t);
      ws.close();
      d.result?.exceptionDetails ? reject(new Error(d.result.exceptionDetails.exception?.description ?? d.result.exceptionDetails.text)) : resolve(d.result.result.value);
    };
    ws.onerror = () => (clearTimeout(t), reject(new Error("DevTools connection failed")));
  });
}

function check(label, ok, detail = "") {
  console.log(`${ok ? "✔" : "✖"} ${label}${detail ? ` (${detail})` : ""}`);
  if (!ok) failed++;
}

const PROFILES = {
  dev: { bundle: DEV_BUNDLE, exe: path.join(DEV_BUNDLE, "Contents/MacOS/Electron"), args: [ROOT], env: { POKEPETS_DATA_DIR: path.join(tmp, "dev-data") } },
  packagedTest: { bundle: PKG_BUNDLE, exe: path.join(PKG_BUNDLE, "Contents/MacOS/Agent PokePets"), env: { POKEPETS_DATA_DIR: path.join(tmp, "packaged-data") } },
};

try {
  const blobs = {};
  const names = {};
  for (const [name, spec] of Object.entries(PROFILES)) {
    const p = await launch(name, spec);
    names[name] = p.profile.appName;
    const marker = `marker-${name}-${Date.now()}`;
    blobs[name] = { marker, blob: await p.call(`window.pokepets.debugSafeStorage("encrypt", ${JSON.stringify(marker)})`) };
    const own = await p.call(`window.pokepets.debugSafeStorage("decrypt", ${JSON.stringify(blobs[name].blob)})`);
    check(`${name} (${p.profile.appName}, ${p.profile.kind}) decrypts its own data`, own.ok && own.value === marker);
    // Installed-profile probe is refused even with POKEPETS_DEBUG.
    await p.stop();
  }
  check("dev and packaged test use different Keychain names", names.dev === "Agent PokePets Dev" && names.packagedTest === "Agent PokePets Test", JSON.stringify(names));

  // Restart each and try every other profile's data.
  for (const [name, spec] of Object.entries(PROFILES)) {
    const p = await launch(`${name}-again`, { ...spec, env: { ...spec.env } });
    const own = await p.call(`window.pokepets.debugSafeStorage("decrypt", ${JSON.stringify(blobs[name].blob)})`);
    check(`${name} still decrypts its data after a restart (key persisted in the Keychain)`, own.ok && own.value === blobs[name].marker);
    for (const [other, { blob, marker }] of Object.entries(blobs)) {
      if (other === name) continue;
      const r = await p.call(`window.pokepets.debugSafeStorage("decrypt", ${JSON.stringify(blob)})`);
      const sameKey = names[other] === names[name];
      if (sameKey) check(`${name} shares ${other}'s key (same app name); the credential tag keeps them apart`, r.ok && r.value === marker);
      else check(`${name} can't decrypt ${other}'s data`, !r.ok || r.value !== marker);
    }
    await p.stop();
  }

  const after = Object.fromEntries(Object.entries(ITEMS).map(([k, s]) => [k, item(s)]));
  check("the installed app's files, the dev data folder and the agents' hook files are unchanged", fingerprint() === filesBefore);
  check("the installed app's Keychain item is untouched", JSON.stringify(after.prod) === JSON.stringify(before.prod), JSON.stringify(after.prod));
  check("a Dev Keychain item exists", Boolean(after.dev), JSON.stringify(after.dev));
  check("a Test Keychain item exists", Boolean(after.test), JSON.stringify(after.test));

  // Remove only what this run created.
  for (const k of ["dev", "test"]) {
    if (!before[k] && after[k]) {
      execFileSync("security", ["delete-generic-password", "-s", ITEMS[k], "-a", after[k].account], { stdio: "ignore" });
      check(`removed the ${ITEMS[k]} item this run created`, item(ITEMS[k]) === null);
    }
  }
} catch (err) {
  console.error(`✖ ${err.message}`);
  failed++;
} finally {
  for (const o of owners) o.killAllSync();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
