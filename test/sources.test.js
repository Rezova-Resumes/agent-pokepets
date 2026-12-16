"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { fixtureSql } = require("./fixtures/sqlite");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { stripHandlers, withOurHooks, withoutOurHooks, TARGETS } = require("../src/main/hooks-install");
const { HookSource, toolDetail } = require("../src/main/sources/hooks");
const { CHUNK_SIZE, MAX_LINE_BYTES } = require("../src/main/sources/codex-approval");
const { CodexReadSource } = require("../src/main/sources/codex-read");
const { mergeSessions, summarize } = require("../src/main/sessions");
const { T3Source, agentName, buildQuery, toSession } = require("../src/main/sources/t3");

const settings = { sources: { t3: true, claude: true, codex: true }, showSubagents: true, readyRetentionMin: 60 };

test("hook install keeps other hooks, adds ours once, optionally removes AgentPet", () => {
  const config = {
    model: "x",
    hooks: {
      Stop: [
        { hooks: [{ type: "command", command: "node impeccable.mjs" }] },
        { hooks: [{ type: "command", command: '"/Applications/AgentPet.app/Contents/MacOS/agentpet" hook --agent codex' }] },
      ],
      SubagentStop: [{ hooks: [{ type: "command", command: '"/Applications/AgentPet.app/Contents/MacOS/agentpet" hook' }] }],
    },
  };
  const once = withOurHooks(config, "codex", { removeAgentPet: true, platform: "darwin", hookPath: "/tmp/.agent-pokepets/hook.sh" });
  const twice = withOurHooks(once, "codex", { removeAgentPet: true, platform: "darwin", hookPath: "/tmp/.agent-pokepets/hook.sh" });
  assert.deepEqual(once, twice);
  assert.equal(once.model, "x");
  assert.equal(once.hooks.Stop[0].hooks[0].command, "node impeccable.mjs"); // position kept (Codex trust is positional)
  assert.equal(once.hooks.Stop.length, 2);
  assert.ok(once.hooks.Stop[1].hooks[0].command.includes("/.agent-pokepets/hook.sh"));
  assert.equal(once.hooks.SubagentStop.length, 1);
  assert.ok(once.hooks.SubagentStop[0].hooks[0].command.includes("/.agent-pokepets/hook.sh"));
  assert.equal(once.hooks.Interrupt[0].hooks[0].timeout, 2);
  assert.ok(once.hooks.SessionEnd && once.hooks.PostToolUse && once.hooks.SubagentStart && once.hooks.PostModelRequest);
  const claude = withOurHooks({}, "claude").hooks;
  assert.ok(claude.Elicitation && claude.ElicitationResult && claude.PostToolUse && claude.PostToolUseFailure);
  const kept = withOurHooks(config, "codex");
  assert.ok(JSON.stringify(kept).includes("AgentPet.app"));
  const removed = withoutOurHooks(once);
  assert.ok(!JSON.stringify(removed).includes("agent-pokepets"));
  assert.equal(removed.hooks.Stop.length, 1);
  assert.deepEqual(stripHandlers(undefined, () => true), {});
});

function hookConfigFixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-hook-config-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const claude = path.join(home, ".claude", "settings.json");
  const codex = path.join(home, ".codex", "hooks.json");
  const other = { type: "command", command: "./other-hook.sh" };
  const agentPet = { type: "command", command: '"/Applications/AgentPet.app/Contents/MacOS/agentpet" hook' };
  const original = JSON.stringify({ hooks: { Stop: [{ hooks: [agentPet, other] }] } });
  for (const file of [claude, codex]) {
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, original);
  }
  const runHooks = (command, ...flags) => execFileSync(process.execPath, [path.join(__dirname, "../src/main/hooks-install.js"), command, ...flags], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.dirname(codex), CLAUDE_CONFIG_DIR: path.dirname(claude) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const install = (...flags) => runHooks("install", ...flags);
  return { home, claude, codex, other, agentPet, original, install, runHooks };
}

test("hook CLI preserves AgentPet in both configs by default and replaces it only with the explicit flag", (t) => {
  const { claude, codex, other, agentPet, original, install } = hookConfigFixture(t);
  const status = JSON.parse(install());
  assert.ok(status.claude.installed && status.claude.agentPet);
  assert.ok(status.codex.installed && status.codex.agentPet);
  for (const file of [claude, codex]) {
    const config = JSON.parse(fs.readFileSync(file));
    assert.deepEqual(config.hooks.Stop[0].hooks, [agentPet, other]);
    const backup = fs.readdirSync(path.dirname(file)).find((name) => name.startsWith(`${path.basename(file)}.pokepets-backup-`));
    assert.equal(fs.readFileSync(path.join(path.dirname(file), backup), "utf8"), original);
  }
  const replaced = JSON.parse(install("--remove-agentpet"));
  assert.ok(replaced.claude.installed && !replaced.claude.agentPet);
  assert.ok(replaced.codex.installed && !replaced.codex.agentPet);
  for (const file of [claude, codex]) {
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).hooks.Stop[0].hooks, [other]);
  }
});

test("hook install reports an invalid Codex config before editing Claude or creating hook files", (t) => {
  const { home, claude, codex, original, install } = hookConfigFixture(t);
  for (const invalid of ["{", "[]", '{"hooks":{"Stop":"invalid"}}']) {
    fs.writeFileSync(codex, invalid);
    assert.throws(() => install(), (err) => err.status === 1 && err.stderr.includes(codex));
    assert.equal(fs.readFileSync(codex, "utf8"), invalid);
    assert.equal(fs.readFileSync(claude, "utf8"), original);
    assert.deepEqual(fs.readdirSync(path.dirname(claude)), ["settings.json"]);
    assert.deepEqual(fs.readdirSync(path.dirname(codex)), ["hooks.json"]);
    assert.equal(fs.existsSync(path.join(home, ".agent-pokepets")), false);
  }
});

test("hook uninstall preflights both configs before changing either file", (t) => {
  const { claude, codex, original, install, runHooks } = hookConfigFixture(t);
  install();
  const installedClaude = fs.readFileSync(claude, "utf8");
  const installedCodex = fs.readFileSync(codex, "utf8");
  fs.writeFileSync(codex, "{");
  assert.throws(() => runHooks("uninstall"), (err) => err.status === 1 && err.stderr.includes(codex));
  assert.equal(fs.readFileSync(claude, "utf8"), installedClaude);
  assert.equal(fs.readFileSync(codex, "utf8"), "{");

  fs.writeFileSync(codex, installedCodex);
  const status = JSON.parse(runHooks("uninstall"));
  assert.ok(!status.claude.installed && !status.codex.installed);
  for (const file of [claude, codex]) assert.deepEqual(JSON.parse(fs.readFileSync(file)), JSON.parse(original));
});

const LEGACY_CODEX = {
  hooks: {
    SessionEnd: [{ hooks: [{ type: "command", command: "'/Users/test/.agent-pokepets/hook.sh' codex", async: true, timeout: 5 }] }],
  },
};

