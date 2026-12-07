"use strict";
// Gemini CLI hooks (~/.gemini/settings.json). Every event carries session_id, cwd and
// hook_event_name; the names differ from Claude Code's, so map them onto the shared events.

const EVENTS = {
  SessionStart: "SessionStart",
  BeforeAgent: "UserPromptSubmit",
  BeforeTool: "PreToolUse",
  AfterTool: "PostToolUse",
  AfterAgent: "Stop",
  SessionEnd: "SessionEnd",
};

/** Translate Gemini CLI's hook payload to the shared session events. */
function normalizeGeminiHook(payload) {
  if (typeof payload?.session_id !== "string" || !payload.session_id) return null;
  const name = payload.hook_event_name;
  // Gemini asks for tool approval through a ToolPermission notification.
  const event = name === "Notification" ? (payload.notification_type === "ToolPermission" ? "PermissionRequest" : null) : EVENTS[name];
  if (!event) return null;
  const out = { ...payload, hook_event_name: event };
  if (event === "Stop" && typeof payload.prompt_response === "string") out.last_assistant_message = payload.prompt_response;
  return out;
}

module.exports = { normalizeGeminiHook };
