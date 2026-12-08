"use strict";
// Installs Agent PokePets hooks into Claude Code (~/.claude/settings.json) and Codex
// (~/.codex/hooks.json), or Antigravity (~/.gemini/config/hooks.json).
// Claude/Codex setup can also remove AgentPet's hooks.
// Every write is preceded by a timestamped backup next to the original file.
//
// CLI: node src/main/hooks-install.js install [--remove-agentpet | --antigravity]
//      node src/main/hooks-install.js uninstall [--antigravity] | status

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
const ANTIGRAVITY_FILE = path.join(HOME, ".gemini", "config", "hooks.json");
const ANTIGRAVITY_NAME = "agent-pokepets";
const ANTIGRAVITY_EVENTS = ["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop"];

const TARGETS = {
  claude: {
    file: path.join(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(HOME, ".claude"), "settings.json"),
    events: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "Notification", "Elicitation", "ElicitationResult", "SubagentStart", "SubagentStop", "Stop", "StopFailure", "SessionEnd"],
  },
  codex: {
    file: path.join(process.env.CODEX_HOME?.trim() || path.join(HOME, ".codex"), "hooks.json"),
    events: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "SubagentStart", "SubagentStop", "PostModelRequest", "Stop", "Interrupt", "SessionEnd"],
    // Codex runs these synchronously and clamps them to 3s, so omit `async` and cap the timeout.
    syncEvents: { SessionEnd: 3 },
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

const antigravityCommand = (event) => `${commandFor("antigravity")} ${event}`;

function ownsAntigravityDefinition(definition) {
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) return false;
  const { enabled, ...events } = definition;
  const entries = Object.entries(events);
  return (enabled === undefined || typeof enabled === "boolean") &&
    entries.length > 0 && entries.every(([event, handlers]) =>
      ANTIGRAVITY_EVENTS.includes(event) && Array.isArray(handlers) && handlers.length > 0 &&
      handlers.every((handler) => event.endsWith("ToolUse")
        ? handler?.matcher === "ask_question" && Array.isArray(handler.hooks) && handler.hooks.length > 0 &&
          handler.hooks.every((hook) => hook?.command === antigravityCommand(event))
        : handler?.command === antigravityCommand(event)),
    );
}

function withAntigravityHooks(config) {
  const previous = config[ANTIGRAVITY_NAME];
  if (Object.hasOwn(config, ANTIGRAVITY_NAME) && !ownsAntigravityDefinition(previous)) {
    throw new Error("The Antigravity hook name agent-pokepets is already in use.");
  }
  const definition = previous?.enabled === undefined ? {} : { enabled: previous.enabled };
  for (const event of ANTIGRAVITY_EVENTS) {
    const hook = { type: "command", command: antigravityCommand(event), timeout: 2 };
    definition[event] = event.endsWith("ToolUse") ? [{ matcher: "ask_question", hooks: [hook] }] : [hook];
  }
  return { ...config, [ANTIGRAVITY_NAME]: definition };
}

function withoutAntigravityHooks(config) {
  if (!ownsAntigravityDefinition(config[ANTIGRAVITY_NAME])) return config;
  const next = { ...config };
  delete next[ANTIGRAVITY_NAME];
  return next;
}

/**
 * Creates the app's hook directory (~/.agent-pokepets for the installed app) with a random
 * token, the port and, for production, the hook script. Other profiles pass their own `dir`
 * and `writeScript: false`, so they never replace the script the installed hooks run.
 */
function ensureAppDir({ dir = APP_DIR, port = DEFAULT_PORT, writeScript = true, source, platform = process.platform } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tokenFile = path.join(dir, "token");
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, crypto.randomBytes(24).toString("hex"), { mode: 0o600 });
  if (!fs.existsSync(path.join(dir, "port"))) writePort(dir, port);
  if (writeScript) {
    const scriptName = hookFileName(platform);
    const target = path.join(dir, scriptName);
    const script = fs.readFileSync(source ?? path.join(__dirname, "..", "..", "assets", scriptName), "utf8");
    if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== script) fs.writeFileSync(target, script, { mode: 0o755 });
  }
  return { token: fs.readFileSync(tokenFile, "utf8").trim(), port };
}

