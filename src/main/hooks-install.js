"use strict";
// Installs Agent PokePets hooks into Claude Code (~/.claude/settings.json) and Codex
// (~/.codex/hooks.json), or individually into optional providers.
// Claude/Codex setup can also remove AgentPet's hooks.
// Every write is preceded by a timestamped backup next to the original file.
//
// CLI: node src/main/hooks-install.js install [--remove-agentpet | --antigravity | --copilot | --cursor | --opencode | --kiro | --junie | --devin | --cline | --pi]
//      node src/main/hooks-install.js uninstall [--antigravity | --copilot | --cursor | --opencode | --kiro | --junie | --devin | --cline | --pi] | status

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { renameWithRetry } = require("./store");

const { COPILOT_HOOK_EVENTS, CURSOR_EVENTS } = require("./sources/copilot-cursor");
const { JUNIE_EVENTS, DEVIN_EVENTS } = require("./sources/junie-devin");
const { CLINE_HOOK_EVENTS } = require("./sources/cline-pi");
const { junieHome, devinPaths, clinePaths, piPaths } = require("./agent-paths");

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

// These providers use flat command arrays, unlike Claude and Codex's matcher groups.
const FLAT_TARGETS = {
  copilot: {
    file: path.join(process.env.COPILOT_HOME?.trim() || path.join(HOME, ".copilot"), "hooks", "agent-pokepets.json"),
    events: COPILOT_HOOK_EVENTS,
  },
  cursor: { file: path.join(HOME, ".cursor", "hooks.json"), events: CURSOR_EVENTS },
};

const ADDITIONAL_TARGETS = {
  junie: { file: path.join(junieHome(HOME, process.env), "config.json"), events: JUNIE_EVENTS },
  devin: { file: path.join(devinPaths(HOME, process.env).config, "config.json"), events: DEVIN_EVENTS },
};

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

// Dedicated files are never merged with user code. Only a byte-for-byte match
// can be removed, so a collision or a locally edited plugin is left alone.
const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(HOME, ".config");
const standaloneFiles = {
  opencode: {
    file: path.join(configHome, "opencode", "plugins", "agent-pokepets.js"),
    content: fs.readFileSync(path.join(__dirname, "opencode-plugin.mjs"), "utf8"),
  },
  pi: {
    file: path.join(piPaths(HOME, process.env).agentDir, "extensions", "agent-pokepets.js"),
    content: fs.readFileSync(path.join(__dirname, "pi-extension.mjs"), "utf8"),
  },
  kiro: {
    file: path.join(HOME, ".kiro", "hooks", "agent-pokepets.json"),
    json: true,
    content: JSON.stringify({
      version: "v1",
      hooks: ["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"].map(trigger => ({
        name: `Agent PokePets ${trigger}`, trigger, timeout: 3,
        action: { type: "command", command: commandFor("kiro") },
      })),
    }, null, 2) + "\n",
  },
};

function standaloneStatus({ file, content, json = false }) {
  try {
    const st = fs.lstatSync(file);
    const text = st.isFile() ? fs.readFileSync(file, "utf8") : null;
    const parsed = json && text !== null ? (() => { try { return JSON.stringify(JSON.parse(text)); } catch { return null; } })() : null;
    const installed = text !== null && (text === content || (json && parsed === JSON.stringify(JSON.parse(content))));
    return { file, installed, conflict: !installed };
  } catch (err) {
    return { file, installed: false, ...(err.code === "ENOENT" ? {} : { error: err.message }) };
  }
}

// Cline runs every file in its hooks folder that is named after an event, so PokePets owns one
// small file per event. They are written together and removed together, never merged.
const CLINE_HOOKS_DIR = clinePaths(HOME, process.env).hooksDir;
const quotePs = (p) => `'${p.replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;
function clineHookFiles({ platform = process.platform, dir = CLINE_HOOKS_DIR, hookPath } = {}) {
  const target = hookPath ?? path.join(APP_DIR, hookFileName(platform));
  const note = (event, comment) => `${comment} Agent PokePets: forwards Cline's ${event} hook. Remove it in PokePets: Settings → Hooks.\n`;
  return CLINE_HOOK_EVENTS.map(event => platform === "win32"
    // Cline runs .ps1 hooks with `powershell -File`, which needs an execution policy that allows local scripts.
    ? { file: path.join(dir, `${event}.ps1`), content: `${note(event, "#")}& ${quotePs(target)} cline ${event}\nexit 0\n` }
    // Extensionless files are the form both the CLI and the VS Code extension run.
    : { file: path.join(dir, event), content: `#!/bin/sh\n${note(event, "#")}exec ${quotePosix(target)} cline ${event}\n` });
}

