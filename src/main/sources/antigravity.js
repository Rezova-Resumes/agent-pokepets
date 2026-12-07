"use strict";

const { usageLimitReason } = require("./usage-limit");

const BUNDLE_ID = "com.google.antigravity";
const CONVERSATION_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const FAILED_STOPS = new Set([
  "ERROR",
  "MAX_INVOCATIONS",
  "MAX_FORCED_INVOCATIONS",
  "MAX_TOKEN_BUDGET_EXCEEDED",
  "QUOTA_EXCEEDED",
  "USAGE_LIMIT_EXCEEDED",
  "RATE_LIMIT_EXCEEDED",
]);
const COMPLETED_STOPS = new Set(["NO_TOOL_CALL", "TERMINAL_STEP_TYPE", "INJECTED_RESPONSE"]);

/** Translate the documented camelCase hook payload to the shared session events. */
function normalizeAntigravityHook(payload) {
  if (typeof payload?.conversationId !== "string" || !CONVERSATION_ID.test(payload.conversationId)) return null;
  const event = {
    session_id: payload.conversationId,
    cwd: payload.cwd || payload.workspacePaths?.[0],
    prompt: payload.lastUserInput,
    cli: typeof payload.transcriptPath === "string" && payload.transcriptPath.includes("/antigravity-cli/brain/"),
  };
  switch (payload.hookEventName) {
    case "SessionStart":
      return { ...event, hook_event_name: "SessionStart" };
    case "PreInvocation":
      return { ...event, hook_event_name: payload.invocationNum === 0 ? "UserPromptSubmit" : "PreInvocation" };
    case "PreToolUse":
    case "PostToolUse":
      if (payload.toolCall?.name !== "ask_question" ||
          typeof payload.toolCall.id !== "string" || !payload.toolCall.id) return null;
      return {
        ...event,
        hook_event_name: payload.hookEventName === "PreToolUse" ? "PermissionRequest" : "PostToolUse",
        tool_use_id: payload.toolCall.id,
        tool_name: payload.toolCall.name,
      };
    case "Stop":
      if (payload.terminationReason === "USER_CANCELED") return { ...event, hook_event_name: "Interrupt" };
      if (FAILED_STOPS.has(payload.terminationReason)) {
        const reason = usageLimitReason({ code: payload.terminationReason, message: payload.error });
        return {
          ...event,
          hook_event_name: "StopFailure",
          termination_reason: payload.terminationReason,
          ...(reason ? { failure_reason: reason } : {}),
        };
      }
      if (payload.fullyIdle === false) return { ...event, hook_event_name: "PreInvocation" };
      if (payload.fullyIdle === true && COMPLETED_STOPS.has(payload.terminationReason)) {
        return { ...event, hook_event_name: "Stop" };
      }
      return { ...event, hook_event_name: "Interrupt" };
    default:
      return null;
  }
}

module.exports = { BUNDLE_ID, normalizeAntigravityHook };
