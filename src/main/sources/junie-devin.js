"use strict";

const COMMON_EVENTS = ["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"];
const JUNIE_EVENTS = [...COMMON_EVENTS, "StopFailure"];
const DEVIN_EVENTS = [...COMMON_EVENTS];

function normalizeJunieDevinHook(agent, payload, env) {
  if (!(agent === "junie" ? JUNIE_EVENTS : DEVIN_EVENTS).includes(payload?.hook_event_name) || payload.agent_id) return null;
  if (agent === "junie") {
    return {
      ...payload,
      session_id: payload.session_id || env.agentSession,
      cwd: payload.cwd || payload.project_path || env.agentCwd,
      message: payload.error_details ?? payload.message,
    };
  }
  return { ...payload, cwd: payload.cwd || env.agentCwd, turn_id: payload.prompt_id };
}

module.exports = { JUNIE_EVENTS, DEVIN_EVENTS, normalizeJunieDevinHook };