function clineStatus() {
  const files = clineHookFiles().map(standaloneStatus);
  const error = files.find(f => f.error)?.error;
  const count = files.filter(f => f.installed).length;
  return {
    file: CLINE_HOOKS_DIR,
    installed: count === files.length,
    partial: count > 0 && count < files.length,
    ...(files.some(f => f.conflict) ? { conflict: true } : {}),
    ...(error ? { error } : {}),
  };
}

function changeClineHooks(add) {
  const files = clineHookFiles();
  const states = files.map(standaloneStatus);
  const blocked = states.find(s => s.error || s.conflict);
  if (add) {
    if (blocked) throw new Error(blocked.error || `Another file already exists at ${blocked.file}.`);
    ensureAppDir();
    fs.mkdirSync(CLINE_HOOKS_DIR, { recursive: true });
    files.forEach(({ file, content }, i) => {
      if (!states[i].installed) fs.writeFileSync(file, content, { flag: "wx", mode: 0o755 });
      else if (process.platform !== "win32") fs.chmodSync(file, 0o755);
    });
  } else {
    // These files hold nothing but the generated command, so an exact match is deleted outright.
    files.forEach(({ file }, i) => {
      if (states[i].installed) fs.rmSync(file, { force: true });
    });
  }
  return status();
}

function changeProvider(provider, add) {
  if (typeof provider !== "string") throw new Error("Unknown hook provider.");
  if (provider === "cline") return changeClineHooks(add);
  if (Object.hasOwn(ADDITIONAL_TARGETS, provider)) {
    const { target, before, after } = additionalConfig(provider, add);
    if (add) ensureAppDir();
    if (JSON.stringify(before) !== JSON.stringify(after)) writeJsonWithBackup(target.file, after, { privateConfig: true, expected: before });
    return status();
  }
  if (!Object.hasOwn(standaloneFiles, provider)) return changeFlatHooks(provider, add);
  const target = standaloneFiles[provider];
  const { file, installed, error, conflict } = standaloneStatus(target);
  if (error || conflict) throw new Error(error || `Another file already exists at ${file}.`);
  if (add) {
    ensureAppDir();
    if (!installed) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, target.content, { flag: "wx", mode: 0o600 });
    }
  } else if (installed) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    renameWithRetry(file, `${file}.pokepets-backup-${stamp}`);
  }
  return status();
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
    else if (platform !== "win32" && (fs.statSync(target).mode & 0o111) !== 0o111) fs.chmodSync(target, 0o755);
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

/**
 * Replaces a JSON config after a timestamped backup. A symlinked config is written through to the
 * file it points at, keeping the link and that file's permissions (private configs are never
 * widened past owner-only). `expected` is the parsed content the change was computed from; if the
 * file changed since, nothing is written, so an edit made meanwhile isn't lost.
 */