test("Codex SessionEnd hook is synchronous with a 3s timeout and refreshes idempotently from legacy config", () => {
  const installed = withOurHooks(LEGACY_CODEX, "codex");
  assert.deepEqual(installed, withOurHooks(installed, "codex"));
  assert.equal(installed.hooks.SessionEnd.length, 1);

  const handler = installed.hooks.SessionEnd[0].hooks[0];
  assert.equal(Object.hasOwn(handler, "async"), false);
  assert.equal(handler.timeout, 3);
  assert.equal(handler.type, "command");
  assert.match(handler.command, /[\\/]\.agent-pokepets[\\/]hook\.(sh|ps1)/);
});

test("other Codex and Claude hooks stay async with their original timeouts", () => {
  const codex = withOurHooks({}, "codex");
  for (const event of TARGETS.codex.events) {
    if (event === "SessionEnd") continue;
    const handler = codex.hooks[event][0].hooks[0];
    assert.equal(handler.async, true, `Codex ${event} stays async`);
    assert.equal(handler.timeout, event === "Interrupt" ? 2 : 5, `Codex ${event} keeps expected timeout`);
  }

  const claude = withOurHooks({}, "claude");
  assert.deepEqual(claude, withOurHooks(claude, "claude"));
  for (const event of TARGETS.claude.events) {
    const handler = claude.hooks[event][0].hooks[0];
    assert.equal(handler.async, true, `Claude ${event} stays async`);
    assert.equal(handler.timeout, 5, `Claude ${event} keeps 5s timeout`);
  }
});

test("withoutOurHooks cleanly removes the Codex and Claude hooks", () => {
  assert.deepEqual(withoutOurHooks(withOurHooks(LEGACY_CODEX, "codex")), {});
  assert.deepEqual(withoutOurHooks(withOurHooks({}, "claude")), {});
});

test("hook events: terminal sessions get status; T3-hosted ones only enrich T3", () => {
  const h = new HookSource({ port: 0, token: "t", isT3Hosted: (env) => env.bundleId === "com.t3tools.t3code" });
  const env = { t3ThreadId: "", bundleId: "com.apple.Terminal", termProgram: "Apple_Terminal", codexHome: "" };
  h.ingest({ agent: "claude", env, payload: { hook_event_name: "UserPromptSubmit", session_id: "abc", cwd: "/x/proj", prompt: "Fix the login bug" } });
  let [s] = h.list();
  assert.equal(s.status, "working");
  assert.equal(s.title, "Fix the login bug");
  assert.equal(s.host, "Terminal");
  h.ingest({ agent: "claude", env, payload: { hook_event_name: "Notification", session_id: "abc", notification_type: "permission_prompt" } });
  assert.equal(h.list()[0].status, "waiting");
  h.ingest({ agent: "claude", env, payload: { hook_event_name: "Stop", session_id: "abc" } });
  [s] = h.list();
  assert.equal(s.status, "ready");
  assert.ok(s.reviewKey);
  h.ingest({ agent: "claude", env, payload: { hook_event_name: "SessionEnd", session_id: "abc" } });
  assert.equal(h.list().length, 1, "a finished session stays for review");
  h.ingest({ agent: "claude", env, payload: { hook_event_name: "UserPromptSubmit", session_id: "q", prompt: "x" } });
  h.ingest({ agent: "claude", env, payload: { hook_event_name: "SessionEnd", session_id: "q" } });
  assert.equal(h.list().length, 1, "an abandoned session is removed");
  h.sessions.clear();

  h.ingest({ agent: "codex", env: { ...env, bundleId: "com.t3tools.t3code" }, payload: { hook_event_name: "PreToolUse", session_id: "z" } });
  assert.equal(h.list().length, 0);
  h.ingest({ agent: "codex", env: { ...env, t3ThreadId: "th1" }, payload: { hook_event_name: "PreToolUse", session_id: "z", tool_name: "Bash", tool_input: { command: "npm test" } } });
  assert.equal(h.list().length, 0);
  assert.equal(h.t3Detail("th1").detail, "Running npm test");
});

test("Codex Desktop hook events open the exact thread even without a bundle ID", () => {
  const h = new HookSource({ port: 0, token: "t" });
  const threadId = "019ad10b-187b-7e8b-abcd-1234567890ab";
  const payload = { hook_event_name: "UserPromptSubmit", session_id: threadId, cwd: "/x/proj" };
  const expected = { kind: "url", url: `codex://threads/${threadId}` };
  h.ingest({ agent: "codex", env: { codexOriginator: "Codex Desktop" }, payload });
  assert.deepEqual(h.list()[0].open, expected);
  h.ingest({ agent: "codex", env: {}, payload: { ...payload, hook_event_name: "Stop" } });
  assert.deepEqual(h.list()[0].open, expected);
});

test("Codex hook events preserve terminal and T3 routing", () => {
  const h = new HookSource({ port: 0, token: "t" });
  const payload = { hook_event_name: "UserPromptSubmit", session_id: "019ad10b-187b-7e8b-abcd-1234567890ab", cwd: "/x/proj" };
  h.ingest({ agent: "codex", env: { codexOriginator: "codex_cli_rs", bundleId: "com.apple.Terminal" }, payload });
  assert.deepEqual(h.list()[0].open, { kind: "app", bundleId: "com.apple.Terminal" });
  h.ingest({ agent: "codex", env: { codexOriginator: "Codex Desktop", t3ThreadId: "t3-thread" }, payload });
  assert.equal(h.t3Detail("t3-thread").status, "working");
  assert.deepEqual(h.list()[0].open, { kind: "app", bundleId: "com.apple.Terminal" });
});

test("Codex Desktop bundle ID works with older hooks and invalid thread IDs open the app", () => {
  const h = new HookSource({ port: 0, token: "t" });
  const env = { bundleId: "com.openai.codex" };
  const threadId = "019ad10b-187b-7e8b-abcd-1234567890ab";
  const payload = { hook_event_name: "SessionStart", session_id: threadId };
  h.ingest({ agent: "codex", env, payload });
  assert.deepEqual(h.list()[0].open, { kind: "url", url: `codex://threads/${threadId}` });
  h.ingest({ agent: "codex", env, payload: { ...payload, session_id: `${threadId}/../new?prompt=hello` } });
  assert.deepEqual(h.list()[1].open, { kind: "app", bundleId: "com.openai.codex" });
});

test("Claude Code ignores unrelated notices and keeps input pending until the matching answer", () => {
  const h = new HookSource({ port: 0, token: "t" });
  const send = (hook_event_name, fields = {}) => h.ingest({ agent: "claude", env: {}, payload: { hook_event_name, session_id: "a", ...fields } });
  send("UserPromptSubmit");
  send("Notification", { notification_type: "auth_success" });
  assert.equal(h.list()[0].status, "working");
  send("Elicitation", { elicitation_id: "form-1" });
  send("PostToolUse", { tool_name: "Bash" });
  send("ElicitationResult", { elicitation_id: "form-2" });
  assert.equal(h.list()[0].status, "waiting");
  send("ElicitationResult", { elicitation_id: "form-1" });
  assert.equal(h.list()[0].status, "working");
  send("Stop", { turn_id: "done-1", last_assistant_message: "Review is ready" });
  const finished = h.list()[0];
  send("Notification", { notification_type: "idle_prompt" });
  send("Notification", { notification_type: "elicitation_complete" });
  assert.deepEqual(h.list()[0], finished);
});

