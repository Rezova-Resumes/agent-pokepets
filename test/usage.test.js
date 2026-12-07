"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseClaudeLine } = require("../src/main/usage/claude");
const { parseCodexLine, initialState } = require("../src/main/usage/codex");
const { UsageTracker } = require("../src/main/usage/tracker");
const { JsonStore } = require("../src/main/store");

const iso = (ms) => new Date(ms).toISOString();

function claudeLine(ts, id, usage) {
  return JSON.stringify({ type: "assistant", timestamp: iso(ts), requestId: `req_${id}`, sessionId: "s1", message: { id: `msg_${id}`, model: "claude-x", usage } });
}
function codexLines(ts, model = "gpt-x") {
  return {
    meta: JSON.stringify({ type: "session_meta", timestamp: iso(ts), payload: { id: "c1" } }),
    ctx: JSON.stringify({ type: "turn_context", timestamp: iso(ts), payload: { model, turn_id: "t1" } }),
    count: (t, last, total) => JSON.stringify({ type: "event_msg", timestamp: iso(t), payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: total } } }),
  };
}
const u = (input, cached, output) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output });

test("Claude record totals use T3's fields", () => {
  const [r] = parseClaudeLine(claudeLine(1000, "a", { input_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 40, output_tokens: 7 }));
  assert.deepEqual(r.totals, { uncachedInputTokens: 10, cachedInputTokens: 500, cacheCreationTokens: 40, outputTokens: 7 });
  assert.equal(r.dedupeKey, "msg_a:req_a");
  assert.deepEqual(parseClaudeLine(JSON.stringify({ type: "user", message: { usage: {} } })), []);
});

test("Codex: repeated token_count events are counted once; uncached = input - cached", () => {
  const st = initialState();
  const l = codexLines(1000);
  parseCodexLine(l.meta, st);
  parseCodexLine(l.ctx, st);
  const a = parseCodexLine(l.count(2000, u(100, 60, 5), u(100, 60, 5)), st);
  const dup = parseCodexLine(l.count(2001, u(100, 60, 5), u(100, 60, 5)), st);
  const b = parseCodexLine(l.count(3000, u(200, 150, 9), u(300, 210, 14)), st);
  assert.equal(a.length, 1);
  assert.equal(a[0].totals.uncachedInputTokens, 40);
  assert.equal(dup.length, 0);
  assert.equal(b.length, 1);
  assert.equal(b[0].totals.cachedInputTokens, 150);
});

test("Codex: forked sessions skip the replayed parent burst", () => {
  const st = initialState();
  parseCodexLine(JSON.stringify({ type: "session_meta", timestamp: iso(1000), payload: { id: "c2", forked_from_id: "c1" } }), st);
  const l = codexLines(1000);
  parseCodexLine(l.ctx, st);
  assert.equal(parseCodexLine(l.count(1010, u(50, 0, 5), u(50, 0, 5)), st).length, 0);
  assert.equal(parseCodexLine(l.count(9000, u(20, 0, 2), u(70, 0, 7)), st).length, 1);
});

function tmpTracker(installedAt) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-"));
  const claudeDir = path.join(dir, "claude");
  const codexDir = path.join(dir, "codex");
  fs.mkdirSync(claudeDir);
  fs.mkdirSync(codexDir);
  const store = new JsonStore(path.join(dir, "usage.json"), { installedAt });
  const tracker = new UsageTracker(store, { roots: [{ provider: "claude", dir: claudeDir }, { provider: "codex", dir: codexDir }] });
  return { dir, claudeDir, codexDir, store, tracker };
}

test("tracker: starts fresh, dedupes Claude content blocks, and resumes by offset", async () => {
  // In the past, so the file written below is newer than the install even with a coarse
  // filesystem clock (Linux can stamp mtimes a few ms behind Date.now()).
  const installedAt = Date.now() - 2000;
  const { claudeDir, store, tracker } = tmpTracker(installedAt);
  const file = path.join(claudeDir, "s.jsonl");
  const usage = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 5 };
  fs.writeFileSync(file, [claudeLine(installedAt - 5000, "old", usage), claudeLine(installedAt + 10, "a", usage), claudeLine(installedAt + 10, "a", usage)].join("\n") + "\n");
  await tracker.scan();
  assert.equal(store.data.totals.lifetime, 115);

  // A partial line is held until it is complete.
  fs.appendFileSync(file, claudeLine(installedAt + 20, "b", usage).slice(0, 30));
  await tracker.scan();
  assert.equal(store.data.totals.lifetime, 115);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/[^\n]*$/, claudeLine(installedAt + 20, "b", usage) + "\n"));
  await tracker.scan();
  assert.equal(store.data.totals.lifetime, 230);

  // Restart: a new tracker on the same store credits nothing twice.
  const again = new UsageTracker(store, { roots: tracker.roots });
  await again.scan();
  assert.equal(store.data.totals.lifetime, 230);
});

test("tracker: old files are dormant; when resumed, only post-install usage counts", async () => {
  const installedAt = Date.now();
  const { codexDir, store, tracker } = tmpTracker(installedAt);
  const file = path.join(codexDir, "rollout.jsonl");
  const l = codexLines(installedAt - 60_000);
  fs.writeFileSync(file, [l.meta, l.ctx, l.count(installedAt - 50_000, u(1000, 0, 10), u(1000, 0, 10))].join("\n") + "\n");
  const past = new Date(installedAt - 3600_000);
  fs.utimesSync(file, past, past);
  await tracker.scan();
  assert.equal(store.data.totals.lifetime, 0);
  assert.equal(store.data.files[file].dormant, true);

  fs.appendFileSync(file, l.count(installedAt + 1000, u(300, 200, 20), u(1300, 200, 30)) + "\n");
  await tracker.scan();
  assert.equal(store.data.totals.lifetime, 320);
});
