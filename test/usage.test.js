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