test("tool results clear only the matching progress, and interrupted and ended cards stay settled", () => {
  const h = new HookSource({ port: 0, token: "t" });
  const send = (hook_event_name, fields = {}) => h.ingest({ agent: "codex", env: {}, payload: { hook_event_name, session_id: "a", turn_id: "turn-1", ...fields } });
  send("PreToolUse", { tool_name: "Bash", tool_use_id: "tool-a", tool_input: { command: "npm test" } });
  send("PostToolUse", { tool_use_id: "other-tool" });
  assert.equal(h.list()[0].detail, "Running npm test");
  send("PostToolUse", { tool_use_id: "tool-a" });
  assert.equal(h.list()[0].detail, null);
  send("PreToolUse", { tool_name: "Bash", tool_use_id: "tool-b" });
  send("PostToolUseFailure", { tool_name: "Bash", tool_use_id: "tool-b" });
  assert.equal(h.list()[0].detail, "Bash failed");
  assert.equal(h.list()[0].status, "working");
  send("Interrupt");
  send("Stop");
  send("PostToolUse", { tool_use_id: "tool-b" });
  assert.equal(h.list()[0].status, "stopped");
  send("UserPromptSubmit", { turn_id: "turn-2" });
  send("Stop", { turn_id: "turn-1" });
  assert.equal(h.list()[0].status, "working");
  send("SessionEnd");
  assert.deepEqual(h.list(), []);
});

test("Codex Desktop read receipts clear only the matching completed turn and respect mark unread", { timeout: 5000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-receipts-"));
  const db = path.join(dir, "state.sqlite");
  const id = "019ad10b-187b-7e8b-abcd-1234567890ab";
  const sql = (statement) => fixtureSql(db, statement);
  sql(`create table thread_read_receipts(thread_id text, first_unread_turn text, revision text, last_published_turn text);
       insert into thread_read_receipts values ('${id}', null, '1', 'turn-1');`);
  const h = new HookSource({ port: 0, token: "t" });
  const stop = (turn_id) => {
    const env = { codexOriginator: "Codex Desktop" };
    h.ingest({ agent: "codex", env, payload: { hook_event_name: "UserPromptSubmit", session_id: id, turn_id } });
    h.ingest({ agent: "codex", env, payload: { hook_event_name: "Stop", session_id: id, turn_id } });
  };
  stop("turn-1");
  const read = new CodexReadSource({ db, sessions: () => h.list() });
  t.after(() => {
    read.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const refresh = async () => {
    const changed = once(read, "change", { signal: AbortSignal.timeout(2000) });
    read.poll();
    await changed;
  };
  const cards = () => mergeSessions({ hooks: h.list(), settings, codexRead: (s) => read.hasRead(s) });
  assert.equal(cards().length, 1);
  await refresh();
  assert.equal(cards().length, 0);
  stop("turn-2");
  assert.equal(cards().length, 1, "the old read receipt can't hide the new completion");
  sql("update thread_read_receipts set last_published_turn='turn-2', first_unread_turn='turn-2'");
  await refresh();
  assert.equal(cards().length, 1);
  sql("update thread_read_receipts set first_unread_turn=null");
  await refresh();
  assert.equal(cards().length, 0);
  sql("update thread_read_receipts set first_unread_turn='turn-2'");
  await refresh();
  assert.equal(cards().length, 1);
  sql("update thread_read_receipts set first_unread_turn=null");
  await refresh();
  sql("drop table thread_read_receipts");
  await refresh();
  assert.equal(cards().length, 1, "an unsupported schema keeps manual review available");
});

test("Codex automatic permission review stays working while manual and unknown requests need input", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-approval-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sessions = path.join(home, "sessions");
  fs.mkdirSync(sessions);
  const sessionId = "019ad10b-187b-7e8b-abcd-1234567890ab";
  const transcriptPath = path.join(sessions, `rollout-fixture-${sessionId}.jsonl`);
  const record = (turn_id, approvals_reviewer) => JSON.stringify({ type: "turn_context", payload: { turn_id, approvals_reviewer } });
  fs.writeFileSync(transcriptPath, `${record("manual", "user")}\n${record("automatic", "auto_review")}\n`);

  function request(turnId, options = {}) {
    const h = new HookSource({ port: 0, token: "t" });
    h.ingest({
      agent: options.agent ?? "codex",
      env: { codexHome: home },
      payload: {
        hook_event_name: "PermissionRequest", session_id: sessionId, turn_id: turnId,
        transcript_path: options.transcriptPath ?? transcriptPath, tool_name: "Bash", tool_use_id: "ask",
      },
    });
    return h.list()[0];
  }

  const automatic = request("automatic");
  assert.equal(automatic.status, "working");
  assert.equal(automatic.detail, "Automatic permission review");
  assert.equal(request("manual").status, "waiting");
  assert.equal(request("unrecorded").status, "waiting");
  assert.equal(request("automatic", { agent: "claude" }).status, "waiting");

  const outside = path.join(home, `rollout-outside-${sessionId}.jsonl`);
  fs.writeFileSync(outside, `${record("automatic", "auto_review")}\n`);
  assert.equal(request("automatic", { transcriptPath: outside }).status, "waiting");
});

test("Codex automatic permission review stays working on long transcripts (> 4 MiB) and preserves manual fallback", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-approval-long-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sessions = path.join(home, "sessions");
  fs.mkdirSync(sessions);
  const sessionId = "019ad10b-187b-7e8b-abcd-1234567890ab";
  const transcriptPath = path.join(sessions, `rollout-long-${sessionId}.jsonl`);
  const turnContext = (turn_id, approvals_reviewer) =>
    JSON.stringify({ type: "turn_context", payload: approvals_reviewer === undefined ? { turn_id } : { turn_id, approvals_reviewer } });
  const responseItem = `${JSON.stringify({ type: "response_item", payload: { text: "x".repeat(4096) } })}\n`;

  // Write turn_context records followed by > 4.5 MiB of ordinary response items (outside the old 4 MiB tail window).
  const fd = fs.openSync(transcriptPath, "w");
  try {
    fs.writeSync(fd, `${turnContext("manual", "user")}\n${turnContext("unknown")}\n${turnContext("automatic", "auto_review")}\n`);
    const repeatCount = Math.ceil((4.5 * 1024 * 1024) / Buffer.byteLength(responseItem));
    const batch = responseItem.repeat(64);
    for (let written = 0; written < repeatCount; written += 64) fs.writeSync(fd, batch);
  } finally {
    fs.closeSync(fd);
  }
  assert.ok(fs.statSync(transcriptPath).size > 4.5 * 1024 * 1024);

  function request(turnId, filePath = transcriptPath) {
    const h = new HookSource({ port: 0, token: "t" });
    h.ingest({
      agent: "codex",
      env: { codexHome: home },
      payload: {
        hook_event_name: "PermissionRequest", session_id: sessionId, turn_id: turnId,
        transcript_path: filePath, tool_name: "Bash", tool_use_id: "ask",
      },
    });
    return h.list()[0];
  }

  const automatic = request("automatic");
  assert.equal(automatic.status, "working");
  assert.equal(automatic.detail, "Automatic permission review");
  assert.equal(request("manual").status, "waiting");
  assert.equal(request("unknown").status, "waiting");
  assert.equal(request("unrecorded").status, "waiting");

  // A single oversized response item (> MAX_LINE_BYTES) after turn_context is skipped cleanly without hiding earlier records.
  const hugeLinePath = path.join(sessions, `rollout-huge-line-${sessionId}.jsonl`);
  const hugeFd = fs.openSync(hugeLinePath, "w");
  try {
    fs.writeSync(hugeFd, `${turnContext("automatic", "auto_review")}\n${turnContext("manual", "user")}\n`);
    fs.writeSync(hugeFd, '{"type":"response_item","payload":{"text":"');
    const pad = "a".repeat(64 * 1024);
    for (let n = 0; n < Math.ceil((MAX_LINE_BYTES + 256 * 1024) / pad.length); n++) fs.writeSync(hugeFd, pad);
    fs.writeSync(hugeFd, '"}}\n');
  } finally {
    fs.closeSync(hugeFd);
  }
  assert.equal(request("automatic", hugeLinePath).status, "working");
  assert.equal(request("manual", hugeLinePath).status, "waiting");
});

