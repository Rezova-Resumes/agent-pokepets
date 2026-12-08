"use strict";
// Receives Claude Code and Codex hook events for sessions run outside T3 (terminals, IDEs).
// The hook script (assets/hook.sh) POSTs the hook's stdin JSON here with a few env values.
// Events from T3-hosted agents carry T3CODE_THREAD_ID; they only enrich the T3 row.

const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { plainText } = require("./t3");

const MAX_BODY = 256 * 1024;
const STALE_MS = 3 * 3600 * 1000;

const TERMINAL_NAMES = {
  "com.apple.Terminal": "Terminal",
  "com.googlecode.iterm2": "iTerm",
  "com.mitchellh.ghostty": "Ghostty",
  "com.microsoft.VSCode": "VS Code",
  "com.todesktop.230313mzl4w4u92": "Cursor",
  "dev.warp.Warp-Stable": "Warp",
  "net.kovidgoyal.kitty": "kitty",
  "com.github.wez.wezterm": "WezTerm",
  "dev.zed.Zed": "Zed",
};

const WIN_TERMINAL_NAMES = {
  WindowsTerminal: "Windows Terminal",
  Code: "VS Code",
  "Code - Insiders": "VS Code Insiders",
  Cursor: "Cursor",
  "wezterm-gui": "WezTerm",
  alacritty: "Alacritty",
  Warp: "Warp",
  Zed: "Zed",
  kitty: "kitty",
  ConEmu64: "ConEmu",
  ConEmu: "ConEmu",
  Hyper: "Hyper",
  Tabby: "Tabby",
  mintty: "Git Bash",
  pwsh: "PowerShell",
  powershell: "PowerShell",
  cmd: "Command Prompt",
};

const TERM_PROGRAM_TO_WIN_APP = {
  vscode: "Code",
  wezterm: "wezterm-gui",
  warpterminal: "Warp",
  hyper: "Hyper",
  tabby: "Tabby",
  mintty: "mintty",
  zed: "Zed",
};

function statusFor(agent, event, payload) {
  switch (event) {
    case "SessionStart":
      return "idle";
    case "UserPromptSubmit":
    case "PreToolUse":
    case "PostToolUse":
    case "SubagentStart":
      return "working";
    case "PermissionRequest":
      return "waiting";
    case "Notification":
      // Claude: permission_prompt / elicitation need you; idle_prompt means it's done and waiting.
      if (payload.notification_type === "idle_prompt") return "ready";
      return "waiting";
    case "Stop":
      return "ready";
    case "StopFailure":
      return "error";
    default:
      return null;
  }
}

const base = (p) => String(p).split(/[/\\]/).filter(Boolean).pop() || String(p);
const clip = (t, n = 70) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/** A short progress line for the current tool call, like "Running npm test". */
function toolDetail(payload) {
  const name = String(payload.tool_name || "");
  if (!name) return null;
  const input = payload.tool_input ?? {};
  const str = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
  const file = str(input.file_path ?? input.path ?? input.notebook_path);
  const lower = name.toLowerCase();
  if (["bash", "shell", "exec_command", "local_shell", "unified_exec", "write_stdin"].includes(lower)) {
    const cmd = str(Array.isArray(input.command) ? input.command.join(" ") : input.command ?? input.cmd);
    return cmd ? `Running ${clip(cmd)}` : "Running a command";
  }
  if (["edit", "multiedit", "write", "notebookedit", "apply_patch"].includes(lower)) return file ? `Editing ${base(file)}` : "Editing files";
  if (lower === "read") return file ? `Reading ${base(file)}` : "Reading files";
  if (["grep", "glob", "ls", "search"].includes(lower)) return `Searching${str(input.pattern) ? ` for ${clip(str(input.pattern), 40)}` : ""}`;
  if (lower === "webfetch") return `Reading ${clip(str(input.url).replace(/^https?:\/\//, ""), 50) || "a web page"}`;
  if (lower === "websearch" || lower === "web_search") return `Searching the web${str(input.query) ? ` for ${clip(str(input.query), 40)}` : ""}`;
  if (lower === "task" || lower === "agent") return str(input.description) ? `Delegating: ${clip(str(input.description), 50)}` : "Running a subagent";
  if (lower === "todowrite" || lower === "update_plan") return "Updating its plan";
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return `Using ${mcp[2].replace(/[_-]+/g, " ")} (${mcp[1].replace(/[_-]+/g, " ")})`;
  return `Using ${name.replace(/[_-]+/g, " ")}`;
}

class HookSource extends EventEmitter {
  constructor({ port, token, isT3Hosted }) {
    super();
    this.port = port;
    this.token = token;
    this.isT3Hosted = isT3Hosted ?? (() => false);
    this.sessions = new Map();
    this.t3Details = new Map(); // T3 thread id -> { detail, status, at }
    this.server = null;
    this.lastEventAt = null;
    this.recent = [];
  }

