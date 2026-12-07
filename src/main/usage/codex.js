"use strict";
// Codex rollout usage, counted the way T3 Code's usage page counts it
// (T3 server: src/provider/Drivers/codexUsage.ts).
//
// `token_count` events carry per-request usage (`last_token_usage`) plus a running total
// (`total_token_usage`). The cumulative counter validates each delta, which drops the
// repeated events Codex writes, and fork/subagent sessions that replay parent history.
// Parsing is stateful per file, so the state is persisted with the file offset.

const { createHash } = require("node:crypto");
const { parseTimestampMs } = require("./claude");

const FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
];
const FORK_COPY_MAX_GAP_MS = 1000;
const MARKERS = ['"token_count"', '"token_usage_record"', '"turn_context"', '"session_meta"'];

const isCount = (n) => Number.isInteger(n) && n >= 0;

function readUsage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value.input_tokens;
  const output = value.output_tokens;
  if (typeof input !== "number" || typeof output !== "number") return null;
  const usage = {
    input_tokens: input,
    cached_input_tokens: value.cached_input_tokens ?? 0,
    cache_write_input_tokens: value.cache_write_input_tokens ?? 0,
    output_tokens: output,
    reasoning_output_tokens: value.reasoning_output_tokens ?? 0,
    total_tokens: value.total_tokens ?? input + output,
  };
  if (!FIELDS.every((k) => isCount(usage[k]))) return null;
  if (usage.cached_input_tokens + usage.cache_write_input_tokens > usage.input_tokens) return null;
  if (usage.reasoning_output_tokens > usage.output_tokens) return null;
  if (usage.total_tokens < usage.input_tokens + usage.output_tokens) return null;
  return usage;
}

const combine = (a, b, sign) =>
  readUsage(Object.fromEntries(FIELDS.map((k) => [k, (a?.[k] ?? 0) + sign * (b?.[k] ?? 0)])));

function initialState() {
  return {
    model: "",
    sessionId: "",
    lastUsageSignature: null,
    lastCumulativeUsage: null,
    sequenceStartSignature: undefined,
    unreportedRequests: undefined,
    sawSessionMeta: false,
    suppressingForkCopies: false,
    forkCopyAnchorMs: 0,
  };
}

function rebase(state, cumulative) {
  state.lastCumulativeUsage = cumulative;
  delete state.unreportedRequests;
  if (cumulative.input_tokens + cumulative.output_tokens === 0) delete state.sequenceStartSignature;
}

function isForkedSessionMeta(payload) {
  if (typeof payload.forked_from_id === "string") return true;
  return typeof payload.source?.subagent?.thread_spawn?.parent_thread_id === "string";
}

function isForkCopy(state, timestampMs) {
  if (!state.suppressingForkCopies) return false;
  if (timestampMs - state.forkCopyAnchorMs < FORK_COPY_MAX_GAP_MS) {
    state.forkCopyAnchorMs = timestampMs;
    return true;
  }
  state.suppressingForkCopies = false;
  state.lastUsageSignature = null;
  return false;
}

function bridgeUnreported(previous, cumulative, last, pending) {
  if (!previous || !pending?.length) return null;
  const matches = FIELDS.every(
    (k) => cumulative[k] - previous[k] === pending.reduce((sum, r) => sum + r.usage[k], 0),
  );
  if (!matches) return null;
  const final = pending[pending.length - 1];
  const remainder = combine(final.usage, last, -1);
  if (!remainder) return null;
  return [...pending.slice(0, -1), { ...final, usage: remainder }].filter(
    (r) => r.usage.input_tokens + r.usage.output_tokens > 0,
  );
}

function toRecord(state, usage, timestampMs, model) {
  return {
    provider: "codex",
    timestampMs,
    model,
    sessionId: state.sessionId,
    totals: {
      uncachedInputTokens: usage.input_tokens - usage.cached_input_tokens - usage.cache_write_input_tokens,
      cachedInputTokens: usage.cached_input_tokens,
      cacheCreationTokens: usage.cache_write_input_tokens,
      outputTokens: usage.output_tokens,
    },
    dedupeKey: null,
  };
}