test("Codex transcript scanner handles chunk boundaries, UTF-8 splits, multi-chunk lines, latest turn_context, and corrupt lines", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-approval-edges-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sessions = path.join(home, "sessions");
  fs.mkdirSync(sessions);
  const sessionId = "019ad10b-187b-7e8b-abcd-1234567890ab";
  const turnContext = (payload) => JSON.stringify({ type: "turn_context", payload });

  function request(turnId, filePath) {
    const h = new HookSource({ port: 0, token: "t" });
    h.ingest({
      agent: "codex",
      env: { codexHome: home },
      payload: {
        hook_event_name: "PermissionRequest", session_id: sessionId, turn_id: turnId,
        transcript_path: filePath, tool_name: "Bash", tool_use_id: "ask",
      },
    });
    return h.list()[0];
  }

  // 1. Mid-file chunk boundary cuts directly through the "turn_context" token itself.
  const splitNeedlePath = path.join(sessions, `rollout-split-needle-${sessionId}.jsonl`);
  const splitNeedleLine = `${turnContext({ turn_id: "split-needle", approvals_reviewer: "auto_review" })}\n`;
  const needleCut = Buffer.from(splitNeedleLine).indexOf('"turn_context"') + 6;
  const needleTailLen = CHUNK_SIZE - (Buffer.byteLength(splitNeedleLine) - needleCut);
  fs.writeFileSync(splitNeedlePath, `{"type":"session_meta"}\n${splitNeedleLine}${"y".repeat(needleTailLen - 1)}\n`);
  assert.equal(request("split-needle", splitNeedlePath).status, "working");

  // 2. Chunk boundary cuts directly through a 4-byte UTF-8 emoji inside the turn_context line.
  const splitUtf8Path = path.join(sessions, `rollout-split-utf8-${sessionId}.jsonl`);
  const splitUtf8Line = `${turnContext({ note: "🚀é", turn_id: "split-utf8", approvals_reviewer: "auto_review" })}\n`;
  const emojiCut = Buffer.from(splitUtf8Line).indexOf(Buffer.from("🚀")) + 2;
  const utf8TailLen = CHUNK_SIZE - (Buffer.byteLength(splitUtf8Line) - emojiCut);
  fs.writeFileSync(splitUtf8Path, `${splitUtf8Line}${"z".repeat(utf8TailLen - 1)}\n`);
  assert.equal(request("split-utf8", splitUtf8Path).status, "working");

  // 3. A turn_context line longer than CHUNK_SIZE (spanning multiple chunks) still matches at start-of-file and mid-file.
  const multiChunkPath = path.join(sessions, `rollout-multi-chunk-${sessionId}.jsonl`);
  const bigTurnContext = turnContext({
    turn_id: "big-ctx",
    approvals_reviewer: "auto_review",
    instructions: "i".repeat(CHUNK_SIZE + 1024),
  });
  fs.writeFileSync(multiChunkPath, `${bigTurnContext}\n${JSON.stringify({ type: "response_item", payload: { ok: true } })}\n`);
  assert.equal(request("big-ctx", multiChunkPath).status, "working");

  const midMultiChunkPath = path.join(sessions, `rollout-mid-multi-chunk-${sessionId}.jsonl`);
  const hugeTurnContext = turnContext({
    turn_id: "mid-big-ctx",
    approvals_reviewer: "auto_review",
    instructions: "j".repeat(CHUNK_SIZE * 2 + 1024),
  });
  fs.writeFileSync(midMultiChunkPath, `{"type":"session_meta"}\n${hugeTurnContext}\n{"type":"response_item"}\n`);
  assert.equal(request("mid-big-ctx", midMultiChunkPath).status, "working");

  // 4. Exact chunk boundary immediately after a newline (right.length === 0 with carryChunks).
  const exactNlPath = path.join(sessions, `rollout-exact-nl-${sessionId}.jsonl`);
  const exactLine = `${turnContext({ turn_id: "exact-nl", approvals_reviewer: "auto_review" })}\n`;
  const exactTailLen = CHUNK_SIZE - Buffer.byteLength(exactLine);
  fs.writeFileSync(exactNlPath, `{"type":"session_meta"}\n${exactLine}${"k".repeat(exactTailLen - 1)}\n`);
  assert.equal(request("exact-nl", exactNlPath).status, "working");

  // 5. Empty and single-line files (without trailing newline) behave as expected.
  const emptyPath = path.join(sessions, `rollout-empty-${sessionId}.jsonl`);
  fs.writeFileSync(emptyPath, "");
  assert.equal(request("empty", emptyPath).status, "waiting");

  const singleLinePath = path.join(sessions, `rollout-single-${sessionId}.jsonl`);
  fs.writeFileSync(singleLinePath, turnContext({ turn_id: "solo", approvals_reviewer: "auto_review" }));
  assert.equal(request("solo", singleLinePath).status, "working");
  assert.equal(request("other", singleLinePath).status, "waiting");

  // 6. Multiple turn_context records for the same turn_id: the latest record wins; corrupt lines are ignored.
  const multiTurnPath = path.join(sessions, `rollout-multi-turn-${sessionId}.jsonl`);
  fs.writeFileSync(multiTurnPath, [
    turnContext({ turn_id: "auto-then-manual", approvals_reviewer: "auto_review" }),
    turnContext({ turn_id: "manual-then-auto", approvals_reviewer: "user" }),
    turnContext({ turn_id: "auto-then-unknown", approvals_reviewer: "auto_review" }),
    turnContext({ turn_id: "auto-then-manual", approvals_reviewer: "user" }),
    turnContext({ turn_id: "manual-then-auto", approvals_reviewer: "auto_review" }),
    turnContext({ turn_id: "auto-then-unknown" }),
    '{"type":"turn_context","payload":{"turn_id":"manual-then-auto","approvals_reviewer":"user"', // truncated JSON
    'not json at all "turn_context" "turn_context"',
  ].join("\n") + "\n");
  assert.equal(request("auto-then-manual", multiTurnPath).status, "waiting");
  assert.equal(request("manual-then-auto", multiTurnPath).status, "working");
  assert.equal(request("auto-then-unknown", multiTurnPath).status, "waiting");

  // 7. Symlink inside sessions/ pointing outside and path traversal are both rejected.
  const outsideTarget = path.join(home, `outside-${sessionId}.jsonl`);
  fs.writeFileSync(outsideTarget, `${turnContext({ turn_id: "sym", approvals_reviewer: "auto_review" })}\n`);
  const symlinkPath = path.join(sessions, `rollout-sym-${sessionId}.jsonl`);
  try {
    fs.symlinkSync(outsideTarget, symlinkPath);
    assert.equal(request("sym", symlinkPath).status, "waiting");
  } catch (err) {
    if (process.platform !== "win32" || err.code !== "EPERM") throw err;
    t.diagnostic("This Windows account cannot create file symlinks.");
  }
  assert.equal(request("sym", path.join(sessions, "..", `outside-${sessionId}.jsonl`)).status, "waiting");
});

