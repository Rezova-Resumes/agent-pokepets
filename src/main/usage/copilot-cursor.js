"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { parseTimestampMs } = require("./claude");

const CURSOR_USAGE_FILE = "cursor-usage.jsonl";
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 256;

function usageRecord(provider, id, sessionId, timestampMs, model, input, output, read = 0, write = 0) {
  if (!validId(id) || !validId(sessionId)) return null;
  if (!Number.isSafeInteger(timestampMs) || !Number.isFinite(new Date(timestampMs).getTime())) return null;
  if (![input, output, read, write].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  // These providers include cache reads and writes in prompt input and reasoning in output.
  if (read + write > input || !Number.isSafeInteger(input + output) || input + output === 0) return null;
  return {
    provider, sessionId, timestampMs, model: validId(model) ? model : "",
    dedupeKey: `${provider}:${JSON.stringify([sessionId, id])}`,
    totals: { uncachedInputTokens: input - read - write, cachedInputTokens: read, cacheCreationTokens: write, outputTokens: output },
  };
}

function parseCopilotLine(line, sessionId, layout) {
  if (!line.includes(layout === "vscode" ? '"llm_request"' : '"session.usage_record"')) return [];
  let event;
  try { event = JSON.parse(line); } catch { return []; }
  let record;
  if (layout === "vscode" && event?.type === "llm_request" && validId(event.spanId)) {
    const { model, inputTokens, outputTokens, cachedTokens, cacheWriteTokens, cacheCreationTokens } = event.attrs ?? {};
    record = usageRecord("copilot", `vscode:${event.ts}:${event.spanId}`, sessionId, event.ts, model,
      inputTokens, outputTokens, cachedTokens, cacheWriteTokens ?? cacheCreationTokens);
  } else if (layout !== "vscode" && event?.type === "session.usage_record") {
    const { accounting, model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = event.data?.usage ?? {};
    const usageId = accounting?.usageId;
    // Copilot can store an opaque accounting ID hundreds of characters long.
    const id = typeof usageId === "string" && usageId
      ? createHash("sha256").update(usageId).digest("hex")
      : event.id;
    record = usageRecord("copilot", id, accounting?.sourceSessionId ?? sessionId,
      parseTimestampMs(event.timestamp), model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens);
  }
  return record ? [record] : [];
}

function cursorRecord(row) {
  const { generation_id, conversation_id, timestampMs, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens } = row ?? {};
  return usageRecord("cursor", generation_id, conversation_id, timestampMs, model,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens);
}

function appendCursorUsage(dir, payload, timestampMs) {
  if (payload?.hook_event_name !== "stop" || !["completed", "error", "aborted"].includes(payload.status)) return;
  const { generation_id, conversation_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens } = payload;
  const row = { generation_id, conversation_id, timestampMs, model: validId(model) ? model : undefined,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens };
  if (cursorRecord(row)) fs.appendFileSync(path.join(dir, CURSOR_USAGE_FILE), JSON.stringify(row) + "\n", { mode: 0o600 });
}

function parseCursorLine(line) {
  let row;
  try { row = JSON.parse(line); } catch { return []; }
  const record = cursorRecord(row);
  return record ? [record] : [];
}

function vscodeUsageRoots(home, env, platform = process.platform) {
  let data;
  if (platform === "darwin") data = path.join(home, "Library", "Application Support");
  else if (platform === "win32") data = env.APPDATA || path.join(home, "AppData", "Roaming");
  else data = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return ["Code", "Code - Insiders"].map(app => ({
    provider: "copilot", layout: "vscode", dir: path.join(data, app, "User"),
  }));
}

async function directories(dir) {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isDirectory()).map(entry => path.join(dir, entry.name));
}

async function findCopilotFiles({ dir, layout }) {
  if (layout !== "vscode") {
    const out = [];
    for (const session of await directories(dir)) {
      const file = path.join(session, "events.jsonl");
      if ((await fsp.stat(file).catch(() => null))?.isFile()) out.push(file);
    }
    return out;
  }
  const out = [];
  const storage = [path.join(dir, "globalStorage"), ...await directories(path.join(dir, "workspaceStorage"))];
  for (const base of storage) {
    const extensions = (await directories(base)).filter(entry => path.basename(entry).toLowerCase() === "github.copilot-chat");
    for (const extension of extensions) {
      for (const session of await directories(path.join(extension, "debug-logs"))) {
        const files = await fsp.readdir(session, { withFileTypes: true }).catch(() => []);
        for (const entry of files) {
          if (entry.isFile() && (entry.name === "main.jsonl" || /^runSubagent-.+\.jsonl$/.test(entry.name))) {
            out.push(path.join(session, entry.name));
          }
        }
      }
    }
  }
  return out;
}

module.exports = { CURSOR_USAGE_FILE, appendCursorUsage, parseCursorLine, parseCopilotLine, vscodeUsageRoots, findCopilotFiles };