  start() {
    this.fallbackTried = false;
    this.server = http.createServer((req, res) => this.#handle(req, res));
    this.server.on("error", (err) => {
      if ((err.code === "EACCES" || err.code === "EADDRINUSE") && !this.fallbackTried && this.port !== 0) {
        this.fallbackTried = true;
        this.server.listen(0, "127.0.0.1");
        return;
      }
      this.emit("error", err);
    });
    this.server.on("listening", () => {
      const addr = this.server.address();
      if (addr && typeof addr === "object") this.port = addr.port;
      this.emit("listening", this.port);
    });
    this.server.listen(this.port, "127.0.0.1");
    this.sweeper = setInterval(() => this.#sweep(), 60_000);
  }

  stop() {
    clearInterval(this.sweeper);
    this.server?.close();
  }

  #handle(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method !== "POST" || url.pathname !== "/hook" || req.headers["x-pokepets-token"] !== this.token) {
      res.writeHead(404).end();
      return;
    }
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on("end", () => {
      res.writeHead(204).end();
      let payload = {};
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        return;
      }
      const encoded = req.headers["x-pokepets-encoded"] === "1";
      const hdr = (name) => {
        const raw = req.headers[name] || "";
        if (!encoded || !raw) return raw;
        try {
          return decodeURIComponent(raw);
        } catch {
          return raw;
        }
      };
      this.ingest({
        agent: url.searchParams.get("agent") === "codex" ? "codex" : "claude",
        payload,
        env: {
          t3ThreadId: hdr("x-t3-thread"),
          bundleId: hdr("x-bundle-id"),
          termProgram: hdr("x-term-program"),
          codexHome: hdr("x-codex-home"),
          wtSession: hdr("x-wt-session"),
          winApp: hdr("x-win-app"),
        },
      });
    });
  }

  /** Exposed for tests. */
  ingest({ agent, payload, env }) {
    const event = payload.hook_event_name;
    if (typeof event !== "string") return;
    this.lastEventAt = Date.now();
    const status = statusFor(agent, event, payload);
    const detail =
      toolDetail(payload) ??
      (typeof payload.last_assistant_message === "string" ? plainText(payload.last_assistant_message.slice(0, 400)) : null);

    if (env.t3ThreadId) {
      this.t3Details.set(env.t3ThreadId, { detail, status, at: Date.now() });
      this.emit("change");
      return;
    }
    if (this.isT3Hosted(env)) return; // T3's database already lists it

    const sessionId = String(payload.session_id || "");
    if (!sessionId) return;
    const id = `${agent}:${sessionId}`;
    this.recent.push({ at: Date.now(), agent, event, id });
    if (this.recent.length > 50) this.recent.shift();
    if (event === "SessionEnd") {
      // A finished session stays until it's reviewed; anything else just ends.
      const prev = this.sessions.get(id);
      if (prev?.status === "ready") prev.ended = true;
      else this.sessions.delete(id);
      this.emit("change");
      return;
    }
    const now = Date.now();
    const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
    const prev = this.sessions.get(id);
    const prompt = event === "UserPromptSubmit" && typeof payload.prompt === "string" ? payload.prompt : null;
    const bundleId = env.bundleId || prev?.open?.bundleId || "";
    const inferredWinApp =
      env.winApp ||
      (env.wtSession ? "WindowsTerminal" : "") ||
      TERM_PROGRAM_TO_WIN_APP[String(env.termProgram || "").toLowerCase()] ||
      prev?.open?.winApp ||
      "";
    const open = bundleId
      ? { kind: "app", bundleId }
      : inferredWinApp
        ? { kind: "win-app", winApp: inferredWinApp }
        : { kind: "none" };
    const session = {
      id,
      source: agent,
      agent,
      title: prompt ? prompt.replace(/\s+/g, " ").slice(0, 90) : (prev?.title ?? `${agent === "codex" ? "Codex" : "Claude"} session`),
      project: (cwd ? base(cwd) : "") || prev?.project || "",
      cwd: cwd || prev?.cwd || null,
      status: status ?? prev?.status ?? "idle",
      detail: detail ?? prev?.detail ?? null,
      startedAt: prev?.startedAt ?? now,
      updatedAt: now,
      finishedAt: status === "ready" ? now : null,
      subagent: false,
      parentId: null,
      reviewKey: status === "ready" ? `${id}:${now}` : prev?.reviewKey ?? null,
      host: TERMINAL_NAMES[bundleId] || WIN_TERMINAL_NAMES[inferredWinApp] || env.termProgram || "Terminal",
      open,
    };
    if (prompt || status === "working") session.reviewKey = null;
    this.sessions.set(id, session);
    this.emit("change");
  }

  list() {
    return [...this.sessions.values()];
  }

  t3Detail(threadId) {
    const d = this.t3Details.get(threadId);
    return d && Date.now() - d.at < 10 * 60_000 ? d : null;
  }

  #sweep() {
    const cutoff = Date.now() - STALE_MS;
    let changed = false;
    for (const [id, s] of this.sessions) {
      if (s.updatedAt < cutoff) {
        this.sessions.delete(id);
        changed = true;
      }
    }
    for (const [id, d] of this.t3Details) if (d.at < cutoff) this.t3Details.delete(id);
    if (changed) this.emit("change");
  }
}

function normalizePathForCompare(p, { caseInsensitive = process.platform === "win32" } = {}) {
  const s = String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
  return caseInsensitive || /^[a-zA-Z]:\//.test(s) ? s.toLowerCase() : s;
}

/** T3 runs Codex with CODEX_HOME inside ~/.t3; its own bundle id identifies T3-launched Claude. */
function defaultIsT3Hosted(env, { t3Home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3") } = {}) {
  if (env.bundleId === "com.t3tools.t3code") return true;
  if (!env.codexHome) return false;
  const homeNorm = normalizePathForCompare(t3Home);
  const codexNorm = normalizePathForCompare(env.codexHome);
  return codexNorm === homeNorm || codexNorm.startsWith(`${homeNorm}/`);
}

module.exports = { HookSource, statusFor, defaultIsT3Hosted, toolDetail };