test("subagent events stay on their parent, dedupe T3 workers, and never hide a pending card", () => {
  const h = new HookSource({ port: 0, token: "t" });
  const send = (agent, hook_event_name, session_id, fields = {}, env = {}) => h.ingest({ agent, env, payload: { hook_event_name, session_id, ...fields } });
  send("claude", "PermissionRequest", "main", { tool_use_id: "ask" });
  send("claude", "SubagentStart", "main", { agent_id: "helper" });
  send("claude", "SubagentStart", "main", { agent_id: "helper" });
  send("claude", "SubagentStop", "main", { agent_id: "helper-other" });
  send("claude", "SubagentStart", "main", { agent_id: "helper-other" });
  send("claude", "PostToolUse", "main", { agent_id: "helper", tool_use_id: "ask" });
  assert.deepEqual(h.subagents("claude:main"), ["claude:helper"]);
  assert.equal(h.list()[0].status, "waiting");
  send("claude", "SubagentStop", "main", { agent_id: "helper" });
  send("claude", "PostToolUse", "main", { agent_id: "helper", tool_use_id: "ask" });
  assert.deepEqual(h.subagents("claude:main"), []);
  assert.equal(h.list()[0].status, "waiting");

  const env = { t3ThreadId: "parent" };
  send("codex", "SubagentStart", "thread", { agent_id: "child-id" }, env);
  send("codex", "SubagentStart", "thread", { agent_id: "hook-only" }, env);
  const parent = { id: "t3:parent", source: "t3", status: "working" };
  const child = { id: "t3:child", source: "t3", agent: "codex", subagent: true, parentId: parent.id, providerThreadId: "child-id", status: "working" };
  const merged = mergeSessions({ t3: [parent, child], settings: { ...settings, showSubagents: false }, subagents: (id) => h.subagents(id) });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].subagentCount, 2);
});

test("T3 rows map to sessions with exact thread links", () => {
  const s = toSession({ threadId: "abc", runId: "r1", provider: "codex_5a", status: "waiting", requestedAt: "2026-12-04T10:00:00Z", completedAt: null, title: "T", project: "P", cwd: "/p", relationship: null, pendingRequests: 0, lastMessage: null }, "env1");
  assert.equal(s.agent, "codex");
  assert.equal(s.status, "waiting");
  assert.equal(s.open.url, "t3code://threads/env1/abc");
  const pending = toSession({ threadId: "b", runId: "r", provider: "claudeAgent", status: "running", requestedAt: "2026-12-04T10:00:00Z", pendingRequests: 1 }, "env1");
  assert.equal(pending.status, "waiting");
  assert.equal(agentName("acpRegistry_kiro_cli"), "kiro");
  assert.equal(agentName("muse"), "muse");
  assert.equal(agentName("fx"), "fx");
  assert.equal(agentName("acp_claudeAgent_1"), "claude");
  assert.equal(agentName("my_api_provider"), "my_api_provider");
  assert.equal(agentName("work-account", "provider-thread:provider:antigravity:native-thread:123"), "antigravity");
});

const T3_SCHEMA = `
  create table orchestration_v2_projection_runs(thread_id, run_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at);
  create table orchestration_v2_projection_threads(thread_id, title, project_id, payload_json, archived_at, deleted_at);
  create table projection_projects(project_id, title, workspace_root);
  create table orchestration_v2_projection_runtime_requests(thread_id, status);
  create table orchestration_v2_projection_messages(thread_id, role, updated_at, payload_json);
  create table orchestration_v2_projection_turn_items(turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json);
  create table orchestration_events(sequence integer primary key, aggregate_kind, stream_id, event_type, payload_json, occurred_at);
`;

test("T3 updates a thread's agent when its provider switches before or after a new run", { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-t3-provider-switch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "t3.sqlite");
  const sql = (statement) => fixtureSql(db, statement);
  const started = new Date(Date.now() - 8000).toISOString();
  const ended = new Date(Date.now() - 2000).toISOString();
  sql(`${T3_SCHEMA}
       insert into orchestration_v2_projection_threads values
         ('t-idle', 'Idle switch', null, '{"providerInstanceId":"codex_518d","modelSelection":{"instanceId":"codex_518d"}}', null, null),
         ('t-active', 'Active switch', null, '{"providerInstanceId":"codex_518d","modelSelection":{"instanceId":"codex_518d"}}', null, null),
         ('t-acp', 'ACP Kiro', null, '{"providerInstanceId":"acpRegistry_kiro_cli"}', null, null);
       insert into orchestration_v2_projection_runs values
         ('t-idle', 'r-idle-1', 1, 'codex_518d', 'provider-thread:provider:codex:native-thread:1', 'failed', '${started}', '${ended}'),
         ('t-active', 'r-active-1', 1, 'codex_518d', 'provider-thread:provider:codex:native-thread:2', 'running', '${started}', null),
         ('t-acp', 'r-acp-1', 1, 'acpRegistry_kiro_cli', 'provider-thread:provider:acpRegistry:native-thread:3', 'running', '${started}', null);`);

  const source = new T3Source({ db, envFile: path.join(dir, "missing-env"), recentMinutes: 60 });
  t.after(() => source.stop());
  async function poll() {
    const changed = once(source, "change", { signal: AbortSignal.timeout(2000) });
    source.poll();
    const [list] = await changed;
    return new Map(list.map((s) => [s.id, s]));
  }

  let byId = await poll();
  assert.equal(byId.get("t3:t-idle").agent, "codex");
  assert.equal(byId.get("t3:t-active").agent, "codex");
  assert.equal(byId.get("t3:t-acp").agent, "kiro");

  // Switching the thread's provider before a new run starts updates a finished/failed card right away,
  // while an actively running turn keeps the provider that is currently executing.
  sql(`update orchestration_v2_projection_threads
         set payload_json = '{"providerInstanceId":"claudeAgent","modelSelection":{"instanceId":"claudeAgent"}}'
         where thread_id in ('t-idle', 't-active');`);
  byId = await poll();
  assert.equal(byId.get("t3:t-idle").agent, "claude");
  assert.equal(byId.get("t3:t-active").agent, "codex");

  // Switching to an unrecognized custom provider does not fall back to the previous run's providerThreadId.
  sql(`update orchestration_v2_projection_threads
         set payload_json = '{"providerInstanceId":"custom-box","modelSelection":{"instanceId":"custom-box"}}'
         where thread_id = 't-idle';`);
  byId = await poll();
  assert.equal(byId.get("t3:t-idle").agent, "custom-box");

  // Once a new run starts on the switched provider, the active card reflects the new provider.
  sql(`insert into orchestration_v2_projection_runs values
         ('t-active', 'r-active-2', 2, 'antigravity', 'provider-thread:provider:antigravity:native-thread:4', 'running', '${new Date().toISOString()}', null);`);
  byId = await poll();
  assert.equal(byId.get("t3:t-active").agent, "antigravity");
});