function parseCodexLine(line, state) {
  if (!MARKERS.some((m) => line.includes(m))) return [];
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return [];
  }
  const payload = record?.payload;
  if (!payload || typeof payload !== "object") return [];

  if (record.type === "session_meta") {
    if (state.sawSessionMeta) return [];
    state.sawSessionMeta = true;
    const id = payload.id ?? payload.session_id;
    if (typeof id === "string") state.sessionId = id;
    const ts = parseTimestampMs(record.timestamp);
    if (ts !== null && isForkedSessionMeta(payload)) {
      state.suppressingForkCopies = true;
      state.forkCopyAnchorMs = ts;
    }
    return [];
  }
  if (record.type === "turn_context") {
    if (typeof payload.model === "string") state.model = payload.model;
    return [];
  }
  if (record.type === "token_usage_record") {
    const ts = parseTimestampMs(record.timestamp);
    const usage = readUsage(payload.usage);
    if (ts === null || !usage || !state.model) return [];
    if (isForkCopy(state, ts)) return [];
    (state.unreportedRequests ??= []).push({ timestampMs: ts, model: state.model, usage });
    return [];
  }
  if (payload.type !== "token_count") return [];
  const info = payload.info;
  if (!info || typeof info !== "object") return [];
  const ts = parseTimestampMs(record.timestamp);
  if (ts === null || !state.model) return [];

  const last = readUsage(info.last_token_usage);
  const hasCumulative = info.total_token_usage !== undefined && info.total_token_usage !== null;
  const cumulative = hasCumulative ? readUsage(info.total_token_usage) : null;

  if (isForkCopy(state, ts)) {
    const signature = last ? JSON.stringify(last) : null;
    if (cumulative) rebase(state, cumulative);
    else if (!hasCumulative && last && signature !== state.lastUsageSignature) {
      state.lastCumulativeUsage = combine(state.lastCumulativeUsage, last, 1);
    }
    state.lastUsageSignature = signature;
    return [];
  }

  const previous = state.lastCumulativeUsage;
  const pending = state.unreportedRequests;
  if (cumulative) rebase(state, cumulative);
  if (!last || (hasCumulative && !cumulative)) return [];
  if (last.input_tokens + last.output_tokens === 0) {
    state.lastUsageSignature = null;
    return [];
  }
  if (cumulative && previous && FIELDS.every((k) => cumulative[k] === previous[k])) return [];
  if (last.total_tokens !== last.input_tokens + last.output_tokens) return [];

  const signature = JSON.stringify(last);
  let unreported = [];
  if (cumulative) {
    const restarted = FIELDS.every((k) => cumulative[k] === last[k]);
    const sequenceStart = JSON.stringify([ts, last]);
    if (restarted && sequenceStart === state.sequenceStartSignature) {
      state.lastCumulativeUsage = previous;
      return [];
    }
    const reconciled =
      previous === null
        ? combine(cumulative, last, -1) !== null
        : FIELDS.every((k) => cumulative[k] - previous[k] === last[k]);
    if (!restarted && !reconciled) {
      const bridged = bridgeUnreported(previous, cumulative, last, pending);
      if (!bridged) return [];
      unreported = bridged;
    }
    if (restarted) state.sequenceStartSignature = sequenceStart;
  } else {
    if (signature === state.lastUsageSignature) return [];
    const advanced = combine(previous, last, 1);
    if (!advanced) return [];
    state.lastCumulativeUsage = advanced;
  }
  state.lastUsageSignature = signature;
  const records = [
    ...unreported.map((r) => toRecord(state, r.usage, r.timestampMs, r.model)),
    toRecord(state, last, ts, state.model),
  ];
  if (state.sessionId) {
    // Include the cumulative counter and bridge position to distinguish requests that
    // share a timestamp and token counts within a single session.
    const eventId = createHash("sha256")
      .update(JSON.stringify([state.sessionId, ts, last, cumulative]))
      .digest("base64url");
    for (const [index, record] of records.entries()) record.dedupeKey = `codex:${eventId}:${index}`;
  }
  return records;
}

module.exports = { parseCodexLine, initialState };
