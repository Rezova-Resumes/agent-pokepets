"use strict";
// Quick Chat: what the composer offers and how a submission becomes exactly one T3 call.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const m = require("../src/main/quickchat/model");
const { QuickChat, describe: describeErr } = require("../src/main/quickchat/controller");
const { T3Connection } = require("../src/main/t3/connection");
const { CredentialStore } = require("../src/main/t3/credentials");
const { startFakeT3, testCipher } = require("./fixtures/fake-t3");
const shortcuts = require("../src/main/shortcuts");

// Shapes taken from T3 Code 0.1.13's real answers.
const CAPS = {
  runtimeMode: "approval-required",
  providers: [
    {
      providerInstanceId: "claudeAgent",
      driverKind: "claudeAgent",
      displayName: "Claude",
      models: [
        { id: "claude-opus-5-5", label: "Claude Opus 5.5", options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }, { id: "fastMode", values: [false, true] }] },
        { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
      ],
      constraints: [],
    },
    {
      providerInstanceId: "codex",
      driverKind: "codex",
      displayName: "Codex",
      models: [{ id: "gpt-6.2-sol", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"], default: "low" }, { id: "cyberAccessProgram", values: ["standard"], default: "standard" }, { id: "serviceTier", values: ["default", "priority"], default: "default" }] }],
      constraints: [],
    },
    { providerInstanceId: "grok", displayName: "Grok", models: [{ id: "grok-build" }], runtimeModes: ["approval-required", "auto", "full-access"], constraints: ["Provider instance is disabled."] },
    { providerInstanceId: "kiro_cli", displayName: "Kiro CLI", models: [{ id: "auto", options: [{ id: "mode", values: ["vibe", "autonomous"], default: "vibe" }, { id: "effortLevel", values: ["low", "high"], default: "low" }] }], runtimeModes: ["approval-required", "full-access"], constraints: [] },
    { providerInstanceId: "empty", displayName: "Empty", models: [], constraints: [] },
  ],
};
const PROJECTS = [
  { id: "p-old", title: "Old", workspaceRoot: "/x/old", pinnedAt: null, updatedAt: "2026-01-01T00:00:00Z" },
  { id: "p-new", title: "New", workspaceRoot: "/x/new", pinnedAt: null, updatedAt: "2026-12-01T00:00:00Z" },
  { id: "p-pin", title: "Pinned", workspaceRoot: "/x/pin", pinnedAt: "2026-11-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
  { id: "p-arch", title: "Archived", archivedAt: "2026-11-01T00:00:00Z" },
  { id: "p-scratch", title: "No project", workspaceRoot: "/x/.t3/scratch", updatedAt: "2025-01-01T00:00:00Z" },
];
const THREADS = {
  threads: [
    { threadId: "t-idle", title: "Idle one", status: "completed", runtimeMode: "approval-required", providerInstanceId: "codex", model: "gpt-6.2-sol" },
    { threadId: "t-busy", title: "Busy one", status: "running", runtimeMode: "approval-required", providerInstanceId: "claudeAgent" },
    { threadId: "t-full", title: "Full access one", status: "completed", runtimeMode: "full-access" },
    { threadId: "t-sub", title: "Worker", relationshipToParent: "subagent", runtimeMode: "approval-required" },
  ],
};
const RID = "pokepets-qc-00000000-0000-0000-0000-000000000001";
const build = (choice, extra = {}) => m.buildSubmission({ choice, access: "approval-required", caps: CAPS, projects: PROJECTS, threads: THREADS, clientRequestId: RID, ...extra });

// ---------- what the composer offers ----------

test("projects: scratch first, then pinned, recently used, by last update; archived left out", () => {
  const order = m.sortProjects(PROJECTS, ["p-old"]).map((p) => p.id);
  assert.deepEqual(order, ["p-scratch", "p-pin", "p-old", "p-new"]);
  const scratch = m.sortProjects(PROJECTS)[0];
  assert.deepEqual([scratch.title, scratch.scratch], ["No project", true]);
  // Without a scratch project in T3 yet, a stand-in launches with scratch: true.
  const none = m.sortProjects(PROJECTS.filter((p) => p.id !== "p-scratch"));
  assert.deepEqual([none[0].id, none[0].scratch], [m.SCRATCH_ID, true]);
});

test("a new scratch thread launches with scratch: true and no projectId", () => {
  const r = build({ prompt: "hi", projectId: m.SCRATCH_ID, providerInstanceId: "codex", model: "gpt-6.2-sol", runtimeMode: "approval-required" });
  assert.equal(r.args.scratch, true);
  assert.equal("projectId" in r.args, false);
  assert.throws(() => build({ prompt: "hi", projectId: m.SCRATCH_ID, threadId: "t-idle" }), /isn't in this project/);
});

test("providers: only ones that can start a thread now, with models", () => {
  assert.deepEqual(m.usableProviders(CAPS).map((p) => p.providerInstanceId), ["claudeAgent", "codex", "kiro_cli"]);
});

test("thinking effort is found across providers' option names; single-choice options are hidden", () => {
  const opus = m.modelOptions(CAPS.providers[0].models[0]);
  assert.equal(opus.effort.id, "effort");
  assert.equal(opus.effort.label, "Thinking");
  assert.deepEqual(opus.effort.values.map((v) => v.label), ["Low", "Medium", "High", "Extra high", "Max"]);
  assert.deepEqual(opus.others.map((o) => [o.id, o.label]), [["fastMode", "Fast mode"]]);
  const sol = m.modelOptions(CAPS.providers[1].models[0]);
  assert.equal(sol.effort.id, "reasoningEffort");
  assert.deepEqual(sol.others.map((o) => o.id), ["serviceTier"], "cyberAccessProgram has one value");
  assert.equal(m.modelOptions(CAPS.providers[3].models[0]).effort.id, "effortLevel");
  assert.equal(m.modelOptions({ id: "x", options: [{ id: "thought_level", values: ["low", "high"] }] }).effort.id, "thought_level");
  assert.equal(m.modelOptions(CAPS.providers[0].models[1]).effort, null);
});

test("an agent's own session mode is offered only to full-access sign-ins", () => {
  const kiro = CAPS.providers[3].models[0];
  assert.deepEqual(m.modelOptions(kiro, { access: "approval-required" }).others.map((o) => o.id), []);
  assert.deepEqual(m.modelOptions(kiro, { access: "full-access" }).others.map((o) => o.id), ["mode"]);
});

test("runtime modes stay within the grant and the provider's own list", () => {
  assert.deepEqual(m.allowedRuntimeModes("approval-required", CAPS.providers[0]), ["approval-required"]);
  assert.deepEqual(m.allowedRuntimeModes("auto", CAPS.providers[0]), ["approval-required", "auto-accept-edits", "auto"]);
  assert.deepEqual(m.allowedRuntimeModes("auto", CAPS.providers[3]), ["approval-required"]);
  assert.deepEqual(m.allowedRuntimeModes("full-access", CAPS.providers[3]), ["approval-required", "full-access"]);
  assert.deepEqual(m.allowedRuntimeModes("read-only", CAPS.providers[0]), []);
});

test("threads: subagents hidden, busy marked, ones above the grant blocked", () => {
  const list = m.threadChoices(THREADS, "approval-required");
  assert.deepEqual(list.map((t) => t.id), ["t-idle", "t-busy", "t-full"]);
  assert.equal(list.find((t) => t.id === "t-busy").busy, true);
  assert.match(list.find((t) => t.id === "t-full").blocked, /Full access/);
  assert.equal(m.threadChoices(THREADS, "full-access").find((t) => t.id === "t-full").blocked, null);
});

test("titles come from the first line, shortened", () => {
  assert.equal(m.titleFrom("  Fix the login bug\nmore detail"), "Fix the login bug");
  assert.equal(m.titleFrom("x".repeat(200)).length, 80);
  assert.ok(m.titleFrom("x".repeat(200)).endsWith("…"));
});

// ---------- turning choices into one call ----------

test("a new thread: one t3_thread_launch with the chosen model, changed options only, and the mode", () => {
  const r = build({ prompt: "  Fix it  ", projectId: "p-new", providerInstanceId: "claudeAgent", model: "claude-opus-5-5", options: { effort: "high", fastMode: false }, runtimeMode: "approval-required" });
  assert.equal(r.tool, "t3_thread_launch");
  assert.deepEqual(r.args, {
    projectId: "p-new",
    title: "Fix it",
    message: "Fix it",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] },
    runtimeMode: "approval-required",
    interactionMode: "default",
    clientRequestId: RID,
  });
});

test("an existing thread: t3_thread_send in queue mode, so a running agent is never steered or interrupted", () => {
  for (const id of ["t-idle", "t-busy"]) {
    const r = build({ prompt: "More", projectId: "p-new", threadId: id });
    assert.equal(r.tool, "t3_thread_send");
    assert.deepEqual(r.args, { threadId: id, message: "More", mode: "queue", clientRequestId: RID });
    assert.equal(r.summary.queued, id === "t-busy");
  }
});

test("submissions T3 didn't offer, or above the grant, are refused", () => {
  const ok = { prompt: "hi", projectId: "p-new", providerInstanceId: "claudeAgent", model: "claude-opus-5-5", runtimeMode: "approval-required" };
  const cases = [
    [{ ...ok, prompt: "   " }, /Type a message/],
    [{ ...ok, prompt: "x".repeat(120_001) }, /up to 120,000/],
    [{ ...ok, projectId: "p-unknown" }, /Pick a project/],
    [{ ...ok, projectId: "p-arch" }, /Pick a project/],
    [{ ...ok, providerInstanceId: "grok", model: "grok-build" }, /Pick a model/],
    [{ ...ok, providerInstanceId: "evil" }, /Pick a model/],
    [{ ...ok, model: "made-up" }, /isn't available/],
    [{ ...ok, runtimeMode: "full-access" }, /more than this sign-in allows/],
    [{ ...ok, runtimeMode: "yolo" }, /more than this sign-in allows/],
    [{ ...ok, options: { effort: "ludicrous" } }, /isn't a choice/],
    [{ ...ok, options: { injected: "x" } }, /isn't an option/],
    [{ ...ok, providerInstanceId: "kiro_cli", model: "auto", options: { mode: "autonomous" } }, /isn't an option/],
    [{ ...ok, threadId: "t-full" }, /more than this sign-in allows/],
    [{ ...ok, threadId: "t-sub" }, /isn't in this project/],
    [{ ...ok, threadId: "t-unknown" }, /isn't in this project/],
  ];
  for (const [choice, re] of cases) assert.throws(() => build(choice), re, JSON.stringify(choice).slice(0, 80));
  assert.throws(() => build(ok, { access: "read-only" }), /read only/);
  assert.throws(() => build(ok, { access: null }), /Connect T3 Code/);
  assert.throws(() => build(ok, { clientRequestId: "" }), /request id/);
  // Full access may pick an agent's session mode, and higher modes.
  const full = build({ ...ok, providerInstanceId: "kiro_cli", model: "auto", options: { mode: "autonomous" }, runtimeMode: "full-access" }, { access: "full-access" });
  assert.deepEqual(full.args.modelSelection.options, [{ id: "mode", value: "autonomous" }]);
});

// ---------- the controller against a fake T3 ----------

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pp-qc-test-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;

async function setup({ access = "approval-required" } = {}) {
  const t3 = await startFakeT3({ access });
  const launches = new Map(); // clientRequestId → threadId (T3 runs a request id once)
  t3.state.launchCount = 0;
  t3.state.tools.orchestrator_capabilities = (_a, tok) => ({ ...CAPS, runtimeMode: tok.access });
  t3.state.tools.t3_project_list = () => ({ projects: PROJECTS });
  t3.state.tools.t3_thread_list = () => THREADS;
  t3.state.tools.t3_thread_launch = (a) => {
    if (!launches.has(a.clientRequestId)) {
      t3.state.launchCount++;
      launches.set(a.clientRequestId, `thread-${launches.size + 1}`);
    }
    return { threadId: launches.get(a.clientRequestId), projectId: a.projectId, runId: "r", status: "starting" };
  };
  t3.state.tools.t3_thread_send = (a) => ({ threadId: a.threadId, messageId: "m", runId: "r", status: "queued", delivery: "queued" });
  const store = new CredentialStore({ file: path.join(tmp, `c${n++}.bin`), service: "s", cipher: testCipher() });
  const conn = new T3Connection({ store, clientName: "t", clientVersion: "0", home: t3.home, openExternal: (u) => t3.browser(u) });
  await conn.connect();
  let mem = {};
  const sent = [];
  const qc = new QuickChat({ connection: conn, memory: { get: () => mem, set: (v) => (mem = v) }, onSent: (x) => sent.push(x) });
  return { t3, conn, qc, sent, mem: () => mem, done: () => t3.close() };
}
const choice = { prompt: "Build it", projectId: "p-new", providerInstanceId: "claudeAgent", model: "claude-opus-5-5", options: { effort: "high" }, runtimeMode: "approval-required" };
const launchCalls = (t3) => t3.state.toolCalls.filter((c) => c.name === "t3_thread_launch");

test("load shows projects, usable providers and modes within the grant, and never a token", async () => {
  const s = await setup();
  try {
    const v = await s.qc.load();
    assert.equal(v.ready, true);
    assert.deepEqual(v.projects.map((p) => p.id), ["p-scratch", "p-pin", "p-new", "p-old"]);
    assert.deepEqual(v.providers.map((p) => p.id), ["claudeAgent", "codex", "kiro_cli"]);
    assert.deepEqual(v.providers[0].runtimeModes.map((x) => x.value), ["approval-required"]);
    assert.equal(JSON.stringify(v).includes("tok_"), false);
  } finally {
    await s.done();
  }
});

test("read-only and signed-out sign-ins can't send", async () => {
  const s = await setup({ access: "read-only" });
  try {
    assert.equal((await s.qc.load()).ready, false);
    const r = await s.qc.submit(choice);
    assert.equal(r.ok, false);
    assert.match(r.error, /read only/);
    await s.conn.disconnect();
    assert.equal((await s.qc.load()).ready, false);
    assert.equal(launchCalls(s.t3).length, 0);
  } finally {
    await s.done();
  }
});

test("a submission launches once, clears the draft, remembers choices and reports the card", async () => {
  const s = await setup();
  try {
    s.qc.setDraft("Build it");
    const r = await s.qc.submit(choice);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.result.threadId, "thread-1");
    assert.equal(s.qc.draft, "");
    assert.equal(launchCalls(s.t3).length, 1);
    const args = launchCalls(s.t3)[0].arguments;
    assert.match(args.clientRequestId, /^pokepets-qc-[0-9a-f-]{36}$/);
    assert.equal(args.runtimeMode, "approval-required");
    assert.deepEqual(s.mem().recentProjects, ["p-new"]);
    assert.equal(s.mem().model, "claude-opus-5-5");
    assert.deepEqual(s.mem().options["claudeAgent/claude-opus-5-5"], { effort: "high" });
    assert.equal(s.sent.length, 1);
    assert.equal(s.sent[0].summary.providerInstanceId, "claudeAgent");
  } finally {
    await s.done();
  }
});

test("double submits can't start two agents", async () => {
  const s = await setup();
  try {
    // Two at once: the second is refused while the first is in flight.
    const [a, b] = await Promise.all([s.qc.submit(choice), s.qc.submit(choice)]);
    assert.deepEqual([a.ok, b.ok].sort(), [false, true]);
    assert.match((a.ok ? b : a).error, /Already sending/);
    // The same message right after: refused for a few seconds.
    const again = await s.qc.submit(choice);
    assert.equal(again.ok, false);
    assert.match(again.error, /just sent/);
    assert.equal(s.t3.state.launchCount, 1);
  } finally {
    await s.done();
  }
});

test("after an unknown outcome, sending again reuses the request id, so T3 runs it once", async () => {
  const s = await setup();
  try {
    s.conn.cache.clear();
    await s.qc.load();
    // The launch runs on T3, but the answer is lost (the connection times out first).
    s.conn.client.timeoutMs = 200;
    s.t3.state.hooks.beforeTool = (name) => name === "t3_thread_launch" && new Promise((r) => setTimeout(r, 500));
    const first = await s.qc.submit(choice);
    assert.equal(first.ok, false);
    assert.match(first.error, /won't send it twice/);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(s.t3.state.launchCount, 1, "it did run on T3");
    s.t3.state.hooks.beforeTool = null;
    s.conn.client.timeoutMs = 15_000;
    const second = await s.qc.submit(choice);
    assert.equal(second.ok, true, second.error);
    const ids = launchCalls(s.t3).map((c) => c.arguments.clientRequestId);
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1], "same request id");
    assert.equal(s.t3.state.launchCount, 1, "still one agent");
    // A different message is a new submission with a new id.
    await s.qc.submit({ ...choice, prompt: "Something else" });
    assert.equal(s.t3.state.launchCount, 2);
  } finally {
    await s.done();
  }
});

test("after a confirmed session loss the launch is resent once with its request id, and runs once", async () => {
  const s = await setup();
  try {
    await s.qc.load();
    s.t3.dropSessions();
    const r = await s.qc.submit(choice);
    // T3 confirmed it didn't run, and the request id makes the resend safe: exactly one launch.
    assert.equal(r.ok, true, r.error);
    assert.equal(s.t3.state.launchCount, 1);
  } finally {
    await s.done();
  }
});

test("sending to an existing thread queues; blocked threads are refused before contacting T3", async () => {
  const s = await setup();
  try {
    const r = await s.qc.submit({ prompt: "Next", projectId: "p-new", threadId: "t-busy" });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.summary.queued, true);
    const send = s.t3.state.toolCalls.find((c) => c.name === "t3_thread_send");
    assert.equal(send.arguments.mode, "queue");
    const blocked = await s.qc.submit({ prompt: "Next", projectId: "p-new", threadId: "t-full" });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /more than this sign-in allows/);
    assert.equal(s.t3.state.toolCalls.filter((c) => c.name === "t3_thread_send").length, 1, "the blocked send never reached T3");
  } finally {
    await s.done();
  }
});

test("a refusal from T3 is shown, and sending again reuses the request id: a refusal isn't proof nothing ran", async () => {
  const s = await setup();
  try {
    const real = s.t3.state.tools.t3_thread_launch;
    s.t3.state.rawToolReply = (msg) =>
      msg.params.name === "t3_thread_launch"
        ? { body: { jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: JSON.stringify({ code: "invalid_request", message: "The project was not found." }) }] } } }
        : { body: { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(s.t3.state.tools[msg.params.name](msg.params.arguments, { access: "approval-required" })) }] } } };
    const r = await s.qc.submit(choice);
    assert.equal(r.ok, false);
    assert.match(r.error, /T3 Code: The project was not found/);
    s.t3.state.rawToolReply = null;
    s.t3.state.tools.t3_thread_launch = real;
    assert.equal((await s.qc.submit(choice)).ok, true);
    const ids = launchCalls(s.t3).map((c) => c.arguments.clientRequestId);
    assert.equal(ids[0], ids[1]);
  } finally {
    await s.done();
  }
});