function writeJsonWithBackup(file, data, { privateConfig = false, expected } = {}) {
  const id = crypto.randomUUID();
  let target = file;
  let mode = privateConfig ? 0o600 : 0o644;
  if (fs.existsSync(file)) {
    target = fs.realpathSync(file);
    mode = fs.statSync(target).mode & 0o777;
    if (privateConfig) mode &= 0o600;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    fs.writeFileSync(`${file}.pokepets-backup-${stamp}-${id}`, fs.readFileSync(target), { flag: "wx", mode: 0o600 });
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // A unique name created exclusively, so nothing already at that path is followed or replaced.
  const tmp = `${target}.pokepets-${id}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode });
  try {
    if (process.platform !== "win32") fs.chmodSync(tmp, mode);
    if (expected !== undefined && JSON.stringify(readJson(target)) !== JSON.stringify(expected)) {
      throw new Error(`${file} changed while PokePets was updating it. Try again.`);
    }
    renameWithRetry(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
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

function flatHandler(agent, event) {
  const command = commandFor(agent);
  return agent === "copilot"
    ? { type: "command", command, timeoutSec: 3 }
    : { command: `${command} ${event}`, timeout: 3 };
}

function flatConfig(agent) {
  if (!Object.hasOwn(FLAT_TARGETS, agent)) throw new Error("Unknown hook provider.");
  const target = FLAT_TARGETS[agent];
  const config = readHookConfig(target);
  if (Object.hasOwn(config, "version") && config.version !== 1) throw new Error(`Unsupported hooks version in ${target.file}.`);
  const hooks = { ...config.hooks };
  let count = 0;
  for (const event of target.events) {
    const handlers = hooks[event] ?? [];
    const command = flatHandler(agent, event).command;
    // Only remove this exact invocation. Other hooks may use the same script in a wrapper.
    const kept = handlers.filter(h => h?.command !== command);
    if (kept.length === handlers.length) continue;
    count++;
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  return { target, config, hooks, count };
}

function changeFlatHooks(agent, add) {
  const { target, config, hooks, count } = flatConfig(agent);
  if (add) {
    for (const event of target.events) hooks[event] = [...(hooks[event] ?? []), flatHandler(agent, event)];
    ensureAppDir();
  } else if (!count) return status();
  const next = { version: 1, ...config, hooks };
  if (JSON.stringify(config) !== JSON.stringify(next)) writeJsonWithBackup(target.file, next, { expected: config });
  return status();
}

function additionalConfig(agent, add = false) {
  const target = ADDITIONAL_TARGETS[agent];
  const before = readHookConfig(target);
  const after = { ...before };
  const hooks = { ...before.hooks };
  const command = commandFor(agent);
  const handler = { type: "command", command, timeout: 2 };
  const isOurs = h => h?.type === "command" && h.command === command && h.timeout === 2 && Object.keys(h).length === 3;
  let count = 0;
  for (const event of target.events) {
    const entries = hooks[event] ?? [];
    const kept = [];
    let owned = false;
    for (const entry of entries) {
      if (Array.isArray(entry?.hooks) && Object.keys(entry).length === 1) {
        const remaining = entry.hooks.filter(h => !isOurs(h));
        if (remaining.length === entry.hooks.length) kept.push(entry);
        else {
          owned = true;
          if (remaining.length) kept.push({ ...entry, hooks: remaining });
        }
      } else kept.push(entry);
    }
    if (owned) count++;
    if (add) kept.push({ hooks: [handler] });
    if (kept.length) hooks[event] = kept;
    else if (owned) delete hooks[event];
  }
  if (Object.keys(hooks).length) after.hooks = hooks;
  else if (count) delete after.hooks;
  return { target, before, after, count };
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
  for (const [agent, { file, events }] of Object.entries(FLAT_TARGETS)) {
    try {
      const { count } = flatConfig(agent);
      result[agent] = { file, installed: count === events.length, partial: count > 0 && count < events.length };
    } catch (err) {
      result[agent] = { file, installed: false, error: err.message };
    }
  }
  for (const [agent, target] of Object.entries(standaloneFiles)) result[agent] = standaloneStatus(target);
  result.cline = clineStatus();
  for (const [agent, { file, events }] of Object.entries(ADDITIONAL_TARGETS)) {
    try {
      const { count } = additionalConfig(agent);
      result[agent] = { file, installed: count === events.length, partial: count > 0 && count < events.length };
    } catch (err) {
      result[agent] = { file, installed: false, error: err.message };
    }
  }
  return result;
}

function install({ removeAgentPet = false, antigravity = false, provider } = {}) {
  if (provider !== undefined) return changeProvider(provider, true);
  if (antigravity) {
    const before = readAntigravityConfig();
    const after = withAntigravityHooks(before);
    ensureAppDir();
    if (JSON.stringify(before) !== JSON.stringify(after)) writeJsonWithBackup(ANTIGRAVITY_FILE, after, { expected: before });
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
    if (JSON.stringify(before) !== JSON.stringify(after)) writeJsonWithBackup(file, after, { expected: before });
  }
  return status();
}

function uninstall({ antigravity = false, provider } = {}) {
  if (provider !== undefined) return changeProvider(provider, false);
  if (antigravity) {
    const before = readAntigravityConfig();
    const after = withoutAntigravityHooks(before);
    if (before !== after) writeJsonWithBackup(ANTIGRAVITY_FILE, after, { expected: before });
    return status();
  }
  const changes = Object.values(TARGETS).filter(({ file }) => fs.existsSync(file)).map((target) => {
    const before = readHookConfig(target);
    return { file: target.file, before, after: withoutOurHooks(before) };
  });
  for (const { file, before, after } of changes) {
    if (JSON.stringify(before) !== JSON.stringify(after)) writeJsonWithBackup(file, after, { expected: before });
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
  clineHookFiles,
  writeJsonWithBackup,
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
  const [flag] = flags;
  const providerFlags = [...Object.keys(FLAT_TARGETS), ...Object.keys(standaloneFiles), ...Object.keys(ADDITIONAL_TARGETS), "cline"].map(id => `--${id}`);
  if (flags.length > 1 || (flag && !["--antigravity", ...providerFlags, "--remove-agentpet"].includes(flag))) {
    throw new Error(`Choose one hook option: ${["--antigravity", ...providerFlags, "--remove-agentpet"].join(", ")}.`);
  }
  const opts = providerFlags.includes(flag)
    ? { provider: flag.slice(2) }
    : { antigravity: flag === "--antigravity", removeAgentPet: flag === "--remove-agentpet" };
  const out = cmd === "install" ? install(opts) : cmd === "uninstall" ? uninstall(opts) : status();
  console.log(JSON.stringify(out, null, 2));
}
