"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { stripHandlers, withOurHooks, withoutOurHooks } = require("../src/main/hooks-install");
const { HookSource, toolDetail } = require("../src/main/sources/hooks");
const { mergeSessions, summarize } = require("../src/main/sessions");
const { toSession } = require("../src/main/sources/t3");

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
  assert.equal(once.hooks.SubagentStop, undefined);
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

test("T3 rows map to sessions with exact thread links", () => {
  const s = toSession({ threadId: "abc", runId: "r1", provider: "codex_5a", status: "waiting", requestedAt: "2026-12-04T10:00:00Z", completedAt: null, title: "T", project: "P", cwd: "/p", relationship: null, pendingRequests: 0, lastMessage: null }, "env1");
  assert.equal(s.agent, "codex");
  assert.equal(s.status, "waiting");
  assert.equal(s.open.url, "t3code://threads/env1/abc");
  const pending = toSession({ threadId: "b", runId: "r", provider: "claudeAgent", status: "running", requestedAt: "2026-12-04T10:00:00Z", pendingRequests: 1 }, "env1");
  assert.equal(pending.status, "waiting");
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
