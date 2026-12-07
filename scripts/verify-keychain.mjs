// Checks, with the real macOS Keychain, that the T3 sign-in encryption keys are separate per
// profile. Not part of npm test because it uses the login Keychain, and it only runs when asked
// for explicitly:
//
//   npm run verify:keychain        (packages the app, then runs this with --real-keychain)
//   node scripts/verify-keychain.mjs --real-keychain
//
// Importing this module does nothing: no Keychain lookups, no temp folders, no processes, no exit.
// Without --real-keychain it prints how to run it and exits with an error.
//
// It starts throwaway profiles (temporary data folders, never the default ones), encrypts a marker
// in each and tries to decrypt it in the others. HOME stays real: macOS finds the login Keychain
// through it, and a temporary HOME makes it ask to create a new keychain. Preferences are
// redirected with CFFIXED_USER_HOME instead. It never starts the installed profile, checks that the
// installed app's Keychain item ("Agent PokePets Safe Storage") is left exactly as it was, and
// encrypts nothing until the app confirms it's the expected throwaway profile. It deletes only
// the Dev and Test items it can prove it created. That cleanup also runs when a check or a launch
// fails partway, but it's skipped if the app processes couldn't be confirmed stopped. Items it
// can't prove are its own, or couldn't delete, are left in place and listed. See
// scripts/lib/keychain-check.mjs for the rules. Keychain calls are never retried.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evalIn, evalWhenReady } from "./lib/devtools.mjs";
import { ITEMS, itemInfo, snapshot, stopOwned, validateProfile, withKeychainCleanup } from "./lib/keychain-check.mjs";
import { createOwnership } from "./lib/owned-processes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEV_BUNDLE = path.join(ROOT, "node_modules/electron/dist/Electron.app/");
const PKG_BUNDLE = path.join(ROOT, "dist/Agent PokePets-darwin-arm64/Agent PokePets.app/");
const LOGIN_KEYCHAIN = path.join(os.homedir(), "Library/Keychains/login.keychain-db");
export const REAL_FLAG = "--real-keychain";
export const USAGE = `This check creates and deletes items in your login Keychain, so it only runs when asked for explicitly:

  npm run verify:keychain
  node scripts/verify-keychain.mjs ${REAL_FLAG}      (after npm run package)`;