/** Records the port the hook server actually got (it may be random). */
function writePort(dir, port) {
  fs.writeFileSync(path.join(dir, "port"), String(port));
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw new Error(`Can't parse ${file}: ${err.message}`);
  }
}

const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);

function readHookConfig({ file, events }) {
  const config = readJson(file);
  if (!isObject(config) || (config.hooks != null && !isObject(config.hooks))) {
    throw new Error(`Expected a JSON object for the settings and hooks in ${file}.`);
  }
  for (const event of events) {
    if (config.hooks?.[event] != null && !Array.isArray(config.hooks[event])) {
      throw new Error(`Expected an array for the ${event} hooks in ${file}.`);
    }
  }
  return config;
}

function readAntigravityConfig() {
  const config = readJson(ANTIGRAVITY_FILE);
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Antigravity hooks.json must contain a JSON object.");
  }
  return config;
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
    const syncTimeout = TARGETS[agent].syncEvents?.[event];
    const handler = syncTimeout !== undefined
      ? { type: "command", command: cmd, timeout: syncTimeout }
      : { type: "command", command: cmd, async: true, timeout: event === "Interrupt" ? 2 : 5 };
    hooks[event] = [...(hooks[event] ?? []), { hooks: [handler] }];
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
    try {
      const config = readHookConfig(t);
      const commands = Object.values(config.hooks ?? {}).flatMap((groups) =>
        (Array.isArray(groups) ? groups : []).flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : []).map((h) => String(h?.command ?? ""))),
      );
      result[agent] = {
        file: t.file,
        installed: commands.some(isOurHook),
        agentPet: commands.some((c) => c.includes(AGENTPET_MARKER)),
      };
    } catch (err) {
      result[agent] = { file: t.file, installed: false, error: err.message };
    }
  }
  try {
    const config = readAntigravityConfig();
    const definition = config[ANTIGRAVITY_NAME];
    const installed = ownsAntigravityDefinition(definition);
    result.antigravity = {
      file: ANTIGRAVITY_FILE,
      installed,
      disabled: installed && definition.enabled === false,
      conflict: Object.hasOwn(config, ANTIGRAVITY_NAME) && !installed,
    };
  } catch (err) {
    result.antigravity = { file: ANTIGRAVITY_FILE, installed: false, error: err.message };
  }
  return result;
}

function install({ removeAgentPet = false, antigravity = false } = {}) {
  if (antigravity) {
    const before = readAntigravityConfig();
    const after = withAntigravityHooks(before);
    ensureAppDir();
    if (JSON.stringify(before) !== JSON.stringify(after)) writeJsonWithBackup(ANTIGRAVITY_FILE, after);
    return status();
  }
  // Check both files before installing into either one.
  const changes = Object.entries(TARGETS).map(([agent, target]) => {
    const before = readHookConfig(target);
    const after = withOurHooks(before, agent, { removeAgentPet });
    return { file: target.file, before, after };
  });
  ensureAppDir();
  for (const { file, before, after } of changes) {
    if (JSON.stringify(before) !== JSON.stringify(after)) writeJsonWithBackup(file, after);
  }
  return status();
}

function uninstall({ antigravity = false } = {}) {
  if (antigravity) {
    const before = readAntigravityConfig();
    const after = withoutAntigravityHooks(before);
    if (before !== after) writeJsonWithBackup(ANTIGRAVITY_FILE, after);
    return status();
  }
  const changes = Object.values(TARGETS).filter(({ file }) => fs.existsSync(file)).map((target) => {
    const before = readHookConfig(target);
    return { file: target.file, before, after: withoutOurHooks(before) };
  });
  for (const { file, before, after } of changes) {
    if (JSON.stringify(before) !== JSON.stringify(after)) writeJsonWithBackup(file, after);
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
  withAntigravityHooks,
  withoutAntigravityHooks,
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
  const antigravity = flags.includes("--antigravity");
  const out =
    cmd === "install" ? install({ antigravity, removeAgentPet: flags.includes("--remove-agentpet") }) : cmd === "uninstall" ? uninstall({ antigravity }) : status();
  console.log(JSON.stringify(out, null, 2));
}