test("T3 clears a finished run only when its latest visit covers the completion", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-t3-visits-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "t3.sqlite");
  const sql = (statement) => fixtureSql(db, statement, { query: /^\s*(select|with)\b/i.test(statement) });
  const completed = new Date(Date.now() - 5000).toISOString();
  const visitedBefore = new Date(Date.parse(completed) - 1000).toISOString();
  sql(`${T3_SCHEMA}
       insert into orchestration_v2_projection_threads values ('a', 'Test', null, '{}', null, null);
       insert into orchestration_v2_projection_runs values ('a', 'run-1', 1, 'claude', null, 'completed', '${visitedBefore}', '${completed}');
       insert into orchestration_events values (1, 'thread', 'a', 'thread.visited', '{"lastVisitedAt":"${visitedBefore}"}', '${visitedBefore}');`);
  const cards = () => mergeSessions({ t3: JSON.parse(sql(buildQuery(60))).map((row) => toSession(row, "env")), settings });
  assert.equal(cards().length, 1);
  sql(`insert into orchestration_events values (2, 'thread', 'a', 'thread.visited', '{"lastVisitedAt":"${completed}"}', '${completed}');`);
  assert.equal(cards().length, 0);
  sql(`insert into orchestration_v2_projection_runtime_requests values ('a', 'pending');`);
  assert.equal(cards()[0].status, "waiting");
  sql(`delete from orchestration_v2_projection_runtime_requests;
       insert into orchestration_events values (3, 'thread', 'a', 'thread.marked-unread', '{"lastVisitedAt":"${visitedBefore}"}', '${completed}');`);
  assert.equal(cards().length, 1);
});

test("T3 keeps active work and unresolved requests alongside the 60 most recent completions", { timeout: 5000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-t3-active-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "t3.sqlite");
  const sql = (statement) => fixtureSql(db, statement);
  const old = "2025-01-01T00:00:00.000Z";
  sql(`${T3_SCHEMA}
       with recursive counter(n) as (values (1) union all select n + 1 from counter where n < 61)
       insert into orchestration_v2_projection_runs
       select 'recent-' || n, 'run-' || n, 1, 'codex', null, 'completed', '${old}',
              strftime('%Y-%m-%dT%H:%M:%fZ', 'now', printf('-%d seconds', n)) from counter;
       insert into orchestration_events (aggregate_kind, stream_id, event_type, payload_json)
       select 'thread', thread_id, 'thread.visited', json_object('lastVisitedAt', completed_at)
       from orchestration_v2_projection_runs where run_id not in ('run-1', 'run-61');
       insert into orchestration_v2_projection_runs values
         ('waiting', 'waiting-run', 1, 'codex', null, 'waiting', '${old}', null),
         ('working', 'working-run', 1, 'codex', null, 'running', '${old}', null),
         ('pending', 'pending-run', 1, 'claude', null, 'completed', '${old}', '2025-01-01T00:00:01.000Z'),
         ('resolved', 'resolved-run', 1, 'claude', null, 'completed', '${old}', '${old}'),
         ('failed', 'failed-run', 1, 'claude', null, 'failed', '${old}', '${old}'),
         ('archived', 'archived-run', 1, 'codex', null, 'waiting', '${old}', null),
         ('superseded', 'first-run', 1, 'codex', null, 'waiting', '${old}', null),
         ('superseded', 'latest-run', 2, 'codex', null, 'completed', '${old}', '${old}');
       insert into orchestration_v2_projection_threads
       select distinct thread_id, thread_id, null, '{}', null, null from orchestration_v2_projection_runs;
       update orchestration_v2_projection_threads set archived_at = '${old}' where thread_id = 'archived';
       insert into orchestration_v2_projection_runtime_requests values
         ('pending', 'pending'), ('resolved', 'resolved'), ('failed', 'pending');`);

  const source = new T3Source({ db, envFile: path.join(dir, "missing-env"), recentMinutes: 60 });
  async function poll() {
    const changed = once(source, "change", { signal: AbortSignal.timeout(2000) });
    source.poll();
    const [t3] = await changed;
    assert.equal(t3.filter((s) => s.status === "ready").length, 60);
    const cards = mergeSessions({ t3, reviewed: { "run-1": true }, settings });
    return cards.map((s) => [s.id, s.status]);
  }
  assert.deepEqual(await poll(), [["t3:pending", "waiting"], ["t3:waiting", "waiting"], ["t3:working", "working"]]);

  sql(`update orchestration_v2_projection_runtime_requests set status = 'resolved' where thread_id = 'pending';
       update orchestration_v2_projection_threads set deleted_at = '${old}' where thread_id = 'recent-1';`);
  assert.deepEqual(await poll(), [["t3:waiting", "waiting"], ["t3:recent-61", "ready"], ["t3:working", "working"]]);
});

test("Codex usage-limit exhaustion turns Working into Failed while recoverable retries stay Working", () => {
  const h = new HookSource({ port: 0, token: "t" });
  const env = { codexOriginator: "Codex Desktop" };
  const sid = "019ad10b-187b-7e8b-abcd-1234567890ab";
  const send = (hook_event_name, fields = {}) =>
    h.ingest({ agent: "codex", env, payload: { hook_event_name, session_id: sid, cwd: "/repo/app", ...fields } });

  // Recoverable retry stays Working and clears when the retry succeeds.
  send("UserPromptSubmit", { turn_id: "turn-1", prompt: "Fix flaky parser" });
  assert.equal(h.list()[0].status, "working");
  send("PostModelRequest", {
    turn_id: "turn-1",
    status: "failed",
    error: "429 RESOURCE_EXHAUSTED: Rate limit reached for gpt-5. Please try again in 20s.",
  });
  let [s] = h.list();
  assert.equal(s.status, "working");
  assert.equal(s.detail, "Rate limited · retrying…");
  assert.equal(s.finishedAt, null);
  assert.equal(s.reviewKey, null);

  send("PostModelRequest", { turn_id: "turn-1", status: "failed", error: "529 server overloaded" });
  assert.equal(h.list()[0].status, "working");
  assert.equal(h.list()[0].detail, "Provider overloaded · retrying…");

  send("PostModelRequest", { turn_id: "turn-1", status: "completed" });
  assert.equal(h.list()[0].status, "working");
  assert.equal(h.list()[0].detail, null);

  // Subagent PostModelRequest failure never marks the parent thread failed.
  send("SubagentStart", { turn_id: "turn-1", agent_id: "worker-1" });
  send("PostModelRequest", {
    turn_id: "turn-1",
    agent_id: "worker-1",
    status: "failed",
    error: "You've hit your usage limit. Try again later.",
  });
  assert.equal(h.list()[0].status, "working");

  // Terminal usage-limit exhaustion moves the card to Failed with a concise reason (no Stop hook needed).
  send("PostModelRequest", {
    turn_id: "turn-1",
    status: "failed",
    error: "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:00 PM (https://example.test/reset).",
  });
  [s] = h.list();
  assert.equal(s.status, "error");
  assert.equal(s.detail, "Usage limit reached · resets 3:00 PM");
  assert.ok(s.finishedAt);
  assert.ok(s.reviewKey);
  assert.deepEqual(h.subagents(`codex:${sid}`), []);

  // Duplicate same-turn failure keeps the settled card stable, and SessionEnd preserves it for review.
  const firstFailed = s;
  send("PostModelRequest", { turn_id: "turn-1", status: "failed", error: "You've hit your usage limit." });
  assert.equal(h.list()[0], firstFailed);
  send("SessionEnd");
  assert.equal(h.list().length, 1);

  // A subsequent prompt starts a fresh Working state and ignores late failures from the prior turn.
  send("UserPromptSubmit", { turn_id: "turn-2", prompt: "Resume after reset" });
  [s] = h.list();
  assert.equal(s.status, "working");
  assert.equal(s.detail, null);
  assert.equal(s.finishedAt, null);
  assert.equal(s.reviewKey, null);
  send("PostModelRequest", { turn_id: "turn-1", status: "failed", error: "You've hit your usage limit." });
  assert.equal(h.list()[0].status, "working");

  // Workspace credit and spend cap variants also map cleanly.
  send("PostModelRequest", {
    turn_id: "turn-2",
    status: "failed",
    error: "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.",
  });
  assert.equal(h.list()[0].status, "error");
  assert.equal(h.list()[0].detail, "Out of credits");

  send("UserPromptSubmit", { turn_id: "turn-3", prompt: "Retry again" });
  send("Interrupt", { turn_id: "turn-3" });
  send("PostModelRequest", { turn_id: "turn-3", status: "failed", error: "You've hit your usage limit." });
  assert.equal(h.list()[0].status, "stopped");

  send("UserPromptSubmit", { turn_id: "turn-4", prompt: "Try the API" });
  send("PostModelRequest", {
    turn_id: "turn-4",
    status: "failed",
    error: "Your API project has reached its spend limit.",
  });
  assert.equal(h.list()[0].status, "error");
  assert.equal(h.list()[0].detail, "Spend cap reached");
});

