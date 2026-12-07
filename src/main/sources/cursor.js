"use strict";
// Cursor agent hooks (~/.cursor/hooks.json). Cursor also runs Claude Code's user hooks with
// these same lowercase payloads, so the hook server drops Claude-labeled events that carry
// `cursor_version` and keeps only the ones from our own Cursor hook.

const STOP_EVENTS = { completed: "Stop", aborted: "Interrupt", error: "StopFailure" };

/** Translate Cursor's hook payload to the shared session events. */
function normalizeCursorHook(payload) {
  const sessionId = payload?.conversation_id || payload?.session_id;
  if (typeof sessionId !== "string" || !sessionId) return null;
  // Tool calls made inside a subagent would otherwise drive the parent card.
  if (payload.parent_tool_call_id) return null;
  const event = {
    session_id: sessionId,
    turn_id: payload.generation_id || undefined,
    cwd: payload.cwd || payload.workspace_roots?.[0],
  };
  switch (payload.hook_event_name) {
    case "sessionStart":
      return { ...event, hook_event_name: "SessionStart" };
    case "beforeSubmitPrompt":
      return { ...event, hook_event_name: "UserPromptSubmit", prompt: payload.prompt };
    case "preToolUse":
    case "postToolUse":
    case "postToolUseFailure":
      return {
        ...event,
        hook_event_name: payload.hook_event_name[0].toUpperCase() + payload.hook_event_name.slice(1),
        tool_name: payload.tool_name,
        tool_input: payload.tool_input,
        tool_use_id: payload.tool_use_id,
      };
    case "stop":
      return { ...event, hook_event_name: STOP_EVENTS[payload.status] ?? "Stop" };
    case "sessionEnd":
      return { ...event, hook_event_name: "SessionEnd" };
    default:
      return null;
  }
}

module.exports = { normalizeCursorHook };
