"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { pathToFileURL } = require("node:url");
const { HookSource } = require("../src/main/sources/hooks");
const { normalizeClineHook, clineSessionTitle, CLINE_HOOK_EVENTS } = require("../src/main/sources/cline-pi");
const { clineHookFiles } = require("../src/main/hooks-install");

const tmpHome = t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets cline pi "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
};

async function startSource(t, home) {
  const source = new HookSource({ port: 0, token: "fixture" });
  t.after(() => source.stop());
  source.start();
  await once(source, "listening");
  const bridge = path.join(home, ".agent-pokepets");
  fs.mkdirSync(bridge, { recursive: true });
  fs.writeFileSync(path.join(bridge, "port"), String(source.port));
  fs.writeFileSync(path.join(bridge, "token"), "fixture");
  return source;
}

// Shapes captured from Cline CLI 3.0.76 (SDK hooks); tool events follow the SDK's payload types.
const base = (hookName, extra = {}) => ({
  clineVersion: "", timestamp: new Date().toISOString(), taskId: "conv_1", sessionContext: { rootSessionId: "root-1" },
  workspaceRoots: ["/work/proj"], workspaceInfo: { rootPath: "/work/proj", hint: "proj" }, userId: "you",
  agent_id: "agent_1", parent_agent_id: null, hookName, ...extra,
});

test("Cline payloads map to card events, use the root session, and skip subagents", () => {
  const norm = p => normalizeClineHook(p, () => undefined);
  assert.deepEqual(norm(base("agent_start", { taskStart: { taskMetadata: {} } })), { hook_event_name: "UserPromptSubmit", session_id: "root-1", cwd: "/work/proj", prompt: undefined });
  assert.equal(norm(base("prompt_submit", { userPromptSubmit: { prompt: "Fix it", attachments: [] } })).prompt, "Fix it");
  assert.deepEqual(norm(base("tool_call", { tool_call: { id: "c1", name: "run_commands", input: { commands: ["npm test", { command: "npm run lint" }] } } })),
    { hook_event_name: "PreToolUse", session_id: "root-1", cwd: "/work/proj", tool_name: "bash", tool_input: { command: "npm test && npm run lint" }, tool_use_id: "c1" });
  assert.equal(norm(base("tool_result", { tool_result: { id: "c1" } })).tool_use_id, "c1");
  assert.equal(norm(base("agent_end", { turn: { status: "completed" } })).hook_event_name, "Stop");
  assert.equal(norm(base("agent_end", { turn: { status: "aborted" } })).hook_event_name, "Interrupt");
  assert.equal(norm(base("agent_end", { turn: { status: "mistake_limit" } })).hook_event_name, "StopFailure");
  assert.equal(norm(base("agent_error", { error: { name: "Error", message: "429 rate limited" } })).message, "429 rate limited");
  assert.equal(norm(base("agent_abort")).hook_event_name, "Interrupt");
  assert.equal(norm(base("session_shutdown")).hook_event_name, "SessionEnd");
  // The older extension format: PascalCase names and preToolUse fields.
  assert.deepEqual(norm({ hookName: "PreToolUse", taskId: "t", workspaceRoots: ["/w"], preToolUse: { toolName: "read_file", parameters: { path: "a.js" } } }),
    { hook_event_name: "PreToolUse", session_id: "t", cwd: "/w", tool_name: "read_file", tool_input: { path: "a.js" }, tool_use_id: undefined });
  assert.equal(norm(base("tool_call", { parent_agent_id: "agent_0", tool_call: { name: "x" } })), null);
  assert.equal(norm(base("pre_compact")), null);
  assert.equal(norm({ hookName: "agent_start" }), null);
});

