"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { parseClaudeLine } = require("../src/main/usage/claude");
const { parseCodexLine, initialState } = require("../src/main/usage/codex");
const { parseAntigravityLine, sessionIdFromPath } = require("../src/main/usage/antigravity");
const { parseKiroLine, initialKiroState, contextWindowForModel } = require("../src/main/usage/kiro");
const { parseCopilotLine, vscodeUsageRoots } = require("../src/main/usage/copilot-cursor");
const { junieHome, devinPaths, clinePaths, piPaths } = require("../src/main/agent-paths");
const { UsageTracker, localDay } = require("../src/main/usage/tracker");
const { saveGameCredit } = require("../src/main/usage/credit");
const { JsonStore } = require("../src/main/store");
const game = require("../src/main/game");
const pokedex = require("../data/pokedex.json");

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

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const gameContext = { pokedex, settings: { tokensPerXp: 100, encounterEvery: 10_000 }, rng: () => 0.7 };

function openTracker(dir, options = {}) {
  const store = new JsonStore(path.join(dir, "usage.json"), {});
  const gameStore = new JsonStore(path.join(dir, "game.json"), game.initialState());
  const events = [];
  const errors = [];
  const tracker = new UsageTracker(store, {
    ...options,
    applyCredit: (credit) => {
      const applied = saveGameCredit(gameStore, credit, gameContext);
      if (applied) events.push(...applied);
    },
  });
  tracker.on("error", (err) => errors.push(err.message));
  return { store, gameStore, tracker, events, errors };
}

function tmpTracker(t, installedAt) {
  const dir = tmpDir(t);
  const claudeDir = path.join(dir, "claude");
  const codexDir = path.join(dir, "codex");
  fs.mkdirSync(claudeDir);
  fs.mkdirSync(codexDir);
  const roots = [{ provider: "claude", dir: claudeDir }, { provider: "codex", dir: codexDir }];
  return { dir, claudeDir, codexDir, roots, ...openTracker(dir, { roots, now: () => installedAt }) };
}

test("tracker: starts fresh, dedupes Claude content blocks, and resumes by offset", async (t) => {
  // In the past, so the file written below is newer than the install even with a coarse
  // filesystem clock (Linux can stamp mtimes a few ms behind Date.now()).
  const installedAt = Date.now() - 2000;
  const { dir, claudeDir, store, tracker, roots } = tmpTracker(t, installedAt);
  const file = path.join(claudeDir, "s.jsonl");
  const usage = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 5 };
  fs.writeFileSync(file, [claudeLine(installedAt - 5000, "old", usage), claudeLine(installedAt + 10, "a", usage), claudeLine(installedAt + 10, "a", usage)].join("\n") + "\n");
  await tracker.scan();
  assert.equal(store.data.totals.lifetime, 115);
  // Tokens also land in the local hour they were used, for the Trainer card.
  const when = new Date(installedAt + 10);
  const hours = store.data.totals.byHour[localDay(installedAt + 10)];
  assert.equal(hours.length, 24);
  assert.equal(hours[when.getHours()], 115);
  assert.equal(hours.reduce((a, b) => a + b, 0), 115);

  // A partial line is held until it is complete.
  fs.appendFileSync(file, claudeLine(installedAt + 20, "b", usage).slice(0, 30));
  await tracker.scan();
  assert.equal(store.data.totals.lifetime, 115);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/[^\n]*$/, claudeLine(installedAt + 20, "b", usage) + "\n"));
  await tracker.scan();
  assert.equal(store.data.totals.lifetime, 230);

  // Restart: a new tracker on the same store credits nothing twice.
  const again = openTracker(dir, { roots });
  await again.tracker.scan();
  assert.equal(again.store.data.totals.lifetime, 230);
  assert.equal(again.gameStore.data.lifetimeTokens, 230);
});

