"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { stripHandlers, withOurHooks, withoutOurHooks } = require("../src/main/hooks-install");
const { HookSource, toolDetail } = require("../src/main/sources/hooks");
const { CodexReadSource } = require("../src/main/sources/codex-read");
const { mergeSessions, summarize } = require("../src/main/sessions");
const { buildQuery, toSession } = require("../src/main/sources/t3");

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
  const once = withOurHooks(config, "codex", { removeAgentPet: true });
  const twice = withOurHooks(once, "codex", { removeAgentPet: true });
  assert.deepEqual(once, twice);
  assert.equal(once.model, "x");
  assert.equal(once.hooks.Stop[0].hooks[0].command, "node impeccable.mjs"); // position kept (Codex trust is positional)
  assert.equal(once.hooks.Stop.length, 2);
  assert.ok(once.hooks.Stop[1].hooks[0].command.includes("/.agent-pokepets/hook.sh"));
  assert.equal(once.hooks.SubagentStop.length, 1);
  assert.ok(once.hooks.SubagentStop[0].hooks[0].command.includes("/.agent-pokepets/hook.sh"));
  assert.equal(once.hooks.Interrupt[0].hooks[0].timeout, 2);
  assert.ok(once.hooks.SessionEnd && once.hooks.PostToolUse && once.hooks.SubagentStart);
  const claude = withOurHooks({}, "claude").hooks;
  assert.ok(claude.Elicitation && claude.ElicitationResult && claude.PostToolUse && claude.PostToolUseFailure);
  const kept = withOurHooks(config, "codex");
  assert.ok(JSON.stringify(kept).includes("AgentPet.app"));
  const removed = withoutOurHooks(once);
  assert.ok(!JSON.stringify(removed).includes("agent-pokepets"));
  assert.equal(removed.hooks.Stop.length, 1);
  assert.deepEqual(stripHandlers(undefined, () => true), {});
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
  const sql = (statement) => execFileSync("/usr/bin/sqlite3", [db, statement]);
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
});

test("T3 clears a finished run only when its latest visit covers the completion", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-t3-visits-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "t3.sqlite");
  const sql = (statement) => execFileSync("/usr/bin/sqlite3", ["-json", db, statement], { encoding: "utf8" });
  const completed = new Date(Date.now() - 5000).toISOString();
  const visitedBefore = new Date(Date.parse(completed) - 1000).toISOString();
  sql(`create table orchestration_v2_projection_runs(thread_id, run_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at);
       create table orchestration_v2_projection_threads(thread_id, title, project_id, payload_json, archived_at, deleted_at);
       create table projection_projects(project_id, title, workspace_root);
       create table orchestration_v2_projection_runtime_requests(thread_id, status);
       create table orchestration_v2_projection_messages(thread_id, role, updated_at, payload_json);
       create table orchestration_events(sequence integer primary key, aggregate_kind, stream_id, event_type, payload_json);
       insert into orchestration_v2_projection_threads values ('a', 'Test', null, '{}', null, null);
       insert into orchestration_v2_projection_runs values ('a', 'run-1', 1, 'claude', null, 'completed', '${visitedBefore}', '${completed}');
       insert into orchestration_events values (1, 'thread', 'a', 'thread.visited', '{"lastVisitedAt":"${visitedBefore}"}');`);
  const cards = () => mergeSessions({ t3: JSON.parse(sql(buildQuery(60))).map((row) => toSession(row, "env")), settings });
  assert.equal(cards().length, 1);
  sql(`insert into orchestration_events values (2, 'thread', 'a', 'thread.visited', '{"lastVisitedAt":"${completed}"}');`);
  assert.equal(cards().length, 0);
  sql(`insert into orchestration_v2_projection_runtime_requests values ('a', 'pending');`);
  assert.equal(cards()[0].status, "waiting");
  sql(`delete from orchestration_v2_projection_runtime_requests;
       insert into orchestration_events values (3, 'thread', 'a', 'thread.marked-unread', '{"lastVisitedAt":"${visitedBefore}"}');`);
  assert.equal(cards().length, 1);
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

test("hook providers: each round-trips through apply, inspect and remove", () => {
  const { PROVIDERS, install, uninstall } = require("../src/main/hooks-install");
  const foreign = { version: 1, model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "node other.mjs" }] }] } };
  for (const [id, p] of Object.entries(PROVIDERS)) {
    assert.ok(p.label && ["core", "optional"].includes(p.tier) && p.file && p.detectDir, id);
    assert.equal(p.inspect(foreign).installed, false, id);
    const on = p.apply(foreign, {});
    assert.equal(p.inspect(on).installed, true, id);
    assert.deepEqual(p.apply(on, {}), on, id);
    assert.deepEqual(p.remove(on), foreign, id);
  }
  assert.deepEqual(Object.keys(PROVIDERS).filter((id) => PROVIDERS[id].tier === "core"), ["claude", "codex"]);
  assert.throws(() => install({ provider: "nope" }), /Unknown hook provider/);
  assert.throws(() => uninstall({ provider: "toString" }), /Unknown hook provider/);
});

