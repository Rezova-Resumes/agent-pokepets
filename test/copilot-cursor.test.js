"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const { HookSource } = require("../src/main/sources/hooks");
const { mergeSessions } = require("../src/main/sessions");
const { openSessionDestination } = require("../src/main/session-destination");
const { windowsPowerShellPath } = require("../src/main/hooks-install");
const { UsageTracker } = require("../src/main/usage/tracker");
const { JsonStore } = require("../src/main/store");

test("the installed Cursor stop command records usage once across restarts and omits chat content", async t => {
  const f = fixture(t);
  f.cli("install", "--cursor");
  const { command } = JSON.parse(fs.readFileSync(f.cursor)).hooks.stop[0];
  const dir = path.join(f.home, ".agent-pokepets");
  const openTracker = () => new UsageTracker(new JsonStore(path.join(f.home, "usage.json"), {}), {
    roots: [{ provider: "cursor", dir }],
  });
  const tracker = openTracker();
  await tracker.scan();
  const source = new HookSource({ port: 0, token: "fixture-only", usageDir: dir });
  t.after(() => source.stop());
  source.start();
  await once(source, "listening");
  fs.writeFileSync(path.join(dir, "port"), String(source.port));
  fs.writeFileSync(path.join(dir, "token"), "fixture-only");

  const report = async extra => {
    const child = process.platform === "win32"
      ? spawn(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", command], { env: f.env })
      : spawn("/bin/sh", ["-c", command], { env: f.env });
    const closed = once(child, "close");
    let out = "";
    child.stdout.on("data", data => out += data);
    child.stdin.end(JSON.stringify({
      hook_event_name: "stop", conversation_id: "chat", generation_id: "turn", status: "completed",
      input_tokens: 125, output_tokens: 26, cache_read_tokens: 25, cache_write_tokens: 3,
      prompt: "example private content", ...extra,
    }));
    assert.equal((await closed)[0], 0);
    assert.deepEqual(JSON.parse(out), {});
  };

  await report({ generation_id: undefined });
  assert.deepEqual(await tracker.scan(), []);
  await report();
  assert.equal(source.list()[0].status, "ready");
  assert.deepEqual((await tracker.scan()).map(r => r.tokens), [151]);
  await report();
  await report({ generation_id: "bad", cache_read_tokens: 200 });
  await report({ generation_id: "next", status: "aborted", output_tokens: 0 });
  const reopened = openTracker();
  assert.deepEqual((await reopened.scan()).map(r => r.tokens), [125]);
  assert.equal(reopened.totals.byProvider.cursor, 276);
  const ledger = fs.readFileSync(path.join(dir, "cursor-usage.jsonl"), "utf8");
  assert.doesNotMatch(ledger, /example private content/);
});

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets hooks "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, COPILOT_HOME: path.join(home, "custom copilot") };
  for (const key of ["T3CODE_THREAD_ID", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "__CFBundleIdentifier"]) delete env[key];
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [require.resolve("../src/main/hooks-install"), ...args],
    { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  const copilot = path.join(env.COPILOT_HOME, "hooks", "agent-pokepets.json");
  const cursor = path.join(home, ".cursor", "hooks.json");
  return { home, env, cli, copilot, cursor };
}

for (const [agent, event] of [["copilot", "UserPromptSubmit"], ["cursor", "beforeSubmitPrompt"]]) {
  test(`${agent} installs independently, backs up, repairs a partial install and preserves other hooks`, t => {
    const f = fixture(t);
    const file = f[agent];
    const flag = "--" + agent;
    const original = { version: 1, other: true, hooks: { [event]: [{ command: "my-hook" }], extra: [{ command: "log" }] } };
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(original));
    const read = () => JSON.parse(fs.readFileSync(file));
    const result = f.cli("install", flag);
    assert.equal(result[agent].installed, true);
    assert.equal(result[agent].file, file);
    for (const [key, info] of Object.entries(result)) if (key !== agent) assert.equal(fs.existsSync(info.file), false);
    const installed = read();
    assert.equal(installed.hooks[event].length, 2);
    assert.equal(installed.hooks[event][0].command, "my-hook");
    f.cli("install", flag);
    assert.deepEqual(read(), installed);
    const backups = fs.readdirSync(dir).filter(name => name.includes(".pokepets-backup-"));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), JSON.stringify(original));
    const partial = read();
    delete partial.hooks[agent === "copilot" ? "Stop" : "stop"];
    fs.writeFileSync(file, JSON.stringify(partial));
    assert.equal(f.cli("status")[agent].partial, true);
    f.cli("install", flag);
    assert.deepEqual(read(), installed);
    assert.equal(f.cli("uninstall", flag)[agent].installed, false);
    assert.deepEqual(read(), original);
  });

  test(`${agent} refuses invalid config without overwriting it or installing other providers`, t => {
    const f = fixture(t);
    const file = f[agent];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const raw of ["{", '{"version":2}', JSON.stringify({ hooks: { [event]: "bad" } })]) {
      fs.writeFileSync(file, raw);
      assert.ok(f.cli("status")[agent].error);
      assert.throws(() => f.cli("install", "--" + agent));
      assert.equal(fs.readFileSync(file, "utf8"), raw);
    }
    assert.throws(() => f.cli("install", "--cursor", "--copilot"));
    assert.equal(fs.existsSync(path.join(f.home, ".agent-pokepets")), false);
  });

  test(`${agent} generated command posts to the authenticated local receiver and returns passive JSON offline`, async t => {
    const f = fixture(t);
    f.cli("install", "--" + agent);
    const handler = JSON.parse(fs.readFileSync(f[agent])).hooks[event][0];
    const dir = path.join(f.home, ".agent-pokepets");
    const source = new HookSource({ port: 0, token: "fixture-only" });
    t.after(() => source.stop());
    const listening = once(source, "listening");
    source.start();
    await listening;
    fs.writeFileSync(path.join(dir, "port"), String(source.port));
    fs.writeFileSync(path.join(dir, "token"), "fixture-only");
    const run = async () => {
      const child = process.platform === "win32"
        ? spawn(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", handler.command], { env: f.env })
        : spawn("/bin/sh", ["-c", handler.command], { env: f.env });
      const closed = once(child, "close");
      let out = "";
      child.stdout.on("data", data => out += data);
      const id = agent === "copilot" ? { session_id: "fixture" } : { conversation_id: "fixture" };
      child.stdin.end(JSON.stringify({ hook_event_name: event, ...id, prompt: "Check this" }));
      assert.equal((await closed)[0], 0);
      assert.deepEqual(JSON.parse(out), agent === "cursor" ? { continue: true } : {});
    };
    await run();
    assert.equal(source.list()[0]?.id, agent + ":fixture");
    assert.equal(source.list()[0]?.title, "Check this");
    assert.deepEqual([...source.verifiedHooks], [agent]);
    fs.unlinkSync(path.join(dir, "token"));
    await run();
  });
}