test("Claude Code StopFailure extracts concise usage and billing reasons and recovers on the next prompt", () => {
  const h = new HookSource({ port: 0, token: "t" });
  const send = (hook_event_name, fields = {}) =>
    h.ingest({ agent: "claude", env: {}, payload: { hook_event_name, session_id: "cl-1", cwd: "/repo/app", ...fields } });

  send("UserPromptSubmit", { prompt: "Ship feature" });
  send("Notification", { notification_type: "rate_limit_retry" });
  assert.equal(h.list()[0].status, "working");

  send("StopFailure", {
    error: "rate_limit",
    error_details: "429 Too Many Requests",
    last_assistant_message: "You've hit your limit · resets 5pm",
  });
  let [s] = h.list();
  assert.equal(s.status, "error");
  assert.equal(s.detail, "Usage limit reached · resets 5pm");
  assert.ok(s.reviewKey);

  // Subsequent prompt starts a fresh Working state.
  send("UserPromptSubmit", { prompt: "Continue work" });
  [s] = h.list();
  assert.equal(s.status, "working");
  assert.equal(s.detail, null);
  assert.equal(s.reviewKey, null);

  // Missing last_assistant_message still yields a concise reason from structured StopFailure fields.
  send("StopFailure", { error: "rate_limit", error_details: "429 Too Many Requests" });
  assert.equal(h.list()[0].status, "error");
  assert.equal(h.list()[0].detail, "Rate limit reached");

  send("UserPromptSubmit", { prompt: "Check billing" });
  send("StopFailure", { error: "billing_error", error_details: "Your credit balance is too low" });
  assert.equal(h.list()[0].status, "error");
  assert.equal(h.list()[0].detail, "Out of credits");

  send("UserPromptSubmit", { prompt: "Check output tokens" });
  send("StopFailure", { error: "max_output_tokens" });
  assert.equal(h.list()[0].status, "error");
  assert.equal(h.list()[0].detail, "Output token limit reached");
});

test("T3 failed usage-limit runs report a concise reason while active retries stay working", { timeout: 5000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-t3-limits-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "t3.sqlite");
  const sql = (statement) => fixtureSql(db, statement, { query: /^\s*(select|with)\b/i.test(statement) });
  const started = new Date(Date.now() - 8000).toISOString();
  const ended = new Date(Date.now() - 2000).toISOString();
  sql(`create table orchestration_v2_projection_runs(thread_id, run_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at);
       create table orchestration_v2_projection_threads(thread_id, title, project_id, payload_json, archived_at, deleted_at);
       create table projection_projects(project_id, title, workspace_root);
       create table orchestration_v2_projection_runtime_requests(thread_id, status);
       create table orchestration_v2_projection_messages(thread_id, role, updated_at, payload_json);
       create table orchestration_v2_projection_turn_items(turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json);
       create table orchestration_events(sequence integer primary key, aggregate_kind, stream_id, event_type, payload_json, occurred_at);
       insert into orchestration_v2_projection_threads values ('t-retry', 'Retry thread', null, '{}', null, null);
       insert into orchestration_v2_projection_threads values ('t-limit', 'Limit thread', null, '{}', null, null);
       insert into orchestration_v2_projection_threads values ('t-generic', 'Generic fail', null, '{}', null, null);
       insert into orchestration_v2_projection_messages values ('t-limit', 'assistant', '${started}', '{"text":"Stale previous answer"}');
       insert into orchestration_v2_projection_messages values ('t-generic', 'assistant', '${started}', '{"text":"Stale previous answer"}');
       insert into orchestration_v2_projection_runs values ('t-retry', 'r-retry', 1, 'codex', null, 'running', '${started}', null);
       insert into orchestration_v2_projection_turn_items values ('ti-1', 't-retry', 'r-retry', 1, 'error', 'completed', '${started}', '{"type":"error","status":"completed","failure":{"class":"transport_error","code":"responseStreamDisconnected","message":"Stream disconnected","retryable":true},"retry":{"attempt":1,"maxAttempts":3,"retryDelayMs":2000}}');
       insert into orchestration_v2_projection_runs values ('t-limit', 'r-limit', 1, 'codex', null, 'failed', '${started}', '${ended}');
       insert into orchestration_v2_projection_turn_items values ('ti-2', 't-limit', 'r-limit', 1, 'error', 'failed', '${ended}', '{"type":"error","status":"failed","failure":{"class":"usage_limit","code":"usageLimitExceeded","message":"You''ve hit your usage limit. Try again at 6:00 PM.","retryable":false,"resetAt":"2026-12-07T23:00:00Z"}}');
       insert into orchestration_v2_projection_runtime_requests values ('t-limit', 'pending');
       insert into orchestration_v2_projection_runs values ('t-generic', 'r-generic', 1, 'claude', null, 'failed', '${started}', '${ended}');
       insert into orchestration_v2_projection_turn_items values ('ti-3', 't-generic', 'r-generic', 1, 'error', 'failed', '${ended}', '{"type":"error","status":"failed","failure":{"class":"provider_error","code":"-32603","message":"internal stack trace"}}');`);

  const byId = () => new Map(JSON.parse(sql(buildQuery(60))).map((row) => [row.threadId, toSession(row, "env")]));
  let rows = byId();
  assert.equal(rows.get("t-retry").status, "working");
  assert.equal(rows.get("t-limit").status, "error");
  assert.equal(rows.get("t-limit").detail, "Usage limit reached · resets 6:00 PM");
  assert.equal(rows.get("t-generic").status, "error");
  assert.equal(rows.get("t-generic").detail, null);

  // Starting a subsequent run on the failed thread returns it to Working.
  sql(`delete from orchestration_v2_projection_runtime_requests where thread_id = 't-limit';
       insert into orchestration_v2_projection_runs values ('t-limit', 'r-limit-2', 2, 'codex', null, 'running', '${new Date().toISOString()}', null);`);
  rows = byId();
  assert.equal(rows.get("t-limit").status, "working");
  assert.equal(rows.get("t-limit").reviewKey, "r-limit-2");

  // Older T3 schemas without orchestration_v2_projection_turn_items fall back cleanly.
  sql(`drop table orchestration_v2_projection_turn_items;`);
  const source = new T3Source({ db, envFile: path.join(dir, "missing-env"), recentMinutes: 60 });
  t.after(() => source.stop());
  const changed = once(source, "change", { signal: AbortSignal.timeout(2000) });
  source.poll();
  const [sessions] = await changed;
  assert.equal(source.hasTurnItems, false);
  assert.equal(sessions.find((s) => s.id === "t3:t-retry")?.status, "working");
  assert.equal(sessions.find((s) => s.id === "t3:t-generic")?.status, "error");
});