test("hook installs: Gemini uses millisecond sync handlers, Cursor its versioned step map", () => {
  const { withCursorHooks, withoutCursorHooks } = require("../src/main/hooks-install");
  const gemini = withOurHooks({ mcpServers: {} }, "gemini");
  const handler = gemini.hooks.BeforeTool[0].hooks[0];
  assert.equal(handler.timeout, 2000);
  assert.equal(handler.async, undefined);
  assert.ok(handler.command.endsWith(" gemini"));
  assert.deepEqual(Object.keys(gemini.hooks), ["SessionStart", "BeforeAgent", "BeforeTool", "AfterTool", "Notification", "AfterAgent", "SessionEnd"]);

  const mine = { version: 1, hooks: { stop: [{ command: "./audit.sh" }] } };
  const cursor = withCursorHooks(mine);
  assert.deepEqual(withCursorHooks(cursor), cursor);
  assert.equal(cursor.hooks.stop[0].command, "./audit.sh");
  assert.ok(cursor.hooks.stop[1].command.endsWith(" cursor"));
  assert.ok(cursor.hooks.beforeSubmitPrompt && cursor.hooks.preToolUse && cursor.hooks.sessionEnd);
  assert.deepEqual(withoutCursorHooks(cursor), mine);
  assert.equal(withCursorHooks({}).version, 1);
});

test("hook events: Cursor and Gemini CLI map onto shared session events", () => {
  const h = new HookSource({ port: 0, token: "t" });
  const env = { t3ThreadId: "", bundleId: "com.todesktop.230313mzl4w4u92", termProgram: "", codexHome: "", codexOriginator: "" };
  const cursor = (p) => h.ingest({ agent: "cursor", payload: { conversation_id: "c1", generation_id: "g1", cursor_version: "3.31.15", workspace_roots: ["/w/app"], ...p }, env });
  cursor({ hook_event_name: "beforeSubmitPrompt", prompt: "Fix the build" });
  let s = h.list()[0];
  assert.equal(s.id, "cursor:c1");
  assert.equal(s.status, "working");
  assert.equal(s.title, "Fix the build");
  assert.equal(s.project, "app");
  assert.equal(s.host, "Cursor");
  cursor({ hook_event_name: "preToolUse", tool_name: "Shell", tool_input: { command: "npm test" }, tool_use_id: "t1" });
  assert.equal(h.list()[0].detail, "Running npm test");
  cursor({ hook_event_name: "preToolUse", tool_name: "Shell", tool_input: { command: "ls" }, tool_use_id: "t2", parent_tool_call_id: "p" });
  assert.equal(h.list()[0].detail, "Running npm test"); // subagent tool calls don't drive the parent
  cursor({ hook_event_name: "stop", status: "completed", input_tokens: 10 });
  assert.equal(h.list()[0].status, "ready");
  cursor({ hook_event_name: "beforeSubmitPrompt", generation_id: "g2", prompt: "Again" });
  cursor({ hook_event_name: "stop", generation_id: "g2", status: "aborted" });
  assert.equal(h.list()[0].status, "stopped");

  // Cursor re-runs Claude Code's user hooks with its own payload; only the Cursor hook counts.
  h.ingest({ agent: "claude", payload: { conversation_id: "c2", session_id: "c2", cursor_version: "3.31.15", hook_event_name: "beforeSubmitPrompt", prompt: "x" }, env });
  assert.equal(h.list().length, 1);

  const term = { ...env, bundleId: "com.mitchellh.ghostty" };
  const gemini = (p) => h.ingest({ agent: "gemini", payload: { session_id: "s1", cwd: "/w/cli", transcript_path: "/t", ...p }, env: term });
  gemini({ hook_event_name: "BeforeAgent", prompt: "Explain this repo" });
  s = h.list().find((x) => x.id === "gemini:s1");
  assert.equal(s.status, "working");
  assert.equal(s.title, "Explain this repo");
  assert.equal(s.host, "Ghostty");
  gemini({ hook_event_name: "BeforeTool", tool_name: "run_shell_command", tool_input: { command: "git log" } });
  assert.equal(h.list().find((x) => x.id === "gemini:s1").detail, "Running git log");
  gemini({ hook_event_name: "Notification", notification_type: "ToolPermission", message: "Allow?" });
  assert.equal(h.list().find((x) => x.id === "gemini:s1").status, "waiting");
  gemini({ hook_event_name: "AfterTool", tool_name: "run_shell_command" });
  assert.equal(h.list().find((x) => x.id === "gemini:s1").status, "working");
  gemini({ hook_event_name: "AfterAgent", prompt: "Explain this repo", prompt_response: "It is a pet." });
  s = h.list().find((x) => x.id === "gemini:s1");
  assert.equal(s.status, "ready");
  assert.equal(s.detail, "It is a pet.");
  assert.equal(s.title, "Explain this repo");
});
