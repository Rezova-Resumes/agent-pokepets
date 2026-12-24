"use strict";
// Receives standalone agent events for sessions run outside T3.
// The hook script (assets/hook.sh) POSTs the hook's stdin JSON here with a few env values.
// Events from T3-hosted agents carry T3CODE_THREAD_ID; they only enrich the T3 row.

const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { plainText } = require("./t3");
const { BUNDLE_ID: ANTIGRAVITY_BUNDLE_ID, normalizeAntigravityHook } = require("./antigravity");
const { normalizeCopilotHook, normalizeCursorHook } = require("./copilot-cursor");
const { normalizeJunieDevinHook } = require("./junie-devin");
const { normalizeClineHook } = require("./cline-pi");
const { appendCursorUsage } = require("../usage/copilot-cursor");
const { claudePromptText, CLAUDE_DESKTOP_BUNDLE_ID } = require("./claude-session");
const { usesCodexAutoReview } = require("./codex-approval");
const { isTerminalUsageLimit, retryDetail, failureDetail } = require("./usage-limit");

// Some completion events include the agent's whole reply (Cline's agent_end, Claude's Stop).
// Only callers with the token get this far, so the cap only guards against runaway sizes.
const MAX_BODY = 8 * 1024 * 1024;
const STALE_MS = 3 * 3600 * 1000;
const CODEX_DESKTOP_BUNDLE_ID = "com.openai.codex";
const CODEX_THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CLAUDE_ATTENTION = new Set(["permission_prompt", "elicitation_dialog", "elicitation_url_dialog", "agent_needs_input"]);
const ELICITATION_NOTICES = new Set(["elicitation_dialog", "elicitation_url_dialog"]);
const TOOL_RESULTS = new Set(["PostToolUse", "PostToolUseFailure"]);
const TERMINAL_STATUSES = new Set(["ready", "error", "stopped"]);
const TURN_END_EVENTS = new Set(["Stop", "StopFailure", "Interrupt"]);
const AGENT_LABELS = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", copilot: "GitHub Copilot", cursor: "Cursor", opencode: "OpenCode", kiro: "Kiro", junie: "Junie", devin: "Devin", cline: "Cline", pi: "Pi" };

