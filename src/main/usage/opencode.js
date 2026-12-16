"use strict";

// The plugin writes a minimal ledger for both OpenCode event formats. OpenCode
// reports reasoning and cached tokens separately from uncached input and text.
function parseOpenCodeLine(line) {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return [];
  }
  const { id, sessionId, timestampMs, input, output, reasoning = 0, read = 0, write = 0 } = row ?? {};
  if (typeof id !== "string" || !id || typeof sessionId !== "string" || !sessionId) return [];
  if (!Number.isSafeInteger(timestampMs) || !Number.isFinite(new Date(timestampMs).getTime())) return [];
  if (![input, output, reasoning, read, write].every(n => Number.isSafeInteger(n) && n >= 0)) return [];
  const total = input + output + reasoning + read + write;
  if (!Number.isSafeInteger(total) || !total) return [];
  return [{
    provider: "opencode", timestampMs, sessionId, model: "", dedupeKey: `opencode:${sessionId}:${id}`,
    totals: { uncachedInputTokens: input, cachedInputTokens: read, cacheCreationTokens: write, outputTokens: output + reasoning },
  }];
}

module.exports = { parseOpenCodeLine };