test("error messages never claim something wasn't sent when it might have been", () => {
  const { T3Unavailable } = require("../src/main/t3/server");
  const { McpNotExecutedError } = require("../src/main/t3/mcp");
  assert.match(describeErr(new T3Unavailable("T3 Code didn't answer in time.")), /may still have received it/);
  assert.match(describeErr(new McpNotExecutedError()), /nothing was sent/);
});

test("several uncertain submissions each keep their request id, whatever is sent in between", async () => {
  const s = await setup();
  try {
    await s.qc.load();
    // Three different messages; T3 runs each, but every answer is lost.
    s.conn.client.timeoutMs = 150;
    s.t3.state.hooks.beforeTool = (name) => name === "t3_thread_launch" && new Promise((r) => setTimeout(r, 400));
    const prompts = ["First", "Second", "Third"];
    for (const p of prompts) assert.equal((await s.qc.submit({ ...choice, prompt: p })).ok, false);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(s.t3.state.launchCount, 3);
    s.t3.state.hooks.beforeTool = null;
    s.conn.client.timeoutMs = 15_000;
    // A different, successful message in between doesn't drop the others' ids.
    assert.equal((await s.qc.submit({ ...choice, prompt: "Unrelated" })).ok, true);
    assert.equal(s.t3.state.launchCount, 4);
    // Retrying the first three, in another order: T3 sees their original ids, no new agents.
    for (const p of ["Third", "First", "Second"]) assert.equal((await s.qc.submit({ ...choice, prompt: p })).ok, true);
    assert.equal(s.t3.state.launchCount, 4);
    const byPrompt = new Map();
    for (const c of launchCalls(s.t3)) byPrompt.set(c.arguments.message, [...(byPrompt.get(c.arguments.message) ?? []), c.arguments.clientRequestId]);
    for (const p of prompts) assert.equal(new Set(byPrompt.get(p)).size, 1, `${p} kept one id`);
    // After a success, the same message is a new submission with a new id.
    await new Promise((r) => setTimeout(r, 0));
    s.qc.lastSent = null;
    await s.qc.submit({ ...choice, prompt: "First" });
    assert.equal(new Set(launchCalls(s.t3).filter((c) => c.arguments.message === "First").map((c) => c.arguments.clientRequestId)).size, 2);
  } finally {
    await s.done();
  }
});

