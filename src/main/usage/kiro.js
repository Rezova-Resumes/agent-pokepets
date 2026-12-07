"use strict";
// Kiro CLI transcript usage (~/.kiro/sessions/<workspace-hash>/<session-id>/messages.jsonl).
//
// Kiro does not log raw token counts locally, but it emits one `session_metadata`
// (`contextUsage.usagePercentage`) record per LLM API request right after each response.
// `usagePercentage` is stored as float32(tokens / contextWindow * 100), so multiplying by
// the model's context window recovers per-request total tokens to single-token precision.

const fs = require("node:fs");
const path = require("node:path");
const { parseTimestampMs } = require("./claude");

const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const MODEL_NOTE_RE = /The current model is ([^\s<>]+?)\.(?:\s|$)/;

function contextWindowForModel(model) {
  const m = String(model || "").toLowerCase();
  if (m.startsWith("gpt-5.6")) return 986_000;
  if (/^claude-(?:3|sonnet-4|opus-4|haiku-4)/.test(m) && !m.includes("1m")) return 200_000;
  return DEFAULT_CONTEXT_WINDOW;
}

function readSessionModel(messagesPath) {
  try {
    const raw = fs.readFileSync(path.join(path.dirname(messagesPath), "session.json"), "utf8");
    const data = JSON.parse(raw);
    return typeof data?.modelId === "string" ? data.modelId : "";
  } catch {
    return "";
  }
}

function initialKiroState(messagesPath = "") {
  return {
    sessionId: messagesPath ? path.basename(path.dirname(messagesPath)) : "",
    model: messagesPath ? readSessionModel(messagesPath) : "",
  };
}

function parseKiroLine(line, state) {
  const isNote = line.includes('"agent_note"') && line.includes("The current model is ");
  const isContext = line.includes('"contextUsage"');
  if (!isNote && !isContext) return [];

  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return [];
  }
  const payload = record?.payload;
  if (!payload || typeof payload !== "object") return [];

  if (payload.type === "agent_note" && typeof payload.content === "string") {
    const match = MODEL_NOTE_RE.exec(payload.content);
    if (match) state.model = match[1];
    return [];
  }

  if (payload.type !== "session_metadata" || payload.key !== "contextUsage") return [];
  const pct = payload.value?.usagePercentage;
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct <= 0 || pct > 100) return [];

  const timestampMs = parseTimestampMs(record.timestamp);
  if (timestampMs === null) return [];

  const tokens = Math.round((pct / 100) * contextWindowForModel(state.model));
  if (tokens <= 0) return [];

  const dedupeKey = typeof record.id === "string" && record.id ? `kiro:${record.id}` : null;
  return [
    {
      provider: "kiro",
      timestampMs,
      model: state.model || "",
      sessionId: state.sessionId || "",
      totals: {
        uncachedInputTokens: tokens,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
      },
      dedupeKey,
    },
  ];
}

module.exports = { parseKiroLine, initialKiroState, contextWindowForModel };
