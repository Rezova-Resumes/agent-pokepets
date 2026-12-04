"use strict";
// Claude Code transcript usage, counted the way T3 Code's usage page counts it
// (T3 server: src/provider/Drivers/claudeUsage.ts).
//
// Claude writes one transcript line per assistant *content block*, and every one repeats the
// parent message's full `usage` object. Records carry a dedupe key (message id + request id);
// the caller keeps the first occurrence across all files.

const SYNTHETIC_MODEL = "<synthetic>";

function tokenCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function parseTimestampMs(value) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function parseClaudeLine(line) {
  if (!line.includes('"usage"')) return [];
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return [];
  }
  if (!record || typeof record !== "object" || record.type !== "assistant") return [];
  const message = record.message;
  if (!message || typeof message !== "object") return [];
  const usage = message.usage;
  if (!usage || typeof usage !== "object") return [];
  const timestampMs = parseTimestampMs(record.timestamp);
  if (timestampMs === null) return [];
  const model = typeof message.model === "string" ? message.model : "";
  if (model.length === 0 || model === SYNTHETIC_MODEL) return [];

  const messageId = typeof message.id === "string" ? message.id : null;
  const requestId = typeof record.requestId === "string" ? record.requestId : null;
  const dedupeKey = messageId === null && requestId === null ? null : `${messageId ?? ""}:${requestId ?? ""}`;
  const sessionId = typeof record.sessionId === "string" ? record.sessionId : "";

  const records = [
    {
      provider: "claude",
      timestampMs,
      model,
      sessionId,
      totals: {
        uncachedInputTokens: tokenCount(usage.input_tokens),
        cachedInputTokens: tokenCount(usage.cache_read_input_tokens),
        cacheCreationTokens: tokenCount(usage.cache_creation_input_tokens),
        outputTokens: tokenCount(usage.output_tokens),
      },
      dedupeKey,
    },
  ];

  // Advisor sub-requests are billed separately and listed under usage.iterations.
  const iterations = Array.isArray(usage.iterations) ? usage.iterations : [];
  iterations.forEach((advisor, index) => {
    if (!advisor || typeof advisor !== "object" || advisor.type !== "advisor_message") return;
    const advisorModel = typeof advisor.model === "string" ? advisor.model : "";
    if (advisorModel.length === 0 || advisorModel === SYNTHETIC_MODEL) return;
    records.push({
      provider: "claude",
      timestampMs,
      model: advisorModel,
      sessionId,
      totals: {
        uncachedInputTokens: tokenCount(advisor.input_tokens),
        cachedInputTokens: tokenCount(advisor.cache_read_input_tokens),
        cacheCreationTokens: tokenCount(advisor.cache_creation_input_tokens),
        outputTokens: tokenCount(advisor.output_tokens),
      },
      dedupeKey: dedupeKey === null ? null : `${dedupeKey}:advisor:${index}`,
    });
  });
  return records;
}

module.exports = { parseClaudeLine, parseTimestampMs, tokenCount };