const TERMINAL_NAMES = {
  [CLAUDE_DESKTOP_BUNDLE_ID]: "Claude",
  "com.apple.Terminal": "Terminal",
  "com.googlecode.iterm2": "iTerm",
  "com.mitchellh.ghostty": "Ghostty",
  "com.microsoft.VSCode": "VS Code",
  "com.todesktop.230313mzl4w4u92": "Cursor",
  "com.exafunction.windsurf": "Devin Desktop",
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
  Devin: "Devin Desktop",
  Windsurf: "Windsurf",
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
    case "PreInvocation":
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure":
    case "ElicitationResult":
      return "working";
    case "PermissionRequest":
    case "Elicitation":
      return "waiting";
    case "Notification":
      if (agent !== "claude") return null;
      if (payload.notification_type === "idle_prompt") return "ready";
      return CLAUDE_ATTENTION.has(payload.notification_type) ? "waiting" : null;
    case "PostModelRequest":
      if (agent !== "codex") return null;
      if (payload.status === "failed") {
        return isTerminalUsageLimit({ error: payload.error, code: payload.error_code ?? payload.codex_error_info }) ? "error" : "working";
      }
      if (payload.status === "completed") return "working";
      return null;
    case "Stop":
      return "ready";
    case "StopFailure":
      return "error";
    case "Interrupt":
      return "stopped";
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
  if (["bash", "shell", "exec", "exec_command", "local_shell", "unified_exec", "write_stdin"].includes(lower)) {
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

function eventDetail(agent, event, payload, status) {
  if (event === "PermissionRequest" && payload.tool_name === "ask_question") return "Waiting for your answer";
  if (event === "PreToolUse" || event === "PermissionRequest") return toolDetail(payload);
  if (event === "PostToolUseFailure") return clip(`${payload.tool_name || "Tool"} failed`);
  if (event === "Elicitation") return "MCP server requested input";
  if (event === "StopFailure") return payload.failure_reason ?? failureDetail(agent, payload);
  if (event === "PostModelRequest") {
    if (status === "error") return failureDetail(agent, payload);
    if (payload.status === "failed") return retryDetail(payload.error);
    return null;
  }
  if (typeof payload.last_assistant_message === "string") return plainText(payload.last_assistant_message.slice(0, 400));
  return null;
}

function reportedId(value) {
  return typeof value === "string" && value ? value : null;
}

function inputRequestId(payload) {
  return reportedId(payload.elicitation_id) ?? reportedId(payload.mcp_server_name);
}

class HookSource extends EventEmitter {
  constructor({ port, token, isT3Hosted, usageDir, claudeSessions = null }) {
    super();
    this.port = port;
    this.token = token;
    this.isT3Hosted = isT3Hosted ?? (() => false);
    this.usageDir = usageDir;
    this.claudeSessions = claudeSessions; // ClaudeSessions, for real titles and desktop links
    this.sessions = new Map();
    this.t3Details = new Map(); // T3 thread id -> { detail, status, at }
    this.children = new Map(); // parent card id -> workers by provider and agent id
    this.server = null;
    this.lastEventAt = null;
    this.recent = [];
    this.verifiedHooks = new Set(); // Standalone providers seen since launch or hook setup.
  }

  resetVerification(antigravity) {
    for (const key of antigravity ? ["antigravity"] : ["claude", "codex"]) this.verifiedHooks.delete(key);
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
      const agent = url.searchParams.get("agent") ?? "claude";
      if (!Object.hasOwn(AGENT_LABELS, agent)) return;
      this.ingest({
        agent,
        payload,
        env: {
          t3ThreadId: hdr("x-t3-thread"),
          bundleId: hdr("x-bundle-id"),
          termProgram: hdr("x-term-program"),
          codexHome: hdr("x-codex-home"),
          codexOriginator: hdr("x-codex-originator"),
          wtSession: hdr("x-wt-session"),
          winApp: hdr("x-win-app"),
          agentSession: hdr("x-agent-session"),
          agentCwd: hdr("x-agent-cwd"),
        },
      });
    });
  }

  /** Exposed for tests. */
  ingest({ agent, payload, env }) {
    // Cursor also runs hooks from Claude's settings and marks its payloads with cursor_version.
    // Its own Cursor hook already reports that conversation.
    if (agent === "claude" && payload?.cursor_version != null) return;
    if (agent === "antigravity") payload = normalizeAntigravityHook(payload);
    if (agent === "copilot") payload = normalizeCopilotHook(payload);
    if (agent === "junie" || agent === "devin") payload = normalizeJunieDevinHook(agent, payload, env);
    if (agent === "cline") payload = normalizeClineHook(payload);
    if (agent === "cursor") {
      if (this.usageDir) {
        try {
          appendCursorUsage(this.usageDir, payload, Date.now());
        } catch (err) {
          this.emit("error", err);
        }
      }
      payload = normalizeCursorHook(payload);
    }
    if (agent === "kiro") {
      const name = payload?.hook_event_name;
      if (typeof name !== "string" || payload.agent_id) return;
      const canonical = name.charAt(0).toUpperCase() + name.slice(1);
      if (!["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"].includes(canonical)) return;
      payload = { ...payload, hook_event_name: canonical, prompt: payload.prompt ?? payload.user_prompt };
    }
    const event = payload?.hook_event_name;
    if (typeof event !== "string") return;
    const now = Date.now();
    this.lastEventAt = now;
    const sessionId = reportedId(payload.session_id);
    const id = env.t3ThreadId ? `t3:${env.t3ThreadId}` : sessionId ? `${agent}:${sessionId}` : null;
    if (!id || (!env.t3ThreadId && this.isT3Hosted(env))) return;
    const workerId = reportedId(payload.agent_id);
    if (event === "SubagentStart" || event === "SubagentStop") {
      if (workerId) this.#recordWorker(id, `${agent}:${workerId}`, event, reportedId(payload.turn_id), now);
      return;
    }
    // Worker tool and model hooks can carry the parent session id. They don't complete or block the parent.
    if (workerId && (event === "PostModelRequest" || this.children.get(id)?.has(`${agent}:${workerId}`))) return;

    const autoReview = agent === "codex" && event === "PermissionRequest" && usesCodexAutoReview(payload, env.codexHome);
    const status = autoReview ? "working" : statusFor(agent, event, payload);
    if (!status && event !== "SessionEnd") return;
    let detail = autoReview ? "Automatic permission review" : eventDetail(agent, event, payload, status);

    if (env.t3ThreadId) {
      if (event === "SessionEnd" || event === "Interrupt" || status === "error") this.#finishWorkers(id, now);
      this.t3Details.set(env.t3ThreadId, { detail, status, at: now });
      this.emit("change");
      return;
    }

    this.recent.push({ at: now, agent, event, id });
    if (this.recent.length > 50) this.recent.shift();
    const prev = this.sessions.get(id);
    if (["cursor", "devin"].includes(agent) && event === "SessionEnd" && prev?.turnId && payload.turn_id && payload.turn_id !== prev.turnId) return;
    if (event === "SessionEnd") {
      this.#finishWorkers(id, now);
      if (prev?.status !== "ready" && prev?.status !== "error") this.sessions.delete(id);
      this.emit("change");
      return;
    }
    const turnId = reportedId(payload.turn_id);
    const toolId = reportedId(payload.tool_use_id);
    const sameTurn = turnId && turnId === prev?.turnId;
    const differentTurn = turnId && prev?.turnId && !sameTurn;
    // Devin tags every event with its prompt, and a new prompt always starts with UserPromptSubmit,
    // so a late event from an earlier prompt must not replace the current one.
    if (agent === "devin" && differentTurn && event !== "UserPromptSubmit") return;
    const turnEnded = TURN_END_EVENTS.has(event) || (event === "PostModelRequest" && status === "error");
    if (event === "SessionStart" && payload.source === "compact" && prev) return;
    if (event === "Notification" && status === "ready" && prev?.status !== "working") return;
    if (event === "Notification" && prev?.status === "waiting") return;
    if (event === "PostModelRequest" && status === "working") {
      if (!prev || prev.status !== "working" || differentTurn) return;
      if (payload.status === "failed" && !detail) detail = prev.detail;
    }
    if (TOOL_RESULTS.has(event) || event === "ElicitationResult") {
      if (!prev || TERMINAL_STATUSES.has(prev.status) || differentTurn) return;
      if (event === "ElicitationResult") {
        if (prev.wait?.kind !== "elicitation" || (prev.wait.id && inputRequestId(payload) !== prev.wait.id)) return;
      } else {
        if ((prev.wait && prev.wait.kind !== "tool") || (prev.wait?.id && toolId !== prev.wait.id)) return;
        if (prev.toolId && toolId && prev.toolId !== toolId) return;
      }
    }
    if (event === "PreToolUse" && prev?.status === "waiting" && (prev.wait?.kind !== "tool" || !prev.wait.id || prev.wait.id !== toolId)) return;
    if (sameTurn && TERMINAL_STATUSES.has(prev.status) && (event === "PreToolUse" || status === "waiting")) return;
    if (turnEnded && (differentTurn || (prev?.status === "stopped" && !turnId))) return;
    if (turnEnded && prev?.status === "stopped" && sameTurn) return;
    if (event === "PostModelRequest" && status === "error" && prev?.status === "error" && sameTurn) return;
    if (event === "Stop" && turnId && prev?.completedTurnId === turnId) return;
    if (agent === "copilot" && turnEnded && prev?.status === "error") return;
    if (["antigravity", "copilot", "cursor", "kiro", "opencode", "junie", "devin", "cline", "pi"].includes(agent) && TURN_END_EVENTS.has(event) && prev?.status === status) return;
    if (event === "Interrupt" || status === "error") this.#finishWorkers(id, now);

    const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
    const startsWork = event === "UserPromptSubmit" ||
      (agent === "antigravity" && event === "PreInvocation" && (!prev || TERMINAL_STATUSES.has(prev.status)));
    let prompt = startsWork && typeof payload.prompt === "string" ? payload.prompt : null;
    if (prompt && agent === "claude") prompt = claudePromptText(prompt);
    const bundleId = env.bundleId || prev?.open?.bundleId || "";
    const inferredWinApp =
      env.winApp ||
      (env.wtSession ? "WindowsTerminal" : "") ||
      TERM_PROGRAM_TO_WIN_APP[String(env.termProgram || "").toLowerCase()] ||
      prev?.open?.winApp ||
      "";
    const desktopCodex = agent === "codex" && (
      env.codexOriginator === "Codex Desktop" ||
      env.bundleId === CODEX_DESKTOP_BUNDLE_ID ||
      (!env.codexOriginator && !env.bundleId && !env.termProgram && !env.winApp && !env.wtSession && prev?.host === "Codex")
    );
    let open = bundleId ? { kind: "app", bundleId } : inferredWinApp ? { kind: "win-app", winApp: inferredWinApp } : { kind: "none" };
    if (desktopCodex) {
      open = CODEX_THREAD_ID.test(sessionId)
        ? { kind: "url", url: `codex://threads/${sessionId}` }
        : { kind: "app", bundleId: CODEX_DESKTOP_BUNDLE_ID };
    }
    const desktopAntigravity = agent === "antigravity" && (!payload.cli || !bundleId);
    if (desktopAntigravity) open = { kind: "app", bundleId: ANTIGRAVITY_BUNDLE_ID };
    if (agent === "cursor") open = { kind: "app", bundleId: "com.todesktop.230313mzl4w4u92" };
    // Claude forgets a session when its process exits, so a finished card keeps what it had.
    const claude = agent === "claude" ? this.claudeSessions?.lookup(sessionId) ?? prev?.claude ?? null : null;
    if (claude?.url) open = { kind: "url", url: claude.url };
    const completedTurnId = event === "Stop" ? turnId : null;
    const finished = status === "ready" || status === "error";
    const waiting = status === "waiting";
    const elicitation = event === "Elicitation" || ELICITATION_NOTICES.has(payload.notification_type);
    const waitKind = elicitation ? "elicitation" : payload.notification_type === "agent_needs_input" ? "agent" : "tool";
    const wait = waiting ? { kind: waitKind, id: elicitation ? inputRequestId(payload) : toolId } : null;
    const session = {
      id,
      source: agent,
      agent,
      title: claude?.title ? claude.title : prompt ? prompt.replace(/\s+/g, " ").slice(0, 90) : (prev?.title ?? `${AGENT_LABELS[agent]} session`),
      project: base(cwd) || prev?.project || "",
      cwd: cwd || prev?.cwd || null,
      status,
      detail,
      turnId: turnId ?? (event === "UserPromptSubmit" ? null : prev?.turnId ?? null),
      toolId: event === "PreToolUse" || event === "PermissionRequest" ? toolId : null,
      wait,
      startedAt: startsWork ? now : prev?.startedAt ?? now,
      updatedAt: now,
      finishedAt: finished ? now : null,
      subagent: false,
      parentId: null,
      reviewKey: finished ? `${id}:${completedTurnId ?? now}` : null,
      completedTurnId,
      codexThreadId: desktopCodex && CODEX_THREAD_ID.test(sessionId) ? sessionId : null,
      claude,
      host: claude?.url ? "Claude" : desktopCodex || desktopAntigravity || agent === "cursor" ? AGENT_LABELS[agent] : TERMINAL_NAMES[bundleId] || WIN_TERMINAL_NAMES[inferredWinApp] || env.termProgram || "Terminal",
      open,
    };
    this.sessions.set(id, session);
    this.verifiedHooks.add(agent);
    this.emit("change");
  }

  list() {
    return [...this.sessions.values()];
  }

  t3Detail(threadId) {
    const d = this.t3Details.get(threadId);
    return d && Date.now() - d.at < 10 * 60_000 ? d : null;
  }

  subagents(parentId) {
    return [...(this.children.get(parentId) ?? [])].filter(([, worker]) => worker.active).map(([id]) => id);
  }

  /** Claude names a session some time after its first prompt, and people rename them.
   *  A lookup that failed during the hooks can also work now, so the link is refreshed too. */
  refreshClaudeSessions() {
    let changed = false;
    for (const s of this.sessions.values()) {
      if (s.agent !== "claude") continue;
      const claude = this.claudeSessions?.lookup(s.id.slice("claude:".length));
      if (!claude) continue;
      s.claude = claude;
      if (claude.title && claude.title !== s.title) {
        s.title = claude.title;
        changed = true;
      }
      if (claude.url && claude.url !== s.open.url) {
        s.open = { kind: "url", url: claude.url };
        s.host = "Claude";
        changed = true;
      }
    }
    return changed;
  }

  #recordWorker(parentId, workerId, event, turnId, now) {
    const workers = this.children.get(parentId) ?? new Map();
    const prev = workers.get(workerId);
    const active = event === "SubagentStart";
    if (active && prev && !prev.started && turnId === prev.turnId) return; // stop arrived first
    workers.set(workerId, { active, started: active || Boolean(prev?.started), turnId, at: now });
    this.children.set(parentId, workers);
    if (active !== Boolean(prev?.active)) this.emit("change");
  }

  #finishWorkers(parentId, now) {
    for (const worker of this.children.get(parentId)?.values() ?? []) {
      worker.active = false;
      worker.at = now;
    }
  }

  #sweep() {
    const cutoff = Date.now() - STALE_MS;
    let changed = this.refreshClaudeSessions();
    for (const [id, s] of this.sessions) {
      if (s.updatedAt < cutoff) {
        this.sessions.delete(id);
        changed = true;
      }
    }
    for (const [id, d] of this.t3Details) if (d.at < cutoff) this.t3Details.delete(id);
    for (const [parentId, workers] of this.children) {
      for (const [workerId, worker] of workers) {
        if (worker.at >= cutoff) continue;
        workers.delete(workerId);
        changed ||= worker.active;
      }
      if (!workers.size) this.children.delete(parentId);
    }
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

module.exports = { HookSource, CODEX_THREAD_ID, CODEX_DESKTOP_BUNDLE_ID, statusFor, defaultIsT3Hosted, toolDetail };