test("a Cline run start takes its title from the session manifest, never outside the sessions folder", t => {
  const home = tmpHome(t);
  const dir = path.join(home, ".cline", "data", "sessions", "1797_ab");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "1797_ab.json"), JSON.stringify({ prompt: "Fix the login bug", metadata: { title: "Fix login" } }));
  assert.equal(clineSessionTitle("1797_ab", { home, env: {} }), "Fix login");
  assert.equal(normalizeClineHook({ ...base("agent_start"), sessionContext: { rootSessionId: "1797_ab" } }, id => clineSessionTitle(id, { home, env: {} })).prompt, "Fix login");
  for (const id of ["..", "../x", "a/b", "missing"]) assert.equal(clineSessionTitle(id, { home, env: {} }), undefined, id);
  if (process.platform !== "win32") {
    // A manifest that is a link to some other file isn't followed.
    const linked = path.join(home, ".cline", "data", "sessions", "1797_cd");
    fs.mkdirSync(linked);
    fs.writeFileSync(path.join(home, "elsewhere.json"), JSON.stringify({ metadata: { title: "Not a Cline file" } }));
    fs.symlinkSync(path.join(home, "elsewhere.json"), path.join(linked, "1797_cd.json"));
    assert.equal(clineSessionTitle("1797_cd", { home, env: {} }), undefined);
  }
});

