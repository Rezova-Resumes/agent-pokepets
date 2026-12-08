"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { withAntigravityHooks, withoutAntigravityHooks } = require("../src/main/hooks-install");
const { HookSource, defaultIsT3Hosted } = require("../src/main/sources/hooks");
const { agentName } = require("../src/main/sources/t3");
const { mergeSessions } = require("../src/main/sessions");

const id = "ec33ebf9-0cba-4100-8142-c61503f6c587";

function agentEvent(source, event, fields = {}, env = {}) {
  source.ingest({
    agent: "antigravity",
    env,
    payload: { hookEventName: event, conversationId: id, cwd: "/some/project", ...fields },
  });
  return source.list()[0];
}

test("Antigravity opt-in uses named hooks with the right handler shapes and preserves foreign definitions", () => {
  const foreign = { "my-checks": { enabled: false, Stop: [{ command: "./my-check.sh" }] } };
  const installed = withAntigravityHooks(foreign);
  const config = installed["agent-pokepets"];
  assert.deepEqual(installed["my-checks"], foreign["my-checks"]);
  assert.deepEqual(Object.keys(config), ["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop"]);
  assert.match(config.PreInvocation[0].command, /hook\.(?:sh'|ps1") antigravity PreInvocation$/);
  assert.equal(config.PreToolUse[0].matcher, "ask_question");
  assert.match(config.PreToolUse[0].hooks[0].command, /hook\.(?:sh'|ps1") antigravity PreToolUse$/);
  assert.equal(config.Stop[0].async, undefined);
  assert.deepEqual(withAntigravityHooks(installed), installed);
  config.enabled = false;
  assert.equal(withAntigravityHooks(installed)["agent-pokepets"].enabled, false);
  assert.deepEqual(withoutAntigravityHooks(installed), foreign);
  const collision = { "agent-pokepets": { Stop: [{ command: "custom" }] } };
  assert.throws(() => withAntigravityHooks(collision), /already in use/);
  assert.deepEqual(withoutAntigravityHooks(collision), collision);
  const mixed = withAntigravityHooks(foreign);
  mixed["agent-pokepets"].Stop.push({ command: "custom" });
  assert.throws(() => withAntigravityHooks(mixed), /already in use/);
  assert.deepEqual(withoutAntigravityHooks(mixed), mixed);
});

test("Antigravity transitions through work, exact questions, background work, completion, error and cancellation", () => {
  const source = new HookSource({ port: 0, token: "test" });
  const start = agentEvent(source, "SessionStart");
  assert.equal(start.status, "idle");
  assert.deepEqual(start.open, { kind: "app", bundleId: "com.google.antigravity" });
  const work = agentEvent(source, "PreInvocation", { invocationNum: 0, lastUserInput: "Review   changes" });
  assert.equal(work.status, "working");
  assert.equal(work.title, "Review changes");
  assert.equal(work.source, "antigravity");
  const tool = { name: "ask_question", id: "question-1" };
  const ask = agentEvent(source, "PreToolUse", { toolCall: tool });
  assert.equal(ask.status, "waiting");
  assert.equal(agentEvent(source, "PreToolUse", { toolCall: { name: "run_command", id: "shell" } }), ask);
  assert.equal(agentEvent(source, "PostToolUse", { toolCall: { ...tool, id: "different" } }), ask);
  assert.equal(agentEvent(source, "PostToolUse", { toolCall: tool }).status, "working");
  assert.equal(agentEvent(source, "Stop", { terminationReason: "NO_TOOL_CALL", fullyIdle: false }).status, "working");
  const done = agentEvent(source, "Stop", { terminationReason: "NO_TOOL_CALL", fullyIdle: true });
  assert.equal(done.status, "ready");
  assert.ok(done.reviewKey);
  assert.equal(agentEvent(source, "Stop", { terminationReason: "NO_TOOL_CALL", fullyIdle: true }), done);
  const followup = agentEvent(source, "PreInvocation", { invocationNum: 1, lastUserInput: "Check the next change" });
  assert.equal(followup.title, "Check the next change");
  assert.equal(followup.reviewKey, null);
  const failed = agentEvent(source, "Stop", { terminationReason: "ERROR", fullyIdle: true, error: "internal detail" });
  assert.equal(failed.status, "error");
  assert.notEqual(failed.detail, "internal detail");
  agentEvent(source, "PreInvocation", { invocationNum: 0 });
  const canceled = agentEvent(source, "Stop", { terminationReason: "USER_CANCELED", fullyIdle: false });
  assert.equal(canceled.status, "stopped");
  assert.equal(canceled.reviewKey, null);
  assert.equal(agentEvent(source, "PreInvocation", { conversationId: "malformed" }), canceled);
});

test("Antigravity reports concise token-budget and quota failures while keeping continuations working", () => {
  const source = new HookSource({ port: 0, token: "test" });
  agentEvent(source, "PreInvocation", { invocationNum: 0, lastUserInput: "Refactor module" });
  assert.equal(agentEvent(source, "Stop", { terminationReason: "NO_TOOL_CALL", fullyIdle: false }).status, "working");
  const stillActive = agentEvent(source, "Stop", {
    terminationReason: "ERROR",
    fullyIdle: false,
    error: "RESOURCE_EXHAUSTED: Quota exceeded.",
  });
  assert.equal(stillActive.status, "working");
  assert.equal(stillActive.reviewKey, null);

  const budget = agentEvent(source, "Stop", { terminationReason: "MAX_TOKEN_BUDGET_EXCEEDED", fullyIdle: true });
  assert.equal(budget.status, "error");
  assert.equal(budget.detail, "Token budget reached");
  assert.ok(budget.reviewKey);

  const resumed = agentEvent(source, "PreInvocation", { invocationNum: 1, lastUserInput: "Continue with smaller scope" });
  assert.equal(resumed.status, "working");
  assert.equal(resumed.detail, null);
  assert.equal(resumed.reviewKey, null);

  const quota = agentEvent(source, "Stop", {
    terminationReason: "ERROR",
    fullyIdle: true,
    error: "RESOURCE_EXHAUSTED: Quota exceeded. Try again at 4:00 PM.",
  });
  assert.equal(quota.status, "error");
  assert.equal(quota.detail, "Quota exceeded · resets 4:00 PM");

  const restarted = agentEvent(source, "PreInvocation", { invocationNum: 0, lastUserInput: "Try again" });
  assert.equal(restarted.status, "working");
  assert.equal(restarted.detail, null);
});

test("Antigravity CLI uses its terminal when detected and T3-hosted hooks avoid a duplicate card", () => {
  const source = new HookSource({ port: 0, token: "test", isT3Hosted: defaultIsT3Hosted });
  agentEvent(source, "PreInvocation", { invocationNum: 0 }, { bundleId: "com.t3tools.t3code" });
  agentEvent(source, "PreInvocation", { invocationNum: 0 }, { t3ThreadId: "thread" });
  assert.deepEqual(source.list(), []);
  assert.equal(source.t3Detail("thread").status, "working");
  assert.equal(agentName("antigravity_project"), "antigravity");
  const cli = agentEvent(source, "PreInvocation", {
    invocationNum: 0, transcriptPath: `/fake/.gemini/antigravity-cli/brain/${id}/transcript.jsonl`,
  }, { bundleId: "com.apple.Terminal" });
  assert.deepEqual(cli.open, { kind: "app", bundleId: "com.apple.Terminal" });
  assert.deepEqual(mergeSessions({ hooks: [cli], settings: { sources: { antigravity: false } } }), []);
});

test("Antigravity shell hook posts to the authenticated receiver and responds passively when unavailable", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets-antigravity-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const appDir = path.join(home, ".agent-pokepets");
  fs.mkdirSync(appDir);
  const win = process.platform === "win32";
  const script = path.resolve(__dirname, win ? "../assets/hook.ps1" : "../assets/hook.sh");
  const program = win ? require("../src/main/hooks-install").windowsPowerShellPath() : "/bin/sh";
  const args = win ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script] : [script];
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.T3CODE_THREAD_ID;
  delete env.CODEX_HOME;
  delete env.__CFBundleIdentifier;
  const run = (event, fields = {}) => spawnSync(program, [...args, "antigravity", event], {
    input: JSON.stringify({ hookEventName: event, conversationId: id, ...fields }),
    env,
    encoding: "utf8",
  });
  // A missing bridge must still satisfy Antigravity's stdout contract.
  for (const [event, result] of [["PreToolUse", { decision: "allow" }], ["Stop", { decision: "stop" }], ["PreInvocation", {}]]) {
    const response = run(event);
    assert.equal(response.status, 0);
    assert.deepEqual(JSON.parse(response.stdout), result);
  }
  // The blocking shell call above is fine for the offline case. Let the real listener
  // process events in this process while the shell runs asynchronously below.
  const { spawn } = require("node:child_process");
  const source = new HookSource({ port: 0, token: "fixture-token" });
  const listening = once(source, "listening");
  source.start();
  t.after(() => source.stop());
  await listening;
  fs.writeFileSync(path.join(appDir, "port"), String(source.port));
  fs.writeFileSync(path.join(appDir, "token"), "fixture-token");
  const changed = once(source, "change", { signal: AbortSignal.timeout(3000) });
  const child = spawn(program, [...args, "antigravity", "PreInvocation"], {
    env,
  });
  const exit = once(child, "close");
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (part) => (output += part));
  child.stdin.end(JSON.stringify({ hookEventName: "PreInvocation", conversationId: id, invocationNum: 0 }));
  const [, [code]] = await Promise.all([changed, exit]);
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(output), {});
  assert.equal(source.list()[0].status, "working");
});
