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

const HOME = os.homedir();
const APP_DIR = path.join(HOME, ".agent-pokepets");
const HOOK_PATH = path.join(APP_DIR, "hook.sh");
const MARKER = "/.agent-pokepets/hook.sh";
const AGENTPET_MARKER = "/AgentPet.app/";
const DEFAULT_PORT = 47621;

const TARGETS = {
  claude: {
    file: path.join(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(HOME, ".claude"), "settings.json"),
    events: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "Notification", "Stop", "StopFailure", "SessionEnd"],
  },
  codex: {
    file: path.join(HOME, ".codex", "hooks.json"),
    events: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "Stop"],
  },
};

const quote = (p) => `'${p.replace(/'/g, `'\\''`)}'`;
const commandFor = (agent) => `${quote(HOOK_PATH)} ${agent}`;

/**
 * Creates the app's hook directory (~/.agent-pokepets for the installed app) with a random
 * token, the port and, for production, the hook script. Other profiles pass their own `dir`
 * and `writeScript: false`, so they never replace the script the installed hooks run.
 */
function ensureAppDir({ dir = APP_DIR, port = DEFAULT_PORT, writeScript = true, source = path.join(__dirname, "..", "..", "assets", "hook.sh") } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tokenFile = path.join(dir, "token");
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, crypto.randomBytes(24).toString("hex"), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, "port"), String(port));
  if (writeScript) {
    const target = path.join(dir, "hook.sh");
    const script = fs.readFileSync(source, "utf8");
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

function writeJsonWithBackup(file, data) {
  if (fs.existsSync(file)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    fs.copyFileSync(file, `${file}.pokepets-backup-${stamp}`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.pokepets.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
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
function withOurHooks(config, agent, { removeAgentPet = false } = {}) {
  let hooks = stripHandlers(config.hooks, (c) => c.includes(MARKER) || (removeAgentPet && c.includes(AGENTPET_MARKER)));
  hooks = { ...hooks };
  for (const event of TARGETS[agent].events) {
    hooks[event] = [...(hooks[event] ?? []), { hooks: [{ type: "command", command: commandFor(agent), async: true, timeout: 5 }] }];
  }
  return { ...config, hooks };
}

function withoutOurHooks(config) {
  const hooks = stripHandlers(config.hooks, (c) => c.includes(MARKER));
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
      installed: commands.some((c) => c.includes(MARKER)),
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

module.exports = { ensureAppDir, writePort, install, uninstall, status, stripHandlers, withOurHooks, withoutOurHooks, APP_DIR, DEFAULT_PORT, TARGETS };

if (require.main === module) {
  const [cmd, ...flags] = process.argv.slice(2);
  const out =
    cmd === "install" ? install({ removeAgentPet: flags.includes("--remove-agentpet") }) : cmd === "uninstall" ? uninstall() : status();
  console.log(JSON.stringify(out, null, 2));
}