test("tracker: old files are dormant; when resumed, only post-install usage counts", async (t) => {
  const installedAt = Date.now();
  const { codexDir, store, tracker } = tmpTracker(t, installedAt);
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

function writeTranscript(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

function rollout(ts, id = "c1") {
  const l = codexLines(ts);
  const meta = JSON.stringify({ type: "session_meta", timestamp: iso(ts), payload: { id } });
  return [meta, l.ctx, l.count(ts + 1, u(10_000, 7_000, 100), u(10_000, 7_000, 100))];
}

function t3SessionDir(t3Home, instance = "fixture") {
  return path.join(t3Home, "userdata", "providers", "codex", instance, "shadow", "sessions");
}

function equipStarter(store) {
  game.chooseStarter(store.data, 4, { ...gameContext, rng: () => 0.1 });
  store.save();
}

function assertGameplay(store, tokens, encounters) {
  const state = store.data;
  assert.equal(state.lifetimeTokens, tokens);
  assert.equal(game.equipped(state).xp, 125 + tokens / gameContext.settings.tokensPerXp);
  assert.equal(state.pets.length, 1);
  assert.deepEqual(state.pendingEncounters.map(({ milestone }) => milestone),
    Array.from({ length: encounters }, (_, index) => (index + 1) * gameContext.settings.encounterEvery));
  assert.ok(state.pendingEncounters.every(({ options }) => options.length > 0));
  assert.equal(state.nextEncounterAt, (encounters + 1) * gameContext.settings.encounterEvery);
}

test("OpenCode credits complete requests once across duplicate events, partial writes and restarts", async t => {
  const home = tmpDir(t);
  const ts = Date.now() - 2000;
  const options = { home, env: {}, now: () => ts };
  const first = openTracker(home, options);
  equipStarter(first.gameStore);
  const dir = path.join(home, ".agent-pokepets", "opencode-usage");
  const row = fields => JSON.stringify({
    sessionId: "s", id: "step", timestampMs: ts, input: 9900, output: 40, reasoning: 10, read: 30, write: 20, ...fields,
  });
  writeTranscript(path.join(dir, "ignored.jsonl"), [row({ id: "other" })]);
  const file = writeTranscript(path.join(dir, "requests.jsonl"), [
    row({ id: "old", timestampMs: ts - 1 }), row({ id: "negative", read: -1 }), row({ id: "invalid", input: "1" }),
    "broken", row(), row(),
  ]);
  fs.appendFileSync(file, row({ sessionId: "another" }));
  await first.tracker.scan();
  assert.deepEqual(first.errors, []);
  assert.equal(first.store.data.totals.byProvider.opencode, 10_000);
  assertGameplay(first.gameStore, 10_000, 1);
  const reopened = openTracker(home, options);
  fs.appendFileSync(file, "\n" + row() + "\n");
  await reopened.tracker.scan();
  assert.deepEqual(reopened.errors, []);
  assert.equal(reopened.store.data.totals.byProvider.opencode, 20_000);
  assertGameplay(reopened.gameStore, 20_000, 2);
});

test("tracker discovers only T3 Codex rollout files in the default or configured home", async (t) => {
  for (const [label, mode] of [["default home", "missing"], ["T3CODE_HOME", "configured"], ["blank T3CODE_HOME", "blank"]]) {
    await t.test(label, async (t) => {
      const home = tmpDir(t);
      const ts = Date.now() - 2000;
      const defaultHome = path.join(home, ".t3");
      const configured = mode === "configured";
      const t3Home = configured ? path.join(home, "custom-t3") : defaultHome;
      const env = { T3CODE_HOME: configured ? ` ${t3Home} ` : mode === "blank" ? "  " : undefined };
      const { tracker, store, gameStore, errors } = openTracker(home, { home, env, now: () => ts });
      const watch = t.mock.method(fs, "watch", () => ({ on() {}, close() {} }));
      await tracker.start({ pollMs: 60_000 });
      t.after(() => tracker.stop());
      const sessions = t3SessionDir(t3Home);
      writeTranscript(path.join(sessions, "2026", "12", "rollout-active.jsonl"), rollout(ts));
      writeTranscript(path.join(sessions, "log.jsonl"), rollout(ts, "unrelated-file"));
      writeTranscript(path.join(path.dirname(sessions), "archived_sessions", "rollout-archived.jsonl"), rollout(ts, "archived"));
      writeTranscript(path.join(t3Home, "userdata", "providers", "other", "fixture", "shadow", "sessions", "rollout-other.jsonl"), rollout(ts, "other"));
      if (configured) writeTranscript(path.join(t3SessionDir(defaultHome), "rollout-default.jsonl"), rollout(ts, "default"));
      await tracker.scan();
      assert.equal(store.data.totals.byProvider.codex, 10_100);
      assert.equal(gameStore.data.lifetimeTokens, 10_100);

      writeTranscript(path.join(home, ".codex", "sessions", "native.jsonl"), rollout(ts, "native"));
      await tracker.scan();
      assert.equal(store.data.totals.byProvider.codex, 20_200);
      assert.equal(gameStore.data.lifetimeTokens, 20_200);
      assert.deepEqual(watch.mock.calls.map(({ arguments: [dir] }) => dir), [
        path.join(home, ".claude", "projects"),
        path.join(home, ".codex", "sessions"),
        path.join(home, ".gemini", "antigravity", "brain"),
        path.join(home, ".gemini", "antigravity-cli", "brain"),
        path.join(t3Home, "userdata", "providers", "antigravity"),
        path.join(home, ".kiro", "sessions"),
        path.join(home, ".agent-pokepets", "opencode-usage"),
        path.join(home, ".copilot", "session-state"),
        path.join(home, ".agent-pokepets"),
        path.join(home, ".junie", "sessions"),
        ...devinPaths(home, env ?? {}).sessionRoots.map(root => path.dirname(root)),
        path.join(home, ".cline", "data", "sessions"),
        path.join(home, ".pi", "agent", "sessions"),
      ]);
      assert.deepEqual(errors, []);
    });
  }
});

test("tracker scans native session symlinks once and dedupes copies after restart and aging", async (t) => {
  const home = tmpDir(t);
  const ts = Date.now() - 2000;
  const nativeDir = path.join(home, ".codex", "sessions");
  const alias = t3SessionDir(path.join(home, ".t3"), "alias");
  const copyDir = t3SessionDir(path.join(home, ".t3"), "copy");
  const lines = rollout(ts);
  const native = writeTranscript(path.join(nativeDir, "rollout-native.jsonl"), lines);
  fs.mkdirSync(path.dirname(alias), { recursive: true });
  fs.symlinkSync(nativeDir, alias, "dir");
  const first = openTracker(home, { home, env: {}, now: () => ts });
  await first.tracker.scan();
  assert.deepEqual(Object.keys(first.store.data.files), [native]);

  const aged = openTracker(home, { home, env: {}, now: () => ts + 30 * 86400_000 });
  // Real later reports can have the very same timestamp and delta as an earlier one.
  const next = codexLines(ts).count(ts + 1, u(10_000, 7_000, 100), u(20_000, 14_000, 200));
  fs.appendFileSync(native, next + "\n");
  await aged.tracker.scan();
  const copy = writeTranscript(path.join(copyDir, "rollout-copy.jsonl"), [...lines, next]);
  await aged.tracker.scan();
  assert.equal(aged.store.data.totals.lifetime, 20_200);
  const tail = codexLines(ts).count(ts + 2, u(100, 0, 1), u(20_100, 14_000, 201));
  fs.appendFileSync(copy, tail + "\n");
  await aged.tracker.scan();
  fs.appendFileSync(native, tail + "\n");
  await aged.tracker.scan();
  assert.equal(aged.store.data.totals.lifetime, 20_301);
  assert.equal(aged.gameStore.data.lifetimeTokens, 20_301);
  assert.deepEqual(aged.errors, []);
});

test("tracker quits during a multi-file scan and restarts from the last committed offsets", async (t) => {
  const ts = Date.now() - 2000;
  const { dir, claudeDir, codexDir, gameStore, roots, tracker, errors } = tmpTracker(t, ts);
  equipStarter(gameStore);
  const claude = writeTranscript(path.join(claudeDir, "first.jsonl"), [claudeLine(ts, "first", { input_tokens: 10 })]);
  const codex = writeTranscript(path.join(codexDir, "second.jsonl"), rollout(ts));
  const stat = fsp.stat;
  const blocker = t.mock.method(fsp, "stat", (file, ...args) => {
    if (file === codex) {
      tracker.scan(); // Also queue a rescan for shutdown to discard.
      tracker.stop();
    }
    return stat(file, ...args);
  });
  assert.deepEqual(await tracker.scan(), []);
  assert.ok(blocker.mock.calls.some(({ arguments: [file] }) => file === codex));
  blocker.mock.restore();
  assert.deepEqual(errors, []);
  const restarted = openTracker(dir, { roots });
  assert.equal(restarted.store.data.installedAt, ts);
  assert.equal(restarted.store.data.files[claude], undefined);
  assertGameplay(restarted.gameStore, 0, 0);
  await restarted.tracker.scan();
  assert.equal(restarted.store.data.totals.lifetime, 10_110);
  assert.equal(restarted.store.data.gameCredit.tokens, 10_110);
  assertGameplay(restarted.gameStore, 10_110, 1);
  assert.deepEqual(restarted.errors, []);
});

test("tracker recovers exactly one gameplay award at each save interruption", async (t) => {
  for (const stage of ["before usage save", "after usage save", "before game save", "after game save"]) {
    await t.test(stage, async (t) => {
      const ts = Date.now() - 2000;
      const { dir, codexDir, store, gameStore, roots, tracker, events, errors } = tmpTracker(t, ts);
      equipStarter(gameStore);
      await tracker.scan(); // Persist the install baseline before interrupting a credit write.
      const target = stage.includes("usage") ? store : gameStore;
      const save = target.save.bind(target);
      t.mock.method(target, "save", (draft) => {
        if (stage.startsWith("after")) save(draft);
        throw new Error(stage);
      });
      writeTranscript(path.join(codexDir, "rollout.jsonl"), rollout(ts));
      await tracker.scan();
      assert.deepEqual(errors, [stage]);
      assert.deepEqual(events, []);
      const reopened = openTracker(dir, { roots });
      assert.equal(reopened.store.data.totals.lifetime, stage === "before usage save" ? 0 : 10_100);
      assertGameplay(reopened.gameStore, ...(stage === "after game save" ? [10_100, 1] : [0, 0]));

      await reopened.tracker.scan();
      assert.deepEqual(reopened.errors, []);
      assert.equal(reopened.store.data.totals.lifetime, 10_100);
      assertGameplay(reopened.gameStore, 10_100, 1);
      assert.equal(reopened.events.filter(({ type }) => type === "encounter-ready").length, stage === "after game save" ? 0 : 1);
      assert.equal(reopened.store.data.gameCredit.id, reopened.gameStore.data.usageCreditId);
      const replay = openTracker(dir, { roots });
      await replay.tracker.scan();
      assert.equal(replay.store.data.totals.lifetime, 10_100);
      assertGameplay(replay.gameStore, 10_100, 1);
      assert.deepEqual(replay.events, []);
    });
  }
});

test("a failed game save retries the pending batch before committing newer usage", async (t) => {
  const ts = Date.now() - 2000;
  const { codexDir, store, gameStore, tracker, events, errors } = tmpTracker(t, ts);
  equipStarter(gameStore);
  const save = gameStore.save.bind(gameStore);
  const savedReceipts = [];
  t.mock.method(gameStore, "save", (draft) => {
    savedReceipts.push(draft.usageCreditId);
    if (savedReceipts.length === 1) throw new Error("temporary game write failure");
    save(draft);
  });
  const file = writeTranscript(path.join(codexDir, "rollout.jsonl"), rollout(ts));
  await tracker.scan();
  const pendingId = store.data.gameCredit.id;
  assertGameplay(gameStore, 0, 0);

  const tail = codexLines(ts).count(ts + 2, u(99, 0, 1), u(10_099, 7_000, 101));
  fs.appendFileSync(file, tail + "\n");
  await tracker.scan();
  assert.notEqual(store.data.gameCredit.id, pendingId);
  assert.deepEqual(savedReceipts, [pendingId, pendingId, store.data.gameCredit.id]);
  assert.equal(store.data.totals.lifetime, 10_200);
  assertGameplay(gameStore, 10_200, 1);
  assert.equal(events.filter(({ type }) => type === "encounter-ready").length, 1);
  assert.deepEqual(errors, ["temporary game write failure"]);
});

test("legacy saves preserve historical gameplay and skip old usage in a newly discovered copy", async (t) => {
  const home = tmpDir(t);
  const ts = Date.now() - 2000;
  const lines = rollout(ts);
  const native = writeTranscript(path.join(home, ".codex", "sessions", "rollout-native.jsonl"), lines);
  const codexState = initialState();
  for (const line of lines) parseCodexLine(line, codexState);
  const usage = new JsonStore(path.join(home, "usage.json"), {
    installedAt: ts,
    files: { [native]: { provider: "codex", offset: fs.statSync(native).size, dormant: false, lastTs: ts + 1, state: codexState } },
    seenKeys: {},
    totals: { lifetime: 10_100, byProvider: { codex: 10_100 }, byDay: {} },
  });
  usage.save();
  const oldGame = new JsonStore(path.join(home, "game.json"), game.initialState());
  equipStarter(oldGame);
  game.addTokens(oldGame.data, 5000, gameContext);
  oldGame.save();

  const copy = writeTranscript(path.join(t3SessionDir(path.join(home, ".t3")), "rollout-copy.jsonl"), lines);
  const migrated = openTracker(home, { home, env: {} });
  await migrated.tracker.scan();
  assert.equal(migrated.store.data.totals.lifetime, 10_100);
  assert.equal(migrated.store.data.gameCredit, undefined);
  assertGameplay(migrated.gameStore, 5000, 0);

  const tail = codexLines(ts).count(ts + 2, u(10_000, 7_000, 100), u(20_000, 14_000, 200));
  fs.appendFileSync(copy, tail + "\n");
  await migrated.tracker.scan();
  fs.appendFileSync(native, tail + "\n");
  await migrated.tracker.scan();
  assert.equal(migrated.store.data.totals.lifetime, 20_200);
  assertGameplay(migrated.gameStore, 15_100, 1);
  assert.deepEqual(migrated.errors, []);
});

test("Kiro estimates and OpenCode requests credit the same pet once across restart", async t => {
  const home = tmpDir(t);
  const ts = Date.now() - 1000;
  const opts = { home, env: {}, now: () => ts };
  const first = openTracker(home, opts);
  equipStarter(first.gameStore);
  await first.tracker.scan();

  const kiro = path.join(home, ".kiro", "sessions", "workspace", "session", "messages.jsonl");
  const opencode = path.join(home, ".agent-pokepets", "opencode-usage", "requests.jsonl");
  const rows = [
    [kiro, kiroCtx(ts + 1, "request", 0.1)],
    [opencode, JSON.stringify({ sessionId: "session", id: "request", timestampMs: ts + 1,
      input: 100, read: 25, write: 0, output: 20, reasoning: 6 })],
  ];
  for (const [file, line] of rows) writeTranscript(file, [line]);
  await first.tracker.scan();
  assert.deepEqual(first.tracker.totals.byProvider, { kiro: 1000, opencode: 151 });
  assertGameplay(first.gameStore, 1151, 0);
  assert.deepEqual(first.errors, []);

  for (const [file, line] of rows) fs.appendFileSync(file, line + "\n");
  const reopened = openTracker(home, opts);
  assert.deepEqual(await reopened.tracker.scan(), []);
  assert.equal(reopened.tracker.totals.lifetime, 1151);
  assertGameplay(reopened.gameStore, 1151, 0);
  assert.deepEqual(reopened.errors, []);
});

test("Copilot CLI and VS Code count per-request usage once from their local logs", async t => {
  const home = tmpDir(t);
  const ts = Date.now() - 1000;
  const env = { COPILOT_HOME: path.join(home, "custom copilot") };
  const opts = { home, env, now: () => ts };
  const first = openTracker(home, opts);
  equipStarter(first.gameStore);
  await first.tracker.scan();
  const cliUsage = { inputTokens: 125, outputTokens: 26, cacheReadTokens: 20, cacheWriteTokens: 5, reasoningTokens: 6,
    accounting: { usageId: "request".repeat(80), sourceSessionId: "original-session" } };
  const cliRow = { type: "session.usage_record", timestamp: iso(ts + 1), id: "event", data: { usage: cliUsage } };
  const cliLine = JSON.stringify(cliRow);
  assert.deepEqual(parseCopilotLine(cliLine, "folder")[0].totals,
    { uncachedInputTokens: 100, outputTokens: 26, cachedInputTokens: 20, cacheCreationTokens: 5 });
  const sessionState = path.join(env.COPILOT_HOME, "session-state");
  writeTranscript(path.join(sessionState, "original-session", "events.jsonl"), [
    cliLine,
    JSON.stringify({ ...cliRow, type: "session.shutdown" }),
    JSON.stringify({ ...cliRow, timestamp: iso(ts - 1), data: { usage: { ...cliUsage, accounting: { usageId: "old" } } } }),
  ]);
  writeTranscript(path.join(sessionState, "original-session", "other.jsonl"), [
    JSON.stringify({ ...cliRow, data: { usage: { ...cliUsage, accounting: { usageId: "ignore" } } } }),
  ]);
  const [vscode, insiders] = vscodeUsageRoots(home, env);
  const row = (spanId, timestamp = ts + 2) => JSON.stringify({
    type: "llm_request", ts: timestamp, spanId, attrs: { inputTokens: 50, cachedTokens: 10, outputTokens: 5 },
  });
  const legacy = path.join(vscode.dir, "workspaceStorage", "workspace", "GitHub.copilot-chat", "debug-logs", "ide-session");
  writeTranscript(path.join(legacy, "main.jsonl"), [row("span")]);
  writeTranscript(path.join(legacy, "runSubagent-plan-01.jsonl"), [row("child")]);
  const current = path.join(insiders.dir, "globalStorage", "github.copilot-chat", "debug-logs", "ide-session", "main.jsonl");
  writeTranscript(current, [row("span"), row("span", ts + 3)]);
  await first.tracker.scan();
  assert.equal(first.tracker.totals.byProvider.copilot, 151 + 3 * 55);
  assertGameplay(first.gameStore, 316, 0);
  assert.deepEqual(first.errors, []);

  writeTranscript(path.join(sessionState, "copied-session", "events.jsonl"), [
    JSON.stringify({ ...cliRow, id: "copied-event" }),
  ]);
  fs.appendFileSync(current, row("child") + "\n");
  const reopened = openTracker(home, opts);
  assert.deepEqual(await reopened.tracker.scan(), []);
  assertGameplay(reopened.gameStore, 316, 0);
  assert.deepEqual(reopened.errors, []);
});

test("Junie and Devin local usage credits gameplay and deduplicates logs and Devin WAL updates", async t => {
  const { DatabaseSync } = require("node:sqlite");
  const home = tmpDir(t);
  const ts = Date.now() - 1000;
  const env = { JUNIE_HOME: path.join(home, "junie"), XDG_DATA_HOME: path.join(home, "data"), APPDATA: path.join(home, "roaming") };
  const opts = { home, env, now: () => ts };
  const first = openTracker(home, opts);
  equipStarter(first.gameStore);
  await first.tracker.scan();
  const junie = path.join(junieHome(home, env), "sessions", "fixture", "events.jsonl");
  const junieRow = JSON.stringify({ timestampMs: ts + 1, event: { agentEvent: {
    kind: "LlmResponseMetadataEvent", modelUsage: [
      { model: "one", inputTokens: 70, outputTokens: 20, cacheInputTokens: 10 },
      { model: "two", inputTokens: 20, outputTokens: 5, cacheCreateTokens: 5 },
    ],
  } } });
  writeTranscript(junie, [junieRow, junieRow]);
  const [devin] = devinPaths(home, env).sessionRoots;
  const dbPath = path.join(path.dirname(devin), "sessions.db");
  const log = path.join(devin, "fixture", "log.jsonl");
  const message = (id, time) => ({ role: "assistant", metadata: {
    request_id: id, created_at: iso(time), generation_model: "model",
    metrics: { input_tokens: 150, output_tokens: 20, cache_read_tokens: 30, cache_creation_tokens: 10 },
  } });
  const rows = [message("shared", ts + 2), message("offline", ts + 3), message("old", ts - 1)];
  writeTranscript(log, [JSON.stringify({ kind: "node", at: (ts + 2) / 1000, node: { id: 1, message: rows[0] } })]);
  const db = new DatabaseSync(dbPath);
  t.after(() => { if (db.isOpen) db.close(); });
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE message_nodes (session_id TEXT, node_id INTEGER, chat_message TEXT, created_at TEXT)");
  const put = db.prepare("INSERT INTO message_nodes VALUES ('fixture', ?, ?, ?)");
  rows.forEach((row, index) => put.run(index + 1, JSON.stringify(row), iso(ts + 4)));
  await first.tracker.scan();
  assert.deepEqual(first.tracker.totals.byProvider, { junie: 130, devin: 420 });
  assertGameplay(first.gameStore, 550, 0);
  assert.deepEqual(first.errors, []);

  fs.appendFileSync(junie, junieRow + "\n");
  put.run(9, JSON.stringify(rows[0]), iso(ts + 5));
  put.run(10, JSON.stringify(message("new", ts + 6)), iso(ts + 6));
  const reopened = openTracker(home, opts);
  assert.deepEqual((await reopened.tracker.scan()).map(r => r.tokens), [210]);
  assertGameplay(reopened.gameStore, 760, 0);
  assert.deepEqual(reopened.errors, []);
  db.close();
});

test("Cline and Pi credit each request once across rewrites, forks, copies and restarts", async t => {
  const home = tmpDir(t);
  const ts = Date.now() - 1000;
  const env = {};
  const opts = { home, env, now: () => ts };
  const first = openTracker(home, opts);
  equipStarter(first.gameStore);
  await first.tracker.scan();

  // Pi: `input` is already uncached. Assistant replies, tool results with nested calls, usage
  // entries and summaries all count. A fork copies entries with the same IDs and timestamps.
  const piDir = path.join(piPaths(home, env).sessionDir, "--work-proj--");
  const usage = (input, output, cacheRead, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite });
  const entry = (id, offset, fields) => JSON.stringify({ id, parentId: null, timestamp: iso(ts + offset), ...fields });
  const piLines = [
    JSON.stringify({ type: "session", version: 3, id: "pi-session", timestamp: iso(ts), cwd: "/work/proj" }),
    entry("a1", 1, { type: "message", message: { role: "assistant", model: "m", stopReason: "toolUse", timestamp: ts + 1, usage: usage(70, 20, 30) } }),
    entry("t1", 2, { type: "message", message: { role: "toolResult", timestamp: ts + 2, usage: usage(5, 5, 0) } }),
    entry("u1", 3, { type: "usage", kind: "cache_warm", model: "m", usage: usage(0, 0, 50) }),
    entry("c1", 4, { type: "compaction", summary: "x", firstKeptEntryId: "c1", usage: usage(10, 10, 0, 5) }),
    entry("p1", 5, { type: "message", message: { role: "assistant", stopReason: "pending", timestamp: ts + 5, usage: usage(99, 99, 99) } }),
    entry("x1", 6, { type: "message", message: { role: "user", timestamp: ts + 6, content: "usage" } }),
  ];
  const piFile = path.join(piDir, `${iso(ts).replace(/[:.]/g, "-")}_pi-session.jsonl`);
  writeTranscript(piFile, piLines);

  // Cline: `inputTokens` includes cache reads and writes. The transcript is rewritten on each update.
  const clineDir = path.join(clinePaths(home, env).sessionDir, "s1");
  const clineFile = path.join(clineDir, "s1.messages.json");
  const reply = (id, offset, metrics) => ({ id, role: "assistant", ts: ts + offset, modelInfo: { id: "m" }, metrics });
  const transcript = messages => JSON.stringify({ version: 1, sessionId: "s1", messages: [{ id: "u", role: "user", ts: ts + 1, content: [] }, ...messages] });
  const metrics = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0 };
  fs.mkdirSync(clineDir, { recursive: true });
  fs.writeFileSync(clineFile, transcript([reply("m1", 2, metrics), reply("old", -5000, metrics)]));
  await first.tracker.scan();
  // Pi: 120 + 10 + 50 + 25. Cline: 120 (70 uncached + 30 cached + 20 output); "old" predates install.
  assert.deepEqual(first.tracker.totals.byProvider, { pi: 205, cline: 120 });
  assertGameplay(first.gameStore, 325, 0);

  // A rewrite with one new reply credits only that reply (its 50 input include 20 cache writes),
  // and a fork of the Pi session adds nothing.
  fs.writeFileSync(clineFile, transcript([reply("m1", 2, metrics), reply("m2", 3, { inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 20 })]));
  const fork = [JSON.stringify({ type: "session", version: 3, id: "fork", timestamp: iso(ts + 7), cwd: "/work/proj", parentSession: piFile }), ...piLines.slice(1)];
  writeTranscript(path.join(piDir, `${iso(ts + 7).replace(/[:.]/g, "-")}_fork.jsonl`), fork);
  assert.deepEqual((await first.tracker.scan()).map(r => [r.provider, r.tokens]), [["cline", 60]]);

  // After a restart, a copied Cline session and an appended Pi line earn only the new line.
  const copy = path.join(clinePaths(home, env).sessionDir, "s2", "s2.messages.json");
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.copyFileSync(clineFile, copy);
  fs.appendFileSync(piFile, entry("a2", 8, { type: "message", message: { role: "assistant", stopReason: "stop", timestamp: ts + 8, usage: usage(1, 2, 3) } }) + "\n");
  const reopened = openTracker(home, opts);
  assert.deepEqual((await reopened.tracker.scan()).map(r => [r.provider, r.tokens]), [["pi", 6]]);
  assertGameplay(reopened.gameStore, 391, 0);
  assert.deepEqual([...first.errors, ...reopened.errors], []);
});

test("a log rewritten in place, same size then appended, credits every new request once", async t => {
  const home = tmpDir(t);
  const ts = Date.now() - 1000;
  const opts = { home, env: {}, now: () => ts };
  const { tracker } = openTracker(home, opts);
  await tracker.scan();
  const file = path.join(home, ".claude", "projects", "p", "s.jsonl");
  const usage = { input_tokens: 10, output_tokens: 20 };
  writeTranscript(file, [claudeLine(ts + 1, "aaaa", usage)]);
  assert.deepEqual((await tracker.scan()).map(r => r.tokens), [30]);
  // Rewritten with a different request of the same length, as a log that trims old entries can be.
  const size = fs.statSync(file).size;
  writeTranscript(file, [claudeLine(ts + 2, "bbbb", usage)]);
  assert.equal(fs.statSync(file).size, size);
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  fs.appendFileSync(file, claudeLine(ts + 3, "cccc", usage) + "\n");
  assert.deepEqual((await tracker.scan()).map(r => r.tokens), [30, 30]);
  assert.deepEqual(await tracker.scan(), []);
});

test("one Devin integer beyond JavaScript's range doesn't hide the valid rows", async t => {
  const { DatabaseSync } = require("node:sqlite");
  const { readDevinUsageDb } = require("../src/main/usage/junie-devin");
  const dir = tmpDir(t);
  const file = path.join(dir, "sessions.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE message_nodes (session_id TEXT, node_id INTEGER, chat_message TEXT, created_at TEXT)");
  const put = db.prepare("INSERT INTO message_nodes VALUES ('s', ?, ?, ?)");
  const message = input => `{"role":"assistant","metadata":{"request_id":"r${input}","created_at":"${iso(Date.now())}","metrics":{"input_tokens":${input},"output_tokens":1}}}`;
  put.run(1, message("99999999999999999999"), iso(Date.now()));
  put.run(2, message("5"), iso(Date.now()));
  db.close();
  assert.deepEqual(readDevinUsageDb(file).map(r => r.totals.uncachedInputTokens), [5]);
});
