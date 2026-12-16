"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { parseTimestampMs } = require("./claude");
const { readSqlite } = require("../sources/sqlite");

function parseJson(line) {
  try { return JSON.parse(line); } catch { return null; }
}

async function isFile(file) {
  return (await fs.stat(file).catch(() => null))?.isFile() === true;
}

async function findSessionLogs(dir, filename) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = await Promise.all(entries.filter(e => e.isDirectory()).map(async e => {
    const file = path.join(dir, e.name, filename);
    return await isFile(file) ? file : null;
  }));
  return files.filter(Boolean);
}

async function findJunieDevinFiles({ provider, dir }) {
  if (provider === "junie") return findSessionLogs(dir, "events.jsonl");
  const files = await findSessionLogs(path.join(dir, "sessions"), "log.jsonl");
  const db = path.join(dir, "sessions.db");
  if (await isFile(db)) files.push(db);
  return files;
}

function record(provider, sessionId, timestampMs, id, model, input, output, read, write) {
  if (typeof sessionId !== "string" || !sessionId || !id) return null;
  if (!Number.isSafeInteger(timestampMs) || timestampMs <= 0 || !Number.isFinite(new Date(timestampMs).getTime())) return null;
  if (![input, output, read, write].every(value => Number.isSafeInteger(value) && value >= 0)) return null;
  const total = input + output + read + write;
  if (!Number.isSafeInteger(total) || total === 0) return null;
  return {
    provider, sessionId, timestampMs, model: typeof model === "string" ? model : "",
    dedupeKey: `${provider}:${JSON.stringify([sessionId, id])}`,
    totals: { uncachedInputTokens: input, outputTokens: output, cachedInputTokens: read, cacheCreationTokens: write },
  };
}

function parseJunieLine(line, sessionId) {
  if (!line.includes('"LlmResponseMetadataEvent"')) return [];
  const row = parseJson(line);
  const event = row?.event?.agentEvent;
  if (event?.kind !== "LlmResponseMetadataEvent" || !Array.isArray(event.modelUsage)) return [];
  const out = [];
  for (const [index, usage] of event.modelUsage.entries()) {
    const { model, inputTokens = 0, outputTokens = 0, cacheInputTokens = 0, cacheCreateTokens = 0 } = usage ?? {};
    // Junie events can replay. Multiple model rows in one event get their own identity.
    const name = typeof model === "string" ? model.slice(0, 200) : "";
    const id = JSON.stringify([row.timestampMs, index, name, inputTokens, outputTokens, cacheInputTokens, cacheCreateTokens]);
    const parsed = record("junie", sessionId, row.timestampMs, id, name, inputTokens, outputTokens, cacheInputTokens, cacheCreateTokens);
    if (parsed) out.push(parsed);
  }
  return out;
}

function devinTimestamp(value) {
  if (typeof value === "number") return Math.round(value < 1e12 ? value * 1000 : value);
  return parseTimestampMs(value);
}

function devinRecord(sessionId, nodeId, timestamp, requestId, model, input, output, read, write) {
  const id = typeof requestId === "string" && requestId
    ? `request:${requestId}`
    : Number.isSafeInteger(nodeId) ? `node:${nodeId}` : null;
  return record("devin", sessionId, devinTimestamp(timestamp), id, model, input ?? 0, output ?? 0, read ?? 0, write ?? 0);
}

function parseDevinLine(line, sessionId) {
  if (!line.includes('"metrics"')) return [];
  const row = parseJson(line);
  const message = row?.node?.message;
  if (row?.kind !== "node" || message?.role !== "assistant" || !message.metadata?.metrics) return [];
  const { request_id, generation_model, created_at, metrics } = message.metadata;
  const usage = devinRecord(sessionId, row.node.id, devinTimestamp(created_at) ? created_at : row.at, request_id, generation_model,
    metrics.input_tokens, metrics.output_tokens, metrics.cache_read_tokens, metrics.cache_creation_tokens);
  return usage ? [usage] : [];
}

async function devinDbStamp(file) {
  const parts = await Promise.all([file, file + "-wal"].map(async name => {
    const stat = await fs.stat(name).catch(err => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    return stat ? [stat.ino, stat.size, stat.mtimeMs] : null;
  }));
  return JSON.stringify(parts);
}

// One integer beyond JavaScript's safe range would make the whole read throw, so such values
// become NULL for that row only.
const safe = (expr, name) =>
  `CASE WHEN typeof(${expr}) = 'integer' AND NOT (${expr} BETWEEN -9007199254740991 AND 9007199254740991) THEN NULL ELSE ${expr} END AS ${name}`;

// Select usage fields only. The database can also contain prompts and tool output.
function readDevinUsageDb(file) {
  const rows = readSqlite(file, `
    WITH messages AS (
      SELECT session_id, node_id, created_at,
        CASE WHEN json_valid(chat_message) THEN chat_message END AS message
      FROM message_nodes
    )
    SELECT ${[
      ["session_id", "session_id"], ["node_id", "node_id"], ["created_at", "created_at"],
      ["json_extract(message, '$.metadata.created_at')", "completed"],
      ["json_extract(message, '$.metadata.request_id')", "request"],
      ["json_extract(message, '$.metadata.generation_model')", "model"],
      ["json_extract(message, '$.metadata.metrics.input_tokens')", "input"],
      ["json_extract(message, '$.metadata.metrics.output_tokens')", "output"],
      ["json_extract(message, '$.metadata.metrics.cache_read_tokens')", "cache_read"],
      ["json_extract(message, '$.metadata.metrics.cache_creation_tokens')", "cache_write"],
    ].map(([expr, name]) => safe(expr, name)).join(",\n      ")}
    FROM messages
    WHERE json_extract(message, '$.role') = 'assistant'
      AND json_type(message, '$.metadata.metrics') = 'object'
  `);
  return rows.flatMap(row => {
    const usage = devinRecord(row.session_id, row.node_id, devinTimestamp(row.completed) ? row.completed : row.created_at,
      row.request, row.model, row.input, row.output, row.cache_read, row.cache_write);
    return usage ? [usage] : [];
  });
}

module.exports = { findJunieDevinFiles, parseJunieLine, parseDevinLine, devinDbStamp, readDevinUsageDb };
