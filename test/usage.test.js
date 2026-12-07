"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseClaudeLine } = require("../src/main/usage/claude");
const { parseCodexLine, initialState } = require("../src/main/usage/codex");
const { parseAntigravityLine, sessionIdFromPath } = require("../src/main/usage/antigravity");
const { parseKiroLine, initialKiroState, contextWindowForModel } = require("../src/main/usage/kiro");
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
function antigravityLine(ts, stepIndex, tokens, extra = {}) {
  return JSON.stringify({
    step_index: stepIndex,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: iso(ts),
    input_tokens: tokens.input ?? 0,
    cache_read_tokens: tokens.cacheRead ?? 0,
    output_tokens: tokens.output ?? 0,
    ...extra,
  });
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

test("Antigravity: parses PLANNER_RESPONSE token fields, handles optional model, and ignores non-terminal/other lines", () => {
  assert.equal(sessionIdFromPath("/home/.gemini/antigravity/brain/conv-123/.system_generated/logs/transcript.jsonl"), "conv-123");
  assert.equal(sessionIdFromPath("/home/.gemini/antigravity/brain/subagent32hex/transcript.jsonl"), "subagent32hex");

  const [r] = parseAntigravityLine(antigravityLine(2000, 3, { input: 2160, cacheRead: 16053, output: 185 }, { model: "gemini-4-neon" }), "conv-123");
  assert.equal(r.provider, "antigravity");
  assert.equal(r.sessionId, "conv-123");
  assert.equal(r.model, "gemini-4-neon");
  assert.equal(r.dedupeKey, "antigravity:conv-123:3");
  assert.deepEqual(r.totals, { uncachedInputTokens: 2160, cachedInputTokens: 16053, cacheCreationTokens: 0, outputTokens: 185 });

  // Model is optional in Antigravity transcripts.
  const [noModel] = parseAntigravityLine(antigravityLine(2000, 5, { input: 100, output: 20 }), "conv-123");
  assert.equal(noModel.model, "");
  assert.equal(noModel.totals.uncachedInputTokens, 100);

  // Skip RUNNING, non-planner, and zero-token lines.
  assert.deepEqual(parseAntigravityLine(antigravityLine(2000, 7, { input: 100 }, { status: "RUNNING" }), "conv-123"), []);
  assert.deepEqual(parseAntigravityLine(JSON.stringify({ type: "USER_INPUT", created_at: iso(2000), input_tokens: 10 }), "conv-123"), []);
  assert.deepEqual(parseAntigravityLine(antigravityLine(2000, 9, { input: 0, cacheRead: 0, output: 0 }), "conv-123"), []);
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

test("tracker: Antigravity scans desktop & t3-acp brain transcripts, skips transcript_full.jsonl and worktrees", async (t) => {
  const installedAt = Date.now() - 2000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-agy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const brainDir = path.join(dir, "brain");
  const t3AgyDir = path.join(dir, "t3-antigravity");

  const desktopLogs = path.join(brainDir, "conv-desktop", ".system_generated", "logs");
  fs.mkdirSync(desktopLogs, { recursive: true });
  const line1 = antigravityLine(installedAt + 10, 1, { input: 1000, cacheRead: 2000, output: 100 });
  const oldLine = antigravityLine(installedAt - 5000, 0, { input: 9999, output: 1 });
  fs.writeFileSync(path.join(desktopLogs, "transcript.jsonl"), [oldLine, line1, line1].join("\n") + "\n");
  // Sibling transcript_full.jsonl must be ignored.
  fs.writeFileSync(path.join(desktopLogs, "transcript_full.jsonl"), line1 + "\n");

  const t3Logs = path.join(t3AgyDir, "accthash", "antigravity-acp", "brain", "subagenthex123", ".system_generated", "logs");
  fs.mkdirSync(t3Logs, { recursive: true });
  const line2 = antigravityLine(installedAt + 20, 1, { input: 500, cacheRead: 0, output: 50 });
  fs.writeFileSync(path.join(t3Logs, "transcript.jsonl"), line2 + "\n");
  // Any transcript.jsonl inside worktrees must be ignored.
  const worktreeDir = path.join(t3AgyDir, "accthash", "antigravity-acp", "worktrees", "repo");
  fs.mkdirSync(worktreeDir, { recursive: true });
  fs.writeFileSync(path.join(worktreeDir, "transcript.jsonl"), antigravityLine(installedAt + 30, 1, { input: 77777 }) + "\n");

  const store = new JsonStore(path.join(dir, "usage.json"), { installedAt });
  const tracker = new UsageTracker(store, {
    roots: [
      { provider: "antigravity", dir: brainDir },
      { provider: "antigravity", dir: t3AgyDir, layout: "t3-acp" },
    ],
  });

  await tracker.scan();
  assert.equal(store.data.totals.lifetime, 3100 + 550);
  assert.equal(store.data.totals.byProvider.antigravity, 3650);

  // Appending a new step increments only the new step.
  fs.appendFileSync(path.join(t3Logs, "transcript.jsonl"), antigravityLine(installedAt + 40, 3, { input: 200, cacheRead: 300, output: 25 }) + "\n");
  await tracker.scan();
  assert.equal(store.data.totals.byProvider.antigravity, 3650 + 525);
});

function kiroNote(ts, model) {
  return JSON.stringify({
    id: `note_${ts}`,
    timestamp: iso(ts),
    payload: { type: "agent_note", content: `<session_context>\nThe current model is ${model}.\n</session_context>` },
  });
}
function kiroCtx(ts, id, pct) {
  return JSON.stringify({
    id,
    timestamp: iso(ts),
    payload: { type: "session_metadata", key: "contextUsage", value: { usagePercentage: pct }, executionId: "exec1" },
  });
}

test("Kiro: converts per-request contextUsage percentage using model context window", () => {
  assert.equal(contextWindowForModel("claude-opus-5.5"), 1_000_000);
  assert.equal(contextWindowForModel("auto"), 1_000_000);
  assert.equal(contextWindowForModel("gpt-5.6-sol"), 986_000);
  assert.equal(contextWindowForModel("claude-sonnet-4"), 200_000);

  const st = initialKiroState();
  assert.deepEqual(parseKiroLine(kiroNote(1000, "claude-sonnet-5.5"), st), []);
  assert.equal(st.model, "claude-sonnet-5.5");

  // float32(18086 / 1_000_000 * 100)
  const [r1] = parseKiroLine(kiroCtx(2000, "evt-1", Math.fround(18086 / 10000)), st);
  assert.equal(r1.provider, "kiro");
  assert.equal(r1.model, "claude-sonnet-5.5");
  assert.equal(r1.dedupeKey, "kiro:evt-1");
  assert.equal(r1.totals.uncachedInputTokens, 18086);

  // Model switch mid-session to gpt-5.6-sol (986K window)
  parseKiroLine(kiroNote(3000, "gpt-5.6-sol"), st);
  const [r2] = parseKiroLine(kiroCtx(4000, "evt-2", Math.fround((8678 / 986000) * 100)), st);
  assert.equal(r2.totals.uncachedInputTokens, 8678);

  // Non-context metadata and invalid percentages are ignored.
  assert.deepEqual(parseKiroLine(JSON.stringify({ id: "x", timestamp: iso(5000), payload: { type: "session_metadata", key: "creditSplit", value: { main: 1 } } }), st), []);
  assert.deepEqual(parseKiroLine(kiroCtx(5000, "evt-3", 0), st), []);
});

test("tracker: Kiro reads <workspace>/<session>/messages.jsonl, seeds model from session.json, and ignores snapshots", async (t) => {
  const installedAt = Date.now() - 2000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-kiro-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sessDir = path.join(dir, "wshash", "sess_abc");
  const snapDir = path.join(sessDir, "snapshots", "snap1");
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, "session.json"), JSON.stringify({ id: "sess_abc", modelId: "gpt-5.6-sol" }));

  const messagesFile = path.join(sessDir, "messages.jsonl");
  const oldEvt = kiroCtx(installedAt - 5000, "evt-old", 1.0);
  const evt1 = kiroCtx(installedAt + 10, "evt-1", Math.fround((10000 / 986000) * 100));
  fs.writeFileSync(messagesFile, [oldEvt, evt1, evt1].join("\n") + "\n");
  // Any jsonl inside snapshots must be ignored.
  fs.writeFileSync(path.join(snapDir, "messages.jsonl"), kiroCtx(installedAt + 20, "evt-snap", 50.0) + "\n");

  const store = new JsonStore(path.join(dir, "usage.json"), { installedAt });
  const tracker = new UsageTracker(store, { roots: [{ provider: "kiro", dir }] });

  await tracker.scan();
  assert.equal(store.data.totals.lifetime, 10000);
  assert.equal(store.data.totals.byProvider.kiro, 10000);

  // Switching model via agent_note + appending a new request credits only the new request.
  fs.appendFileSync(
    messagesFile,
    [kiroNote(installedAt + 30, "claude-opus-5.5"), kiroCtx(installedAt + 40, "evt-2", 2.0928)].join("\n") + "\n",
  );
  await tracker.scan();
  assert.equal(store.data.totals.byProvider.kiro, 10000 + 20928);
});