test("Copilot tool updates, recoverable errors, fatal failures and fresh prompts stay on one card", () => {
  const source = new HookSource({});
  const send = (event, fields) => {
    source.ingest({ agent: "copilot", env: { bundleId: "com.microsoft.VSCode" },
      payload: { hook_event_name: event, session_id: "s", cwd: "/tmp/project", ...fields } });
    return source.list()[0];
  };
  assert.equal(send("UserPromptSubmit", { prompt: "Fix tests" }).host, "VS Code");
  assert.equal(send("PreToolUse", { tool_name: "Bash", tool_input: { command: "npm test" } }).detail, "Running npm test");
  assert.equal(send("ErrorOccurred", { recoverable: true }).status, "working");
  assert.equal(send("Stop", { agent_id: "worker" }).status, "working");
  assert.equal(send("PermissionRequest").status, "working");
  assert.equal(send("ErrorOccurred", { recoverable: false, error: { message: "quota exceeded" } }).detail, "Quota exceeded");
  assert.equal(send("Stop").status, "error");
  assert.equal(send("UserPromptSubmit", { prompt: "Try again" }).title, "Try again");
  const ready = send("Stop");
  assert.equal(ready.status, "ready");
  assert.equal(send("Stop"), ready);
  assert.equal(send("SessionEnd", { reason: "complete" }), ready);
  send("UserPromptSubmit");
  assert.equal(send("SessionEnd", { reason: "timeout" }).status, "error");
  send("UserPromptSubmit");
  assert.equal(send("SessionEnd", { reason: "abort" }), undefined);
});

test("Cursor keeps generation boundaries, maps results and focuses the editor on macOS and Windows", async () => {
  const source = new HookSource({});
  const send = (event, generation, status) => {
    source.ingest({ agent: "cursor", env: {}, payload: { hook_event_name: event, conversation_id: "chat",
      generation_id: generation, workspace_roots: ["/tmp/project"], prompt: "Run tests", status } });
    return source.list()[0];
  };
  assert.equal(send("beforeSubmitPrompt", "a").project, "project");
  assert.equal(send("stop", "a", "aborted").status, "stopped");
  assert.deepEqual(mergeSessions({ hooks: source.list(), settings: {} }), []);
  send("beforeSubmitPrompt", "b");
  assert.equal(send("stop", "a", "completed").status, "working");
  assert.equal(send("sessionEnd", "a").status, "working");
  assert.equal(send("stop", "b", "unknown").status, "working");
  assert.equal(send("stop", "b", "error").status, "error");
  send("beforeSubmitPrompt", "c");
  const ready = send("stop", "c", "completed");
  assert.equal(ready.status, "ready");
  assert.equal(send("sessionEnd", "c"), ready);
  assert.equal(source.list().length, 1);
  const targets = [];
  await openSessionDestination(ready, { platform: "darwin", openApp: id => targets.push(id) });
  await openSessionDestination(ready, { platform: "win32", focusWindow: names => targets.push(names) });
  assert.deepEqual(targets, ["com.todesktop.230313mzl4w4u92", ["Cursor"]]);
});

test("T3 hooks neither duplicate nor verify standalone cards, and each source can be disabled", () => {
  const source = new HookSource({});
  for (const [agent, payload] of [
    ["cursor", { hook_event_name: "beforeSubmitPrompt", conversation_id: "s" }],
    ["copilot", { hook_event_name: "UserPromptSubmit", session_id: "s" }],
  ]) {
    source.ingest({ agent, payload, env: { t3ThreadId: "thread" } });
    assert.equal(source.verifiedHooks.has(agent), false);
    assert.equal(source.list().some(s => s.agent === agent), false);
    source.ingest({ agent, payload, env: {} });
  }
  assert.deepEqual(mergeSessions({ hooks: source.list(), settings: { sources: { copilot: false } } }).map(s => s.agent), ["cursor"]);
});

test("Cursor's run of Claude's imported hooks doesn't add a Claude card", () => {
  const source = new HookSource({});
  source.ingest({ agent: "claude", env: {}, payload: { hook_event_name: "UserPromptSubmit", session_id: "c", cursor_version: "2.4.0", prompt: "Hi" } });
  assert.deepEqual(source.list(), []);
  source.ingest({ agent: "claude", env: {}, payload: { hook_event_name: "UserPromptSubmit", session_id: "c", prompt: "Hi" } });
  assert.equal(source.list().length, 1);
});