/** Resolves with fn()'s first truthy value. On timeout, the message includes the last error. */
export async function waitFor(fn, ms, what, { intervalMs = 200 } = {}) {
  const end = Date.now() + ms;
  let lastError = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
      lastError = null;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timed out: ${what}${lastError ? ` (last error: ${lastError?.message ?? lastError})` : ""}`);
}

/** Hashes of the installed app's files, the dev data folder and the agents' hook files. */
function fingerprint() {
  const HOME = os.homedir();
  const guarded = [
    ".agent-pokepets/hook.sh",
    ".agent-pokepets/port",
    ".agent-pokepets/token",
    ".claude/settings.json",
    ".codex/hooks.json",
    "Library/Application Support/Agent PokePets/game.json",
    "Library/Application Support/Agent PokePets/usage.json",
    "Library/Preferences/com.osirispatience.agent-pokepets.plist",
  ].map((f) => path.join(HOME, f));
  const hash = (f) => (fs.existsSync(f) ? crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex") : null);
  const listing = (d) => (fs.existsSync(d) ? fs.readdirSync(d).sort().join(",") : null);
  return JSON.stringify([
    ...guarded.map(hash),
    listing(path.join(HOME, "Library/Application Support/Agent PokePets")),
    listing(path.join(HOME, "Library/Application Support/Agent PokePets Dev")),
    fs.existsSync(path.join(HOME, ".agent-pokepets-dev")),
  ]);
}

/** The real check. Only reached through main() with the flag. Resolves with the exit code. */
async function runRealCheck({ log = console.log, error = console.error } = {}) {
  if (!fs.existsSync(PKG_BUNDLE)) {
    error("✖ Package the app first: npm run package");
    return 1;
  }
  const filesBefore = fingerprint();
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pp-keychain-")));
  fs.mkdirSync(path.join(tmp, "prefs-home/Library/Preferences"), { recursive: true });
  const owners = [];
  let failed = 0;
  const check = (label, ok, detail = "") => {
    log(`${ok ? "✔" : "✖"} ${label}${detail ? ` (${detail})` : ""}`);
    if (!ok) failed++;
  };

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
      env: { ...base, CFFIXED_USER_HOME: path.join(tmp, "prefs-home"), T3CODE_HOME: path.join(tmp, "no-t3"), POKEPETS_DEBUG: "1", POKEPETS_HEADLESS: "1", ...env },
      stdio: "ignore",
    });
    procs.add(child);
    const portFile = path.join(dataDir, "DevToolsActivePort");
    const port = await waitFor(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, "utf8").split("\n")[0]), 20_000, `${name} start`);
    const target = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.url.endsWith("/panel.html")), 10_000, `${name} panel`);
    const wrap = (expr) => `new Promise(r => { const go = () => window.pokepets ? Promise.resolve(${expr}).then(r) : setTimeout(go, 100); go(); })`;
    const opts = { timeoutMs: 20_000, timeoutMessage: "evaluate timed out (a Keychain prompt may be open)" };
    // Reading state touches no Keychain item, so it may be retried while the page loads. The
    // Keychain calls below are made exactly once.
    const state = await evalWhenReady(target.webSocketDebuggerUrl, wrap("window.pokepets.state()"), opts);
    const call = (expr) => evalIn(target.webSocketDebuggerUrl, wrap(expr), opts);
    return { name, profile: state.profile, call, stop: () => procs.stop(child) };
  }

  const PROFILES = {
    dev: { bundle: DEV_BUNDLE, exe: path.join(DEV_BUNDLE, "Contents/MacOS/Electron"), args: [ROOT], env: { POKEPETS_DATA_DIR: path.join(tmp, "dev-data") }, expect: { appName: "Agent PokePets Dev", dev: true, item: "dev" } },
    packagedTest: { bundle: PKG_BUNDLE, exe: path.join(PKG_BUNDLE, "Contents/MacOS/Agent PokePets"), env: { POKEPETS_DATA_DIR: path.join(tmp, "packaged-data") }, expect: { appName: "Agent PokePets Test", dev: false, item: "test" } },
  };
  const validate = (p, spec) => validateProfile(p.profile, { appName: spec.expect.appName, dev: spec.expect.dev, dataDir: spec.env.POKEPETS_DATA_DIR, root: tmp });

  async function experiment({ before, ledger }) {
    const blobs = {};
    const names = {};
    for (const [name, spec] of Object.entries(PROFILES)) {
      // The ownership window spans this profile's first launch and first encrypt: Electron may
      // create its item during either.
      const service = ITEMS[spec.expect.item];
      const pre = itemInfo(service);
      const startedAt = Date.now();
      const p = await launch(name, spec);
      validate(p, spec); // throws before any encrypt if this isn't the expected throwaway profile
      names[name] = p.profile.appName;
      const marker = `marker-${name}-${Date.now()}`;
      blobs[name] = { marker, blob: await p.call(`window.pokepets.debugSafeStorage("encrypt", ${JSON.stringify(marker)})`) };
      const finishedAt = Date.now();
      const seen = ledger.observe(spec.expect.item, { runBefore: before[spec.expect.item], pre, post: itemInfo(service), startedAt, finishedAt });
      log(seen.claim ? `✔ this run created the ${service} item` : `ℹ ${seen.reason}; it won't be deleted`);
      const own = await p.call(`window.pokepets.debugSafeStorage("decrypt", ${JSON.stringify(blobs[name].blob)})`);
      check(`${name} (${p.profile.appName}, ${p.profile.kind}) decrypts its own data`, own.ok && own.value === marker);
      // Installed-profile probe is refused even with POKEPETS_DEBUG.
      await p.stop();
    }
    check("dev and packaged test use different Keychain names", names.dev === "Agent PokePets Dev" && names.packagedTest === "Agent PokePets Test", JSON.stringify(names));

    // Restart each and try every other profile's data.
    for (const [name, spec] of Object.entries(PROFILES)) {
      const p = await launch(`${name}-again`, { ...spec, env: { ...spec.env } });
      validate(p, spec);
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

    const after = snapshot();
    check("the installed app's Keychain item is untouched", JSON.stringify(after.prod) === JSON.stringify(before.prod), JSON.stringify(after.prod));
    check("a Dev Keychain item exists", Boolean(after.dev), JSON.stringify(after.dev));
    check("a Test Keychain item exists", Boolean(after.test), JSON.stringify(after.test));
  }

  let outcome;
  try {
    outcome = await withKeychainCleanup({
      experiment,
      teardown: () => stopOwned(owners),
      keychain: LOGIN_KEYCHAIN,
      log,
    });
  } catch (err) {
    // The first Keychain snapshot failed, so nothing was launched or created.
    error(`✖ ${err.message}`);
    failed++;
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch (err) {
      error(`✖ couldn't remove ${tmp}: ${err.message}`);
      failed++;
    }
  }
  if (outcome) {
    const prodAfter = outcome.cleanup.after?.prod;
    if (outcome.cleanup.after) check("the installed app's Keychain item is still untouched after cleanup", JSON.stringify(prodAfter) === JSON.stringify(outcome.before.prod));
    for (const err of outcome.errors) {
      error(`✖ ${err?.message ?? err}`);
      failed++;
    }
    for (const it of outcome.cleanup.remaining) {
      error(`✖ left in place: "${it.service}" (account "${it.account}", created ${it.created}, in ${it.keychain}): ${it.reason}`);
      failed++;
    }
    if (outcome.cleanup.remaining.length) error("  Check these by hand before removing anything; they may not be from this run.");
  }
  check("the installed app's files, the dev data folder and the agents' hook files are unchanged", fingerprint() === filesBefore);
  log(failed ? `\n${failed} failed` : "\nall passed");
  return failed ? 1 : 0;
}

/** Resolves with the exit code. Runs the real check only with --real-keychain. */
export async function main(argv = process.argv.slice(2), { log = console.log, error = console.error, realCheck = runRealCheck } = {}) {
  const unknown = argv.filter((a) => a !== REAL_FLAG);
  if (unknown.length || !argv.includes(REAL_FLAG)) {
    if (unknown.length) error(`✖ Unknown argument: ${unknown.join(" ")}`);
    error(USAGE);
    return 2;
  }
  return realCheck({ log, error });
}

const invokedDirectly = (() => {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false; // argv[1] isn't a file (e.g. node -e), so this module was imported
  }
})();
if (invokedDirectly) process.exit(await main());
