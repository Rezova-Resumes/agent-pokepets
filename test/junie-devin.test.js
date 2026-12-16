"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { HookSource } = require("../src/main/sources/hooks");
const { windowsPowerShellPath } = require("../src/main/hooks-install");
const { junieHome, devinPaths } = require("../src/main/agent-paths");

for (const agent of ["junie", "devin"]) {
  test(`${agent} installs passive hooks, preserves user settings and sends a complete turn`, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pokepets agent hooks "));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      JUNIE_HOME: path.join(home, "junie"), XDG_CONFIG_HOME: path.join(home, "config"), APPDATA: path.join(home, "roaming") };
    const configDir = agent === "junie" ? junieHome(home, env) : devinPaths(home, env).config;
    const file = path.join(configDir, "config.json");
    const initial = { model: "custom", hooks: { Stop: [{ matcher: "existing", hooks: [{ type: "command", command: "existing-hook" }] }] } };
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(initial));
    const cli = cmd => JSON.parse(execFileSync(process.execPath, [require.resolve("../src/main/hooks-install"), cmd, "--" + agent],
      { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
    const installed = cli("install");
    assert.equal(installed[agent].installed, true);
    for (const [id, status] of Object.entries(installed)) if (id !== agent) assert.equal(fs.existsSync(status.file), false);
    const read = () => JSON.parse(fs.readFileSync(file));
    const config = read();
    assert.equal(config.hooks.PermissionRequest, undefined);
    assert.deepEqual(config.hooks.Stop[0], initial.hooks.Stop[0]);
    assert.equal(cli("install")[agent].installed, true);
    assert.deepEqual(read(), config);
    const backups = fs.readdirSync(configDir).filter(name => name.includes("pokepets-backup"));
    assert.equal(backups.length, 1);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(configDir, backups[0])).mode & 0o777, 0o600);
    }

    const source = new HookSource({ port: 0, token: "fixture" });
    t.after(() => source.stop());
    source.start();
    await once(source, "listening");
    const bridge = path.join(home, ".agent-pokepets");
    fs.writeFileSync(path.join(bridge, "port"), String(source.port));
    fs.writeFileSync(path.join(bridge, "token"), "fixture");
    const session = () => source.list()[0];
    async function send(event, fields, extraEnv = {}) {
      const { command } = config.hooks[event].at(-1).hooks[0];
      const options = { cwd: home, env: { ...env, MATTERHORN_SESSION_ID: "fixture", DEVIN_PROJECT_DIR: home, ...extraEnv } };
      const child = process.platform === "win32"
        ? spawn(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", command], options)
        : spawn("/bin/sh", ["-c", command], options);
      const closed = once(child, "close");
      let stdout = "";
      child.stdout.on("data", chunk => stdout += chunk);
      child.stdin.end(JSON.stringify({ hook_event_name: event, ...fields }));
      assert.deepEqual(await closed, [0, null]);
      assert.equal(stdout, "");
    }

    const ids = { session_id: "fixture", prompt_id: "first" };
    await send("UserPromptSubmit", { ...ids, prompt: "Test this" }, { T3CODE_THREAD_ID: "t3-fixture" });
    assert.equal(source.t3Detail("t3-fixture").status, "working");
    assert.equal(source.verifiedHooks.has(agent), false);
    await send("UserPromptSubmit", { ...ids, prompt: "Test this" });
    assert.equal(session().title, "Test this");
    const step = agent === "junie" ? {} : ids;
    await send("PreToolUse", { ...step, tool_name: agent === "junie" ? "Bash" : "exec", tool_input: { command: "npm test" } });
    assert.equal(session().detail, "Running npm test");
    await send("Stop", step);
    assert.equal(session().status, "ready");
    assert.equal(session().id, agent + ":fixture");
    assert.equal(source.verifiedHooks.has(agent), true);
    await send("UserPromptSubmit", { ...ids, prompt_id: "second", prompt: "Test again" });
    if (agent === "junie") {
      await send("StopFailure", { error: "rate_limit", error_details: "429 Too Many Requests" });
      assert.equal(session().status, "error");
    } else {
      await send("Stop", ids);
      assert.equal(session().status, "working");
    }

    assert.equal(cli("uninstall")[agent].installed, false);
    assert.deepEqual(read(), initial);
    fs.writeFileSync(file, '{"hooks":{"Stop":true}}');
    assert.equal(cli("status")[agent].installed, false);
    assert.throws(() => cli("install"), /Expected an array/);
    assert.equal(fs.readFileSync(file, "utf8"), '{"hooks":{"Stop":true}}');
  });
}

test("Devin Desktop (formerly Windsurf) is detected, named as the host and focused on click", async () => {
  const { agentFolders } = require("../src/main/onboarding");
  const { openSessionDestination } = require("../src/main/session-destination");
  const home = path.join(path.sep, "home", "you");
  const windsurf = path.join(home, ".codeium", "windsurf");
  assert.equal(agentFolders({ home, exists: dir => dir === windsurf }).devin, true);
  const custom = path.join(path.sep, "custom", "windsurf");
  assert.equal(agentFolders({ home, env: { WINDSURF_CODEIUM_DIR: custom }, exists: dir => dir === custom }).devin, true);

  const source = new HookSource({});
  const ids = { session_id: "desk", prompt_id: "p1" };
  source.ingest({ agent: "devin", payload: { hook_event_name: "UserPromptSubmit", ...ids, prompt: "Fix it" }, env: { bundleId: "com.exafunction.windsurf" } });
  const mac = source.list()[0];
  assert.equal(mac.host, "Devin Desktop");
  source.ingest({ agent: "devin", payload: { hook_event_name: "UserPromptSubmit", session_id: "win", prompt_id: "p1", prompt: "Fix it" }, env: { winApp: "Windsurf" } });
  const win = source.list().find(s => s.id === "devin:win");
  assert.equal(win.host, "Windsurf");

  const targets = [];
  await openSessionDestination(mac, { platform: "darwin", openApp: id => targets.push(id) });
  await openSessionDestination(mac, { platform: "win32", focusWindow: names => targets.push(names) });
  await openSessionDestination(win, { platform: "win32", focusWindow: names => targets.push(names) });
  assert.deepEqual(targets, ["com.exafunction.windsurf", ["Devin", "Windsurf"], "Windsurf"]);
});

test("a late Devin event from an earlier prompt can't strand the current one", () => {
  const source = new HookSource({});
  const send = (event, prompt_id, extra = {}) => {
    source.ingest({ agent: "devin", env: {}, payload: { hook_event_name: event, session_id: "s", prompt_id, cwd: "/w/p", ...extra } });
    return source.list()[0];
  };
  send("UserPromptSubmit", "a", { prompt: "First" });
  send("UserPromptSubmit", "b", { prompt: "Second" });
  assert.equal(send("PreToolUse", "a", { tool_name: "exec", tool_input: { command: "old" } }).detail, null);
  assert.equal(send("Stop", "b").status, "ready");
});
