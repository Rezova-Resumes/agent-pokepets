"use strict";
// Where this copy of the app keeps its state, so development and production never share it.
//
// | Profile                    | Name (Keychain)         | Data                                     | Hook dir / port              | Hooks, login item |
// | -------------------------- | ----------------------- | ---------------------------------------- | ---------------------------- | ----------------- |
// | Installed app              | Agent PokePets          | Application Support/Agent PokePets       | ~/.agent-pokepets, 47621     | Managed           |
// | npm start                  | Agent PokePets Dev      | Application Support/Agent PokePets Dev   | ~/.agent-pokepets-dev, 47622 | Never touched     |
// | POKEPETS_DATA_DIR (either) | Agent PokePets Dev/Test | that directory                           | <dir>/app-dir, random port   | Never touched     |
//
// Only the installed app with its default data directory edits ~/.claude/settings.json,
// ~/.codex/hooks.json or the login item, because the hook script always reports to the
// production app. Every profile has its own credential service name; credentials stored later
// (T3 sign-in) must use it, so no other profile can read the installed app's.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PROD = { appName: "Agent PokePets", appDirName: ".agent-pokepets", port: 47621 };
const DEV = { appName: "Agent PokePets Dev", appDirName: ".agent-pokepets-dev", port: 47622 };
const TEST_NAME = "Agent PokePets Test"; // packaged build with a custom data dir
const CREDENTIAL_PREFIX = "com.osirispatience.agent-pokepets";

/**
 * The canonical path: symbolic links resolved for the part that exists, the rest appended.
 * Works for directories that haven't been created yet.
 */
function realPath(p, realpath = fs.realpathSync.native) {
  let head = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      return path.join(realpath(head), ...tail);
    } catch {
      const parent = path.dirname(head);
      if (parent === head) return path.join(head, ...tail);
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
}

/** True if `a` and `b` are the same directory or one contains the other. */
function overlaps(a, b) {
  const rel = path.relative(a, b);
  const relBack = path.relative(b, a);
  const inside = (r) => r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
  return inside(rel) || inside(relBack);
}

/**
 * @param {{ packaged: boolean, env?: Record<string,string|undefined>, home: string, appData: string, realpath?: Function }} input
 *   `appData` is ~/Library/Application Support. `realpath` is injectable for tests.
 */
function resolveProfile({ packaged, env = {}, home, appData, realpath }) {
  const real = (p) => realPath(p, realpath);
  const dev = !packaged;
  const custom = env.POKEPETS_DATA_DIR ? real(env.POKEPETS_DATA_DIR) : null;
  const isDefault = !custom;
  const kind = isDefault ? (dev ? "dev" : "prod") : "custom";
  const base = dev ? DEV : PROD;

  const prodData = real(path.join(appData, PROD.appName));
  const prodAppDir = real(path.join(home, PROD.appDirName));
  const dataDir = custom ?? real(path.join(appData, base.appName));
  const appDir = isDefault ? real(path.join(home, base.appDirName)) : path.join(dataDir, "app-dir");

  if (kind !== "prod") {
    // Compare canonical paths, so a symlink or "..", or a parent or child folder, can't reach
    // the installed app's data or hook dir.
    for (const [label, target] of [
      ["data", prodData],
      ["hook folder", prodAppDir],
    ]) {
      for (const own of [dataDir, appDir]) {
        if (overlaps(own, target)) throw new Error(`This profile's folder ${own} overlaps the installed app's ${label} (${target}). Use a separate directory.`);
      }
    }
  }

  const appName = kind === "custom" ? (dev ? DEV.appName : TEST_NAME) : base.appName;
  // Throwaway data dirs get their own credential namespace each, derived from the folder.
  const credentialService =
    kind === "custom" ? `${CREDENTIAL_PREFIX}.test.${crypto.createHash("sha256").update(dataDir).digest("hex").slice(0, 16)}` : `${CREDENTIAL_PREFIX}.${kind}`;
  return {
    kind,
    dev,
    appName,
    dataDir,
    appDir,
    // A custom data directory gets a random port, so throwaway runs never collide.
    port: isDefault ? base.port : 0,
    manageHooks: kind === "prod",
    manageLoginItem: kind === "prod",
    writeHookScript: kind === "prod",
    credentialService,
    // Sign-in name shown on T3 Code's approval page.
    clientName: appName,
  };
}

/** The parts Settings and tests may see. */
function publicProfile(p) {
  return { kind: p.kind, dev: p.dev, appName: p.appName, dataDir: p.dataDir, appDir: p.appDir, port: p.port, manageHooks: p.manageHooks, manageLoginItem: p.manageLoginItem, credentialService: p.credentialService };
}

module.exports = { resolveProfile, publicProfile, realPath, overlaps, PROD, DEV, TEST_NAME };
