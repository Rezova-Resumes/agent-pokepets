"use strict";
// Where this copy of the app keeps its state, so development and production never share it.
//
// | Profile                  | Data (saves, settings, usage, auth) | Hook dir / port            | Hooks, login item |
// | ------------------------ | ----------------------------------- | -------------------------- | ----------------- |
// | Installed app            | Application Support/Agent PokePets  | ~/.agent-pokepets, 47621   | Managed           |
// | npm start                | Application Support/Agent PokePets Dev | ~/.agent-pokepets-dev, 47622 | Never touched |
// | Either, POKEPETS_DATA_DIR | that directory                     | <dir>/app-dir, random port | Never touched     |
//
// Only the installed app with its default data directory edits ~/.claude/settings.json,
// ~/.codex/hooks.json or the login item, because the hook script always reports to the
// production app.

const path = require("node:path");

const PROD = { appName: "Agent PokePets", appDirName: ".agent-pokepets", port: 47621 };
const DEV = { appName: "Agent PokePets Dev", appDirName: ".agent-pokepets-dev", port: 47622 };

/**
 * @param {{ packaged: boolean, env?: Record<string,string|undefined>, home: string, appData: string }} input
 *   `appData` is Electron's "appData" path (~/Library/Application Support).
 */
function resolveProfile({ packaged, env = {}, home, appData }) {
  const dev = !packaged;
  const base = dev ? DEV : PROD;
  const prodData = path.join(appData, PROD.appName);
  const custom = env.POKEPETS_DATA_DIR ? path.resolve(env.POKEPETS_DATA_DIR) : null;
  const dataDir = custom ?? path.join(appData, base.appName);
  if (dev && path.resolve(dataDir) === path.resolve(prodData)) {
    throw new Error(`POKEPETS_DATA_DIR points at the installed app's data (${prodData}). Use another directory for development.`);
  }
  const isDefault = !custom;
  return {
    dev,
    appName: base.appName,
    dataDir,
    appDir: isDefault ? path.join(home, base.appDirName) : path.join(dataDir, "app-dir"),
    // A custom data directory gets a random port, so throwaway runs never collide.
    port: isDefault ? base.port : 0,
    // Only the production profile edits files shared with other apps.
    manageHooks: !dev && isDefault,
    manageLoginItem: !dev && isDefault,
    // The hook script that lives in the production hook dir; other profiles don't need one.
    writeHookScript: !dev && isDefault,
    // Sign-in name shown on T3 Code's approval page.
    clientName: base.appName,
  };
}

/** The parts Settings and tests may see. */
function publicProfile(p) {
  return { dev: p.dev, appName: p.appName, dataDir: p.dataDir, appDir: p.appDir, port: p.port, manageHooks: p.manageHooks, manageLoginItem: p.manageLoginItem };
}

module.exports = { resolveProfile, publicProfile, PROD, DEV };
