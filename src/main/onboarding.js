"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { junieHome, devinPaths, windsurfHome, clinePaths, piPaths } = require("./agent-paths");

/**
 * Which agents have their folder on this computer. Only checks that the folder exists; nothing
 * inside is read.
 */
function agentFolders({ home, env = {}, exists = fs.existsSync }) {
  const has = (...dirs) => dirs.some((d) => {
    try {
      return exists(d);
    } catch {
      return false;
    }
  });
  return {
    t3: has(env.T3CODE_HOME?.trim() || path.join(home, ".t3")),
    claude: has(env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude")),
    codex: has(env.CODEX_HOME?.trim() || path.join(home, ".codex")),
    antigravity: has(path.join(home, ".gemini", "antigravity"), path.join(home, ".gemini", "antigravity-cli")),
    copilot: has(env.COPILOT_HOME?.trim() || path.join(home, ".copilot")),
    cursor: has(path.join(home, ".cursor")),
    opencode: has(path.join(env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config"), "opencode"),
      path.join(env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share"), "opencode")),
    kiro: has(path.join(home, ".kiro")),
    junie: has(junieHome(home, env)),
    devin: has(devinPaths(home, env).config, ...devinPaths(home, env).sessionRoots, windsurfHome(home, env)),
    cline: has(clinePaths(home, env).root),
    pi: has(piPaths(home, env).agentDir),
  };
}

/** agentFolders, looked up at most every `ttlMs` (the view is built several times a second). */
function cachedAgentFolders(opts, { ttlMs = 10_000, now = Date.now } = {}) {
  let value = null;
  let at = 0;
  return () => {
    if (!value || now() - at >= ttlMs) {
      value = agentFolders(opts);
      at = now();
    }
    return value;
  };
}

module.exports = { agentFolders, cachedAgentFolders };
