"use strict";

const path = require("node:path");

function junieHome(home, env) {
  return env.JUNIE_HOME?.trim() || path.join(home, ".junie");
}

function devinPaths(home, env, platform = process.platform) {
  if (platform === "win32") {
    const config = path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "devin");
    return { config, sessionRoots: [...new Set([
      path.join(config, "cli", "sessions"),
      path.join(home, ".local", "share", "devin", "cli", "sessions"),
    ])] };
  }
  return {
    config: path.join(env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config"), "devin"),
    sessionRoots: [path.join(env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share"), "devin", "cli", "sessions")],
  };
}

// Devin Desktop is the renamed Windsurf app and still keeps its data in ~/.codeium/windsurf.
function windsurfHome(home, env) {
  return env.WINDSURF_CODEIUM_DIR?.trim() || path.join(home, ".codeium", "windsurf");
}

// Cline's CLI and its VS Code extension (4.x) share ~/.cline. Both read global hooks from
// ~/.cline/hooks and keep sessions in ~/.cline/data/sessions.
function clinePaths(home, env) {
  const root = env.CLINE_DIR?.trim() || path.join(home, ".cline");
  const data = env.CLINE_DATA_DIR?.trim() || path.join(root, "data");
  return { root, hooksDir: path.join(root, "hooks"), sessionDir: env.CLINE_SESSION_DATA_DIR?.trim() || path.join(data, "sessions") };
}

function piPaths(home, env) {
  const agentDir = env.PI_CODING_AGENT_DIR?.trim() || path.join(home, ".pi", "agent");
  return { agentDir, sessionDir: env.PI_CODING_AGENT_SESSION_DIR?.trim() || path.join(agentDir, "sessions") };
}

module.exports = { junieHome, devinPaths, windsurfHome, clinePaths, piPaths };
