"use strict";
// Installs Agent PokePets hooks into Claude Code (~/.claude/settings.json) and Codex
// (~/.codex/hooks.json), and optionally removes AgentPet's hooks. Other hooks are untouched.
// Every write is preceded by a timestamped backup next to the original file.
//
// CLI: node src/main/hooks-install.js install [--remove-agentpet] | uninstall | status

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { renameWithRetry } = require("./store");

const HOME = os.homedir();
const APP_DIR = path.join(HOME, ".agent-pokepets");
const IS_WIN = process.platform === "win32";
const hookFileName = (platform = process.platform) => (platform === "win32" ? "hook.ps1" : "hook.sh");
const HOOK_PATH = path.join(APP_DIR, hookFileName());
const MARKER_RE = /[\\/]\.agent-pokepets[\\/]hook\.(?:sh|ps1)\b/i;
const AGENTPET_MARKER = "/AgentPet.app/";
const DEFAULT_PORT = 47621;

const TARGETS = {
  claude: {
    file: path.join(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(HOME, ".claude"), "settings.json"),
    events: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "Notification", "Stop", "StopFailure", "SessionEnd"],
  },
  codex: {
    file: path.join(process.env.CODEX_HOME?.trim() || path.join(HOME, ".codex"), "hooks.json"),
    events: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "Stop"],
  },
};

const isOurHook = (cmd) => MARKER_RE.test(String(cmd ?? ""));
const quotePosix = (p) => `'${p.replace(/'/g, `'\\''`)}'`;
const quoteWin = (p) => `"${p.replace(/"/g, '""')}"`;
function windowsPowerShellPath(systemRoot = process.env.SystemRoot || "C:\\Windows") {
  return path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}
function commandFor(agent, { platform = process.platform, hookPath, powershellPath } = {}) {
  const target = hookPath ?? path.join(APP_DIR, hookFileName(platform));
  if (platform === "win32") {
    const ps = powershellPath ?? windowsPowerShellPath();
    const psCmd = /\s/.test(ps) ? quoteWin(ps) : ps.replace(/\\/g, "/");
    return `${psCmd} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${quoteWin(target)} ${agent}`;
  }
  return `${quotePosix(target)} ${agent}`;
}

function writePort(port, { appDir = APP_DIR } = {}) {
  fs.mkdirSync(appDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(appDir, "port"), String(port));
}

/** Creates ~/.agent-pokepets with the hook script, port and a random token. */
function ensureAppDir({ port = DEFAULT_PORT, source, platform = process.platform, appDir = APP_DIR } = {}) {
  const scriptName = hookFileName(platform);
  const srcPath = source ?? path.join(__dirname, "..", "..", "assets", scriptName);
  const dstPath = path.join(appDir, scriptName);
  fs.mkdirSync(appDir, { recursive: true, mode: 0o700 });
  const tokenFile = path.join(appDir, "token");
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, crypto.randomBytes(24).toString("hex"), { mode: 0o600 });
  const portFile = path.join(appDir, "port");
  if (!fs.existsSync(portFile)) fs.writeFileSync(portFile, String(port));
  const script = fs.readFileSync(srcPath, "utf8");
  if (!fs.existsSync(dstPath) || fs.readFileSync(dstPath, "utf8") !== script) {
    fs.writeFileSync(dstPath, script, platform === "win32" ? undefined : { mode: 0o755 });
  }
  return { token: fs.readFileSync(tokenFile, "utf8").trim(), port, hookPath: dstPath };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw new Error(`Can't parse ${file}: ${err.message}`);
  }
}

function writeJsonWithBackup(file, data) {
  if (fs.existsSync(file)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    fs.copyFileSync(file, `${file}.pokepets-backup-${stamp}`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.pokepets.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameWithRetry(tmp, file);
}

/** Removes handlers whose command matches `predicate`; drops groups left empty. Pure. */
function stripHandlers(hooks, predicate) {
  const out = {};
  for (const [event, groups] of Object.entries(hooks ?? {})) {
    if (!Array.isArray(groups)) {
      out[event] = groups;
      continue;
    }
    const kept = groups
      .map((g) => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h) => !predicate(String(h?.command ?? ""))) } : g))
      .filter((g) => !Array.isArray(g?.hooks) || g.hooks.length > 0);
    if (kept.length > 0) out[event] = kept;
  }
  return out;
}

/** Returns a new config with our hooks present exactly once per event. Pure. */
function withOurHooks(config, agent, { removeAgentPet = false, platform = process.platform, hookPath } = {}) {
  let hooks = stripHandlers(config.hooks, (c) => isOurHook(c) || (removeAgentPet && c.includes(AGENTPET_MARKER)));
  hooks = { ...hooks };
  const cmd = commandFor(agent, { platform, hookPath });
  for (const event of TARGETS[agent].events) {
    hooks[event] = [...(hooks[event] ?? []), { hooks: [{ type: "command", command: cmd, async: true, timeout: 5 }] }];
  }
  return { ...config, hooks };
}

function withoutOurHooks(config) {
  const hooks = stripHandlers(config.hooks, isOurHook);
  const next = { ...config, hooks };
  if (Object.keys(hooks).length === 0) delete next.hooks;
  return next;
}

function status() {
  const result = {};
  for (const [agent, t] of Object.entries(TARGETS)) {
    let config = {};
    try {
      config = readJson(t.file);
    } catch {}
    const commands = Object.values(config.hooks ?? {}).flatMap((groups) =>
      (Array.isArray(groups) ? groups : []).flatMap((g) => (g?.hooks ?? []).map((h) => String(h?.command ?? ""))),
    );
    result[agent] = {
      file: t.file,
      installed: commands.some(isOurHook),
      agentPet: commands.some((c) => c.includes(AGENTPET_MARKER)),
    };
  }
  return result;
}

function install({ removeAgentPet = false } = {}) {
  ensureAppDir();
  for (const [agent, t] of Object.entries(TARGETS)) {
    const before = readJson(t.file);
    const after = withOurHooks(before, agent, { removeAgentPet });
    if (JSON.stringify(before) !== JSON.stringify(after)) writeJsonWithBackup(t.file, after);
  }
  return status();
}

function uninstall() {
  for (const t of Object.values(TARGETS)) {
    if (!fs.existsSync(t.file)) continue;
    const before = readJson(t.file);
    const after = withoutOurHooks(before);
    if (JSON.stringify(before) !== JSON.stringify(after)) writeJsonWithBackup(t.file, after);
  }
  return status();
}

module.exports = {
  ensureAppDir,
  writePort,
  install,
  uninstall,
  status,
  stripHandlers,
  withOurHooks,
  withoutOurHooks,
  commandFor,
  windowsPowerShellPath,
  isOurHook,
  hookFileName,
  APP_DIR,
  HOOK_PATH,
  DEFAULT_PORT,
  TARGETS,
};

if (require.main === module) {
  const [cmd, ...flags] = process.argv.slice(2);
  const out =
    cmd === "install" ? install({ removeAgentPet: flags.includes("--remove-agentpet") }) : cmd === "uninstall" ? uninstall() : status();
  console.log(JSON.stringify(out, null, 2));
}