test("merge: reviewed and stale finished sessions drop out; waiting sorts first", () => {
  const now = Date.now();
  const base = { source: "t3", agent: "codex", title: "x", subagent: false, updatedAt: now };
  const t3 = [
    { ...base, id: "t3:a", status: "working" },
    { ...base, id: "t3:b", status: "ready", reviewKey: "rb", finishedAt: now },
    { ...base, id: "t3:c", status: "ready", reviewKey: "rc", finishedAt: now - 2 * 3600_000 },
    { ...base, id: "t3:d", status: "ready", reviewKey: "rd", finishedAt: now },
    { ...base, id: "t3:e", status: "waiting" },
    { ...base, id: "t3:f", status: "working", subagent: true },
  ];
  const out = mergeSessions({ t3, reviewed: { rd: now }, settings, now });
  assert.deepEqual(out.map((s) => s.id), ["t3:e", "t3:b", "t3:a", "t3:f"]);
  assert.equal(summarize(out).mood, "waiting");
  const noSubs = mergeSessions({ t3, reviewed: {}, settings: { ...settings, showSubagents: false }, now });
  assert.ok(!noSubs.some((s) => s.id === "t3:f"));
});

test("tool calls read as short progress lines", () => {
  assert.equal(toolDetail({ tool_name: "Edit", tool_input: { file_path: "/a/b/main.js" } }), "Editing main.js");
  assert.equal(toolDetail({ tool_name: "mcp__t3-code__request_secret", tool_input: {} }), "Using request secret (t3 code)");
  assert.equal(toolDetail({ tool_name: "exec_command", tool_input: { cmd: "git status" } }), "Running git status");
  assert.equal(toolDetail({ tool_name: "Grep", tool_input: { pattern: "foo" } }), "Searching for foo");
});

test("walk sheet metadata: frame size, durations, CopyOf, and feet per row", () => {
  const { parseAnim, measureRows } = require("../src/main/sprites");
  const xml = `<AnimData><Anims><Anim><Name>Idle</Name><FrameWidth>24</FrameWidth><FrameHeight>40</FrameHeight><Durations><Duration>30</Duration></Durations></Anim>
  <Anim><Name>Walk</Name><FrameWidth>32</FrameWidth><FrameHeight>32</FrameHeight><Durations><Duration>6</Duration><Duration>8</Duration></Durations></Anim>
  <Anim><Name>Run</Name><CopyOf>Walk</CopyOf></Anim></Anims></AnimData>`;
  assert.deepEqual(parseAnim(xml, "Walk"), { name: "Walk", fw: 32, fh: 32, durations: [6, 8] });
  assert.deepEqual(parseAnim(xml, "Run"), { name: "Walk", fw: 32, fh: 32, durations: [6, 8] });
  // 4×8 sheet, frame 2×4, 2 rows: an opaque pixel at (1,2) in row 0 and (0,1) in row 1.
  const w = 4, h = 8, bmp = Buffer.alloc(w * h * 4);
  bmp[((2) * w + 1) * 4 + 3] = 255;
  bmp[((4 + 1) * w + 0) * 4 + 3] = 255;
  assert.deepEqual(measureRows(bmp, w, h, 2, 4), [
    { foot: 2, cx: 1.5, top: 2, left: 1, right: 1 },
    { foot: 1, cx: 0.5, top: 1, left: 0, right: 0 },
  ]);
});

test("tray: running threads fold into one card; finished ones get their own", () => {
  const { trayEntries } = require("../src/main/sessions");
  const mk = (id, status) => ({ id, status });
  const shape = (r) => r.entries.map((e) => (e.type === "group" ? `group(${e.sessions.length})` : e.session.id));
  // 4 working + 1 ready: one Ready card and one "4 working" group.
  let r = trayEntries([mk("r1", "ready"), mk("w1", "working"), mk("w2", "working"), mk("w3", "working"), mk("w4", "working")]);
  assert.deepEqual(shape(r), ["r1", "group(4)"]);
  assert.equal(r.hidden, 0);
  // A single running thread is shown on its own.
  assert.deepEqual(shape(trayEntries([mk("w1", "working")])), ["w1"]);
  // Attention items fill the slots first; the group keeps the last one.
  r = trayEntries([mk("n1", "waiting"), mk("e1", "error"), mk("r1", "ready"), mk("r2", "ready"), mk("w1", "working"), mk("w2", "working")], { max: 3 });
  assert.deepEqual(shape(r), ["n1", "e1", "group(2)"]);
  assert.equal(r.hidden, 2);
  // Expanded: every thread individually.
  r = trayEntries([mk("r1", "ready"), mk("w1", "working"), mk("w2", "working")], { expanded: true });
  assert.deepEqual(shape(r), ["r1", "w1", "w2"]);
});

test("tray: waiting cards outrank the working group at every limit and overflow identifies hidden attention", () => {
  const { trayEntries } = require("../src/main/sessions");
  const waiting = Array.from({ length: 7 }, (_, i) => ({ id: `waiting-${i}`, status: "waiting" }));
  const working = { id: "working", status: "working" };
  const ready = { id: "ready", status: "ready" };
  const one = trayEntries([waiting[0], working], { max: 1 });
  assert.deepEqual(one.entries.map((e) => e.session.id), [waiting[0].id]);
  assert.equal(one.hidden, 1);
  assert.equal(one.hiddenAttention, undefined);

  for (let limit = 1; limit <= 6; limit++) {
    const sessions = [...waiting, ready, working];
    const collapsed = trayEntries(sessions, { max: limit });
    assert.deepEqual(collapsed.entries.map((e) => e.session), waiting.slice(0, limit));
    assert.equal(collapsed.hidden, sessions.length - limit);
    assert.equal(collapsed.hiddenAttention, "waiting");
  }
  const roomLimited = trayEntries([waiting[0], ready, working], { max: 6, room: 1 });
  assert.equal(roomLimited.hiddenAttention, "ready");
  const expanded = trayEntries([...waiting, working], { expanded: true });
  assert.equal(expanded.hidden, 2);
  assert.equal(expanded.hiddenAttention, "waiting");
});