test("a T3 error on a send to an existing thread keeps its request id too", async () => {
  const s = await setup();
  try {
    s.t3.state.rawToolReply = (msg) =>
      msg.params.name === "t3_thread_send"
        ? { body: { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "internal error" } } }
        : { body: { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(s.t3.state.tools[msg.params.name](msg.params.arguments, { access: "approval-required" })) }] } } };
    const c = { prompt: "Next", projectId: "p-new", threadId: "t-idle" };
    assert.equal((await s.qc.submit(c)).ok, false);
    s.t3.state.rawToolReply = null;
    assert.equal((await s.qc.submit(c)).ok, true);
    const ids = s.t3.state.toolCalls.filter((x) => x.name === "t3_thread_send").map((x) => x.arguments.clientRequestId);
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1]);
  } finally {
    await s.done();
  }
});

// ---------- the shortcut ----------

test("Quick Chat is ⌥Space, configurable, and starts on ⌃⌥Q when a known app is running", () => {
  const def = shortcuts.SHORTCUTS.find((s) => s.id === "quickChat");
  assert.equal(def.accelerator, "Alt+Space");
  assert.equal(shortcuts.validateAccelerator(def.accelerator).ok, true);
  assert.equal(shortcuts.validateAccelerator(def.fallback).ok, true);
  assert.equal(shortcuts.SHORTCUTS[0].accelerator, "Control+Alt+P", "the pet shortcut is unchanged");
  assert.equal(shortcuts.firstRunAccelerator("quickChat", undefined, ["com.openai.chat"]), "Control+Alt+Q");
  assert.equal(shortcuts.firstRunAccelerator("quickChat", {}, ["com.raycast.macos"]), "Control+Alt+Q");
  assert.equal(shortcuts.firstRunAccelerator("quickChat", {}, ["com.apple.finder"]), null);
  // Once configured, a user's choice is kept.
  assert.equal(shortcuts.firstRunAccelerator("quickChat", { quickChat: { enabled: true, accelerator: "Alt+Space" } }, ["com.openai.chat"]), null);
  assert.equal(shortcuts.firstRunAccelerator("togglePet", {}, ["com.openai.chat"]), null);
  const dev = shortcuts.defaultShortcutSettings({ dev: true });
  assert.deepEqual(dev.quickChat, { enabled: false, accelerator: "Alt+Space" }, "off in development builds");
  assert.throws(() => shortcuts.updateShortcut(shortcuts.defaultShortcutSettings(), "quickChat", { keys: { code: "KeyP", ctrlKey: true, altKey: true } }), /already “Show or hide pet”/);
  const off = shortcuts.updateShortcut(shortcuts.defaultShortcutSettings(), "quickChat", { enabled: false });
  assert.equal(off.quickChat.enabled, false);
  assert.equal(off.togglePet.enabled, true);
});
