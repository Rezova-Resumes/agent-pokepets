"use strict";
// Antigravity transcript usage (Antigravity desktop, CLI, and T3 Code's antigravity-acp).
//
// Each conversation writes `.system_generated/logs/transcript.jsonl` (plus a sibling
// `transcript_full.jsonl` that must be ignored to avoid double-counting). Every completed
// `PLANNER_RESPONSE` line carries `input_tokens` (uncached), `cache_read_tokens`, and
// `output_tokens`, keyed by `step_index`.

const path = require("node:path");
const { parseTimestampMs, tokenCount } = require("./claude");

/** Extract the conversation/subagent id from `.../<id>/.system_generated/logs/transcript.jsonl`. */
function sessionIdFromPath(filePath) {
  const logsDir = path.dirname(filePath);
  const sysDir = path.dirname(logsDir);
  if (path.basename(logsDir) === "logs" && path.basename(sysDir) === ".system_generated") {
    return path.basename(path.dirname(sysDir));
  }
  return path.basename(logsDir);
}

function parseAntigravityLine(line, sessionId = "") {
  if (!line.includes('"PLANNER_RESPONSE"') || !line.includes('_tokens"')) return [];
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return [];
  }
  if (!record || typeof record !== "object" || record.type !== "PLANNER_RESPONSE") return [];
  if (record.status === "RUNNING") return [];
  const timestampMs = parseTimestampMs(record.created_at);
  if (timestampMs === null) return [];

  const totals = {
    uncachedInputTokens: tokenCount(record.input_tokens),
    cachedInputTokens: tokenCount(record.cache_read_tokens),
    cacheCreationTokens: tokenCount(record.cache_creation_tokens),
    outputTokens: tokenCount(record.output_tokens),
  };
  if (
    totals.uncachedInputTokens +
      totals.cachedInputTokens +
      totals.cacheCreationTokens +
      totals.outputTokens <=
    0
  ) {
    return [];
  }

  const model = typeof record.model === "string" ? record.model : "";
  const dedupeKey =
    sessionId && Number.isInteger(record.step_index) && record.step_index >= 0
      ? `antigravity:${sessionId}:${record.step_index}`
      : null;

  return [
    {
      provider: "antigravity",
      timestampMs,
      model,
      sessionId,
      totals,
      dedupeKey,
    },
  ];
}

module.exports = { parseAntigravityLine, sessionIdFromPath };
