"use strict";

// PascalCase selects Copilot's VS Code-compatible input (session_id, hook_event_name).
// PermissionRequest runs even for automatic decisions, so it isn't a signal to alert.
const COPILOT_EVENTS = ["UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "ErrorOccurred", "SessionEnd"];
// Copilot denies the tool when a PreToolUse hook exits non-zero (for example if PokePets was removed),
// so the installer leaves it out. Cards still get prompts, tool results and completion.
const COPILOT_HOOK_EVENTS = COPILOT_EVENTS.filter(event => event !== "PreToolUse");
const CURSOR_EVENTS = ["beforeSubmitPrompt", "stop", "sessionEnd"];

function normalizeCopilotHook(p) {
  if (!COPILOT_EVENTS.includes(p?.hook_event_name) || p.agent_id) return null;
  if (p.hook_event_name === "ErrorOccurred") {
    if (p.recoverable !== false) return null;
    return { ...p, hook_event_name: "StopFailure", message: p.error?.message, failure_reason: undefined };
  }
  if (p.hook_event_name === "SessionEnd" && ["error", "timeout"].includes(p.reason)) {
    return { ...p, hook_event_name: "StopFailure", failure_reason: p.reason === "timeout" ? "Session timed out" : "Session failed" };
  }
  return p;
}

function normalizeCursorHook(p) {
  if (!CURSOR_EVENTS.includes(p?.hook_event_name) || !p.conversation_id || typeof p.conversation_id !== "string") return null;
  const event = {
    session_id: p.conversation_id,
    turn_id: p.generation_id,
    cwd: Array.isArray(p.workspace_roots) ? p.workspace_roots[0] : p.cwd,
  };
  if (p.hook_event_name === "beforeSubmitPrompt") return { ...event, hook_event_name: "UserPromptSubmit", prompt: p.prompt };
  if (p.hook_event_name === "sessionEnd") return { ...event, hook_event_name: "SessionEnd" };
  switch (p.status) {
    case "completed": return { ...event, hook_event_name: "Stop" };
    case "aborted": return { ...event, hook_event_name: "Interrupt" };
    case "error": return { ...event, hook_event_name: "StopFailure", failure_reason: "Cursor run failed" };
    default: return null;
  }
}

module.exports = { COPILOT_EVENTS, COPILOT_HOOK_EVENTS, CURSOR_EVENTS, normalizeCopilotHook, normalizeCursorHook };