test("a Cline completion carrying a very large reply still finishes its card", async t => {
  const home = tmpHome(t);
  const source = await startSource(t, home);
  const post = body => new Promise((resolve, reject) => {
    const req = require("node:http").request({ host: "127.0.0.1", port: source.port, path: "/hook?agent=cline", method: "POST",
      headers: { "X-PokePets-Token": "fixture", "Content-Type": "application/json" } }, res => { res.resume(); res.on("end", resolve); });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
  await post(base("agent_start"));
  await post(base("agent_end", { turn: { status: "completed", outputText: "x".repeat(600 * 1024) } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(source.list().find(s => s.id === "cline:root-1")?.status, "ready");
});

test("Cline hook files are one passive script per event on each platform", () => {
  const posix = clineHookFiles({ platform: "darwin", dir: "/h/.cline/hooks", hookPath: "/h/it's/hook.sh" });
  assert.deepEqual(posix.map(f => path.basename(f.file)), CLINE_HOOK_EVENTS);
  assert.match(posix[0].content, /^#!\/bin\/sh\n# Agent PokePets[^\n]*\nexec '\/h\/it'\\''s\/hook\.sh' cline TaskStart\n$/);
  const win = clineHookFiles({ platform: "win32", dir: "C:\\h\\.cline\\hooks", hookPath: "C:\\it's\\hook.ps1" });
  assert.deepEqual(win.map(f => path.win32.basename(f.file)), CLINE_HOOK_EVENTS.map(e => `${e}.ps1`));
  assert.match(win[3].content, /\n& 'C:\\it''s\\hook\.ps1' cline PreToolUse\nexit 0\n$/);
});

test("Cline hooks install as executables, refuse a name in use, report every event and uninstall cleanly", { skip: process.platform === "win32" }, async t => {
  const home = tmpHome(t);
  // A configured proxy must never see hook traffic: these point at a closed port.
  const dead = "http://127.0.0.1:9";
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, http_proxy: dead, HTTP_PROXY: dead, all_proxy: dead, ALL_PROXY: dead };
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [require.resolve("../src/main/hooks-install"), ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  const dir = path.join(home, ".cline", "hooks");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "PreToolUse"), "#!/bin/sh\necho mine\n");
  fs.writeFileSync(path.join(dir, "TaskStart.py"), "print('mine')\n");
  assert.equal(cli("status").cline.conflict, true);
  assert.throws(() => cli("install", "--cline"), /Another file already exists/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["PreToolUse", "TaskStart.py"]);
  fs.rmSync(path.join(dir, "PreToolUse"));

  const installed = cli("install", "--cline").cline;
  assert.deepEqual([installed.installed, installed.partial, installed.conflict], [true, false, undefined]);
  for (const event of CLINE_HOOK_EVENTS) assert.equal(fs.statSync(path.join(dir, event)).mode & 0o111, 0o111, event);
  assert.equal(cli("install", "--cline").cline.installed, true);

  const source = await startSource(t, home);
  async function run(event, payload) {
    const child = spawn(path.join(dir, event), [], { cwd: home, env });
    let stdout = "";
    child.stdout.on("data", d => stdout += d);
    child.stdin.end(JSON.stringify(payload));
    assert.deepEqual(await once(child, "close"), [0, null]);
    // Cline obeys PreToolUse output, so the hook always answers with the documented no-op.
    assert.equal(stdout, "{}\n");
    return source.list().find(s => s.id === "cline:root-1");
  }
  assert.equal((await run("TaskStart", base("agent_start"))).status, "working");
  assert.equal((await run("TaskStart", base("agent_start"))).project, "proj");
  assert.equal((await run("PreToolUse", base("tool_call", { tool_call: { id: "c1", name: "run_commands", input: { commands: ["npm test"] } } }))).detail, "Running npm test");
  await run("PreToolUse", base("tool_call", { parent_agent_id: "agent_1", tool_call: { id: "c2", name: "editor", input: {} } }));
  assert.equal(source.list().find(s => s.id === "cline:root-1").detail, "Running npm test");
  assert.equal((await run("PostToolUse", base("tool_result", { tool_result: { id: "c1" } }))).status, "working");
  assert.equal((await run("TaskComplete", base("agent_end", { turn: { outputText: "OK", status: "completed" } }))).status, "ready");
  assert.equal(source.verifiedHooks.has("cline"), true);
  await run("TaskStart", base("agent_start"));
  assert.equal((await run("TaskError", base("agent_error", { error: { name: "Error", message: "Provider error" } }))).status, "error");

  fs.writeFileSync(path.join(dir, "TaskComplete"), "#!/bin/sh\necho edited\n");
  assert.equal(cli("status").cline.conflict, true);
  cli("uninstall", "--cline");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["TaskComplete", "TaskStart.py"]);
});

test("the Pi extension reports a run as passive cards and flushes before shutdown", async t => {
  const home = tmpHome(t);
  // T3's thread variable would route the updates to that thread, so it's cleared like HOME.
  const keys = ["HOME", "USERPROFILE", "T3CODE_THREAD_ID"];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  t.after(() => { for (const k of keys) saved[k] === undefined ? delete process.env[k] : process.env[k] = saved[k]; });
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  delete process.env.T3CODE_THREAD_ID;
  const source = await startSource(t, home);
  const { default: extension } = await import(`${pathToFileURL(path.join(__dirname, "..", "src", "main", "pi-extension.mjs"))}?home=${encodeURIComponent(home)}`);

  const handlers = new Map();
  extension({ on: (name, fn) => handlers.set(name, fn) });
  const ctx = { cwd: "/work/proj", sessionManager: { getSessionId: () => "pi-1" } };
  const results = [];
  const fire = (name, event = {}, c = ctx) => results.push(handlers.get(name)(event, c));
  const flush = async () => {
    await handlers.get("session_shutdown")({}, { ...ctx, sessionManager: { getSessionId: () => "other" } });
    return source.list().find(s => s.id === "pi:pi-1");
  };

  fire("before_agent_start", { messageType: "custom" });
  fire("before_agent_start", { messageType: "user", prompt: "Run the tests" });
  fire("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "npm test" } });
  let card = await flush();
  assert.deepEqual([card.status, card.title, card.project, card.detail], ["working", "Run the tests", "proj", "Running npm test"]);
  fire("tool_execution_end", { toolCallId: "t1", toolName: "bash", isError: false });
  fire("message_end", { message: { role: "assistant", stopReason: "stop" } });
  fire("agent_settled", { aborted: false });
  assert.equal((await flush()).status, "ready");

  fire("before_agent_start", { messageType: "user", prompt: "Again" });
  fire("ui_prompt_start", { kind: "confirm" });
  assert.equal((await flush()).status, "waiting");
  fire("ui_prompt_end", {});
  fire("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "Provider error" } });
  fire("agent_settled", { aborted: false });
  assert.equal((await flush()).status, "error");
  fire("before_agent_start", { messageType: "user", prompt: "Third" });
  fire("agent_settled", { aborted: true });
  assert.equal((await flush()).status, "stopped");

  // Broken context or events never throw into Pi, and no handler returns a value Pi would act on.
  fire("tool_execution_start", null, null);
  fire("agent_settled", undefined, { sessionManager: { getSessionId: () => { throw new Error("boom"); } } });
  assert.deepEqual(results.filter(r => r !== undefined), []);
  assert.equal(await handlers.get("session_shutdown")({}, ctx), undefined);
  assert.equal(source.list().some(s => s.id === "pi:pi-1"), false);
});
