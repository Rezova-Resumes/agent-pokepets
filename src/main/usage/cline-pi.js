"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { parseTimestampMs } = require("./claude");

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

const count = value => (value == null ? 0 : value);

function record(provider, sessionId, timestampMs, key, model, input, output, read, write) {
  if (typeof sessionId !== "string" || !sessionId || !key) return null;
  if (!Number.isSafeInteger(timestampMs) || timestampMs <= 0 || !Number.isFinite(new Date(timestampMs).getTime())) return null;
  if (![input, output, read, write].every(value => Number.isSafeInteger(value) && value >= 0)) return null;
  const total = input + output + read + write;
  if (!Number.isSafeInteger(total) || total === 0) return null;
  return {
    provider, sessionId, timestampMs, model: typeof model === "string" ? model : "",
    // Forks and copies keep entry IDs and timestamps, so the key leaves out the session.
    dedupeKey: `${provider}:${key}`,
    totals: { uncachedInputTokens: input, outputTokens: output, cachedInputTokens: read, cacheCreationTokens: write },
  };
}

// ---------- Pi: append-only JSONL under <sessionDir>/--<cwd>--/<time>_<session id>.jsonl ----------

/** The session ID from `<timestamp>_<session id>.jsonl`. */
function piSessionId(file) {
  const name = path.basename(file, ".jsonl");
  const at = name.indexOf("_");
  return at === -1 ? name : name.slice(at + 1);
}

// Pi's `input` excludes cache reads and writes, which it reports separately.
function piUsage(sessionId, entry, usage, timestampMs, model) {
  if (!usage || typeof usage !== "object") return null;
  return record("pi", sessionId, timestampMs, JSON.stringify([entry.id, entry.timestamp]), model,
    count(usage.input), count(usage.output), count(usage.cacheRead), count(usage.cacheWrite));
}

/**
 * Usage from one session line: assistant replies, tool results with nested model calls,
 * standalone usage entries (cache warming) and compaction or branch summaries.
 */
function parsePiLine(line, sessionId) {
  if (!line.includes('"usage"')) return [];
  const entry = parseJson(line);
  if (!entry || typeof entry.id !== "string" || typeof entry.timestamp !== "string") return [];
  const entryMs = parseTimestampMs(entry.timestamp);
  let usage = null;
  if (entry.type === "message") {
    const m = entry.message;
    if (m?.role !== "assistant" && m?.role !== "toolResult") return [];
    if (m.role === "assistant" && m.stopReason === "pending") return [];
    usage = piUsage(sessionId, entry, m.usage, Number.isSafeInteger(m.timestamp) ? m.timestamp : entryMs, m.model);
  } else if (["usage", "compaction", "branch_summary"].includes(entry.type)) {
    usage = piUsage(sessionId, entry, entry.usage, entryMs, entry.model);
  }
  return usage ? [usage] : [];
}

// ---------- Cline: ~/.cline/data/sessions/<id>/<agent>.messages.json, rewritten on each update ----------

async function findClineFiles(dir) {
  const sessions = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const session of sessions.filter(e => e.isDirectory())) {
    const folder = path.join(dir, session.name);
    const files = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const file of files) if (file.isFile() && file.name.endsWith(".messages.json")) out.push(path.join(folder, file.name));
  }
  return out;
}

async function clineFileStamp(file) {
  const st = await fs.stat(file);
  return JSON.stringify([st.ino, st.size, st.mtimeMs]);
}

/**
 * Per-request usage from a Cline transcript. Cline's `inputTokens` includes cache reads and
 * writes (its own cost math subtracts them), so the uncached part is the remainder.
 */
function parseClineMessages(text, file) {
  const data = parseJson(text);
  if (!data || !Array.isArray(data.messages)) return [];
  const sessionId = typeof data.sessionId === "string" && data.sessionId ? data.sessionId : path.basename(path.dirname(file));
  const out = [];
  for (const m of data.messages) {
    if (m?.role !== "assistant" || !m.metrics || typeof m.id !== "string" || !m.id) continue;
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = m.metrics;
    const read = count(cacheReadTokens);
    const write = count(cacheWriteTokens);
    const input = Math.max(0, count(inputTokens) - read - write);
    const usage = record("cline", sessionId, m.ts, JSON.stringify([m.id, m.ts]), m.modelInfo?.id, input, count(outputTokens), read, write);
    if (usage) out.push(usage);
  }
  return out;
}

module.exports = { piSessionId, parsePiLine, findClineFiles, clineFileStamp, parseClineMessages };
