"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { clinePaths } = require("../agent-paths");

// Cline runs one file per hook event from ~/.cline/hooks. File names are the event names.
// PreToolUse runs before every tool and obeys its output, so the hook script prints `{}`.
const CLINE_HOOK_EVENTS = ["TaskStart", "TaskResume", "UserPromptSubmit", "PreToolUse", "PostToolUse", "TaskComplete", "TaskError", "TaskCancel", "SessionShutdown"];

// The SDK (CLI and extension 4.x) reports snake_case names; older extensions used the file names.
const CLINE_EVENT_MAP = {
  agent_start: "UserPromptSubmit", agent_resume: "UserPromptSubmit", prompt_submit: "UserPromptSubmit",
  TaskStart: "UserPromptSubmit", TaskResume: "UserPromptSubmit", UserPromptSubmit: "UserPromptSubmit",
  tool_call: "PreToolUse", PreToolUse: "PreToolUse",
  tool_result: "PostToolUse", PostToolUse: "PostToolUse",
  agent_end: "Stop", TaskComplete: "Stop",
  agent_error: "StopFailure", TaskError: "StopFailure",
  agent_abort: "Interrupt", TaskCancel: "Interrupt",
  session_shutdown: "SessionEnd", SessionShutdown: "SessionEnd",
};

const text = value => (typeof value === "string" && value ? value : undefined);

function clineTool(name, input) {
  if (name === "run_commands" && Array.isArray(input?.commands)) {
    const command = input.commands.map(c => (typeof c === "string" ? c : c?.command)).filter(c => typeof c === "string").join(" && ");
    return { tool_name: "bash", tool_input: { command } };
  }
  return { tool_name: name, tool_input: input };
}

// Cline's run-start hooks carry no prompt, but the session manifest it writes first has the title.
// Only a regular file at exactly <sessions>/<id>/<id>.json is read, with one bounded read.
const TITLE_FILE_LIMIT = 256 * 1024;
function clineSessionTitle(sessionId, { home = os.homedir(), env = process.env } = {}) {
  if (typeof sessionId !== "string" || !/^[\w.-]+$/.test(sessionId) || sessionId.startsWith(".")) return undefined;
  let fd;
  try {
    const root = fs.realpathSync(clinePaths(home, env).sessionDir);
    const file = path.join(root, sessionId, `${sessionId}.json`);
    if (fs.realpathSync(file) !== file) return undefined; // a symlink anywhere below the sessions folder
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > TITLE_FILE_LIMIT) return undefined;
    const buf = Buffer.alloc(st.size);
    const read = fs.readSync(fd, buf, 0, st.size, 0);
    const manifest = JSON.parse(buf.toString("utf8", 0, read));
    return (text(manifest?.metadata?.title) ?? text(manifest?.prompt))?.slice(0, 400);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function normalizeClineHook(p, readTitle = clineSessionTitle) {
  const event = CLINE_EVENT_MAP[p?.hookName];
  // Subagents and teammates report their own runs. Only the lead session gets a card.
  if (!event || p.parent_agent_id) return null;
  const sessionId = text(p.sessionContext?.rootSessionId) ?? text(p.taskId);
  if (!sessionId) return null;
  const out = {
    hook_event_name: event,
    session_id: sessionId,
    cwd: text(p.workspaceInfo?.rootPath) ?? text(p.workspaceRoots?.[0]),
  };
  if (event === "UserPromptSubmit") out.prompt = text(p.userPromptSubmit?.prompt) ?? readTitle(sessionId);
  if (event === "PreToolUse") {
    Object.assign(out, clineTool(p.tool_call?.name ?? p.preToolUse?.toolName, p.tool_call?.input ?? p.preToolUse?.parameters));
    out.tool_use_id = text(p.tool_call?.id);
  }
  if (event === "PostToolUse") out.tool_use_id = text(p.tool_result?.id);
  if (event === "Stop") {
    const reason = p.turn?.status;
    if (reason === "aborted") out.hook_event_name = "Interrupt";
    else if (reason === "error" || reason === "mistake_limit") {
      out.hook_event_name = "StopFailure";
      out.failure_reason = reason === "mistake_limit" ? "Cline stopped after repeated mistakes" : "Cline run failed";
    }
  }
  if (event === "StopFailure") out.message = text(p.error?.message);
  return out;
}

module.exports = { CLINE_HOOK_EVENTS, normalizeClineHook, clineSessionTitle };
